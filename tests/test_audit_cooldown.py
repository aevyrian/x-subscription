import io
import json
import logging
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from xarchive import engine
from xarchive.accounts import AccountPool, SHARED_COOLDOWN_KEY
from xarchive.engine import Engine
from xarchive.store import LOCAL_TIME, Store
from xarchive.worker import Worker


class InterruptedCooldownTests(unittest.TestCase):
    def test_cancel_or_shutdown_preserves_observed_shared_limit(self):
        cases = (('cancel', 'shared', False), ('shutdown', 'shared', False),
                 ('cancel', 'shared', True), ('cancel', 'task', False))
        for action, scope, changed_cookie in cases:
            with self.subTest(action=action, scope=scope, changed_cookie=changed_cookie), tempfile.TemporaryDirectory() as root:
                store = Store(root)
                store.set_setting('x_cookies', {'auth_token': 'fixture'})
                task, _ = store.submit('alice')
                store.submit('bob')
                worker = Worker(store, Engine(store))

                class Process:
                    returncode = None
                    stdout = io.StringIO('XARCHIVE_EVENT {"type":"rate_limit","scope":"' + scope + '","retry_after":900}\n')

                    def poll(self):
                        if self.returncode is None:
                            if changed_cookie:
                                store.set_setting('x_cookie_revision', 1)
                            if action == 'cancel':
                                store.cancel(task['id'])
                            else:
                                worker.stop_event.set()
                        return self.returncode

                    def terminate(self):
                        self.returncode = -15

                    def wait(self, timeout=None):
                        return self.returncode

                with patch('xarchive.engine.subprocess.Popen', return_value=Process()):
                    worker.run_one()

                self.assertEqual(store.query('SELECT status FROM tasks WHERE id=?', (task['id'],))[0]['status'],
                                 'cancelled' if action == 'cancel' else 'retry')
                if scope == 'shared' and not changed_cookie:
                    self.assertGreater(store.setting('x_rate_limit_until', 0), time.time() + 890)
                    self.assertIsNone(Store(root).claim())
                else:
                    self.assertEqual(store.setting('x_rate_limit_until', 0), 0)
                    self.assertEqual(Store(root).claim()['user'], 'bob')

    def test_index_failure_does_not_erase_observed_limit(self):
        with tempfile.TemporaryDirectory() as root:
            store = Store(root)
            store.set_setting('x_cookies', {'auth_token': 'fixture'})
            task, _ = store.submit('alice')
            worker = Worker(store, Engine(store))

            class Process:
                returncode = 0
                stdout = io.StringIO('XARCHIVE_EVENT {"type":"rate_limit","scope":"shared","retry_after":900}\n')

                def poll(self):
                    store.cancel(task['id'])
                    return self.returncode

            with patch('xarchive.engine.subprocess.Popen', return_value=Process()), \
                    patch('xarchive.engine.index_folder', side_effect=OSError('sensitive fixture')):
                with self.assertLogs(level=logging.ERROR) as captured:
                    worker.run_one()
            self.assertGreater(store.setting('x_rate_limit_until', 0), time.time() + 890)
            self.assertEqual(store.query('SELECT status FROM tasks WHERE id=?', (task['id'],))[0]['status'], 'cancelled')
            self.assertNotIn('sensitive fixture', '\n'.join(captured.output))


class SnapshotCleanupTests(unittest.TestCase):
    CLOCK = datetime(2028, 1, 2, 12, tzinfo=LOCAL_TIME).timestamp()
    COOKIE = 'synthetic-private-cookie-value'
    IO_DETAIL = 'synthetic-private-io-detail'

    def setUp(self):
        clock = patch('xarchive.store.time.time', return_value=self.CLOCK)
        clock.start()
        self.addCleanup(clock.stop)

    def fixture(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        store = Store(home.name)
        pool = AccountPool(store)
        pool.update_account('primary', cookies_raw=f'auth_token={self.COOKIE}')
        alternate = pool.create_account('Fixture alternate', 'auth_token=fixture-alternate')['id']
        ids = []
        for position, (user, account) in enumerate((('alice', 'primary'), ('bob', 'primary'), ('charlie', alternate))):
            task, _ = store.submit(user)
            store.execute('UPDATE tasks SET account_id=?, created=? WHERE id=?',
                          (account, self.CLOCK + position, task['id']))
            ids.append(task['id'])
        return store, Worker(store, Engine(store), pool=pool), ids

    @staticmethod
    def task_row(store, task_id):
        return store.query('SELECT * FROM tasks WHERE id=?', (task_id,))[0]

    @staticmethod
    def primary(store):
        return store.query("SELECT auth_state,last_error,cooldown_until FROM x_accounts WHERE id='primary'")[0]

    def run_job(self, worker, task_id, event, *, fault=None, deny_path=False, index_error=False, action=None):
        store = worker.store
        snapshot = None
        unlink_calls = 0
        real_unlink = Path.unlink
        real_resolve = engine._real_path

        def unlink(path, *args, **kwargs):
            nonlocal unlink_calls
            if path == snapshot:
                unlink_calls += 1
                if fault:
                    raise fault(self.IO_DETAIL)
            return real_unlink(path, *args, **kwargs)

        def resolve(path):
            if deny_path and path == snapshot:
                raise PermissionError(self.IO_DETAIL)  # Real WritePathGuard must still refuse the write.
            return real_resolve(path)

        def launch(args, **kwargs):
            nonlocal snapshot
            snapshot = Path(args[args.index('--smart') + 1])
            self.assertEqual(snapshot.parent, store.config)
            self.assertTrue(snapshot.name.startswith('.run-') and snapshot.is_file())
            folder = store.downloads / 'alice'
            folder.mkdir()
            (folder / '123.json').write_text(json.dumps({'tweet_id': 123, 'content': 'Fixture partial post'}),
                                             encoding='utf-8')
            return SimpleNamespace(stdout=io.StringIO('XARCHIVE_EVENT ' + json.dumps(event) + '\n'),
                                   poll=poll, returncode=0)

        def poll():
            if action == 'cancel':
                store.cancel(task_id)
            elif action == 'shutdown':
                worker.stop_event.set()
            return 0

        with patch('xarchive.engine.subprocess.Popen', side_effect=launch) as popen, \
                patch.object(Path, 'unlink', unlink), patch.object(engine, '_real_path', resolve), \
                patch.object(engine, 'index_folder', wraps=engine.index_folder) as index, \
                self.assertLogs('xarchive', level=logging.WARNING) as captured:
            if index_error:
                index.side_effect = OSError(self.IO_DETAIL)
            logging.getLogger('xarchive').warning('Synthetic fixture started')
            self.assertTrue(worker.run_one('slow'))
        popen.assert_called_once()
        output = '\n'.join(captured.output) + str(self.task_row(store, task_id)['error'])
        self.assertFalse(any(value in output for value in (self.COOKIE, self.IO_DETAIL, str(snapshot))),
                         'snapshot path or private fixture detail leaked')
        return unlink_calls, index.call_count

    def test_approved_unlink_error_preserves_cooldown_scope_and_due_time_after_reopen(self):
        for scope, delay in (('shared', 900), ('account', 241), ('task', 73)):
            for fault in (None, OSError if scope == 'account' else PermissionError):
                with self.subTest(scope=scope, unlink_error=bool(fault)):
                    store, worker, (task_id, same, alternate) = self.fixture()
                    calls = self.run_job(worker, task_id, dict(type='rate_limit', scope=scope, retry_after=delay),
                                         fault=fault)
                    reopened = Store(store.root)
                    pool = AccountPool(reopened)
                    row = self.task_row(reopened, task_id)
                    due = self.CLOCK + delay
                    self.assertEqual((row['status'], row['attempts'], row['next_run'] - self.CLOCK,
                                      row['cooldown_scope'], row['cooldown_until']),
                                     ('retry', 0, delay, scope, due))
                    self.assertEqual(self.primary(reopened)['cooldown_until'], due if scope != 'task' else 0)
                    self.assertEqual(reopened.setting(SHARED_COOLDOWN_KEY, 0), due if scope == 'shared' else 0)
                    self.assertEqual(calls, (1, 1))
                    self.assertEqual(reopened.query("SELECT id FROM posts WHERE user='alice'")[0]['id'], '123')

                    def claim(now, exclude):
                        task = reopened.claim('slow', timestamp=now, pool=pool, exclude_users=exclude)
                        return task and task['id']

                    self.assertEqual(claim(due - 1, ('alice', 'charlie')), same if scope == 'task' else None)
                    self.assertEqual(claim(due - 1, ('alice', 'bob')), alternate if scope != 'shared' else None)
                    self.assertIsNone(claim(due - 1, ('bob', 'charlie')))
                    self.assertEqual(claim(due, ('bob', 'charlie')), task_id)
                    if scope != 'task':
                        self.assertEqual(claim(due, ('alice', 'charlie')), same)
                    if scope == 'shared':
                        self.assertEqual(claim(due, ('alice', 'bob')), alternate)

    def test_approved_unlink_error_preserves_401_and_403_classification(self):
        for status, reason in ((401, 'unauthorized'), (403, 'forbidden')):
            with self.subTest(status=status):
                store, worker, (task_id, _, alternate) = self.fixture()
                calls = self.run_job(worker, task_id, dict(type='auth_failure', status=status), fault=PermissionError)
                reopened = Store(store.root)
                row = self.task_row(reopened, task_id)
                account = self.primary(reopened)
                self.assertEqual((account['auth_state'], account['last_error']), ('invalid', reason))
                self.assertEqual((row['status'], row['attempts'], row['next_run'] - self.CLOCK), ('retry', 0, 1))
                self.assertEqual(calls, (1, 1))
                self.assertEqual(reopened.query("SELECT id FROM posts WHERE user='alice'")[0]['id'], '123')
                self.assertEqual(reopened.claim('slow', pool=AccountPool(reopened))['id'], alternate)

    def test_cleanup_without_structured_rejection_and_non_io_faults_still_fail(self):
        for event, fault, index_error, expected_index in (
                (dict(type='completed'), PermissionError, False, 0),
                (dict(type='rate_limit', scope='shared', retry_after=900), RuntimeError, False, 0),
                (dict(type='completed'), None, True, 1),
        ):
            with self.subTest(outcome=event['type'], fault=fault, index_error=index_error):
                store, worker, (task_id, _, _) = self.fixture()
                self.assertEqual(self.run_job(worker, task_id, event, fault=fault, index_error=index_error),
                                 (1, expected_index))
                row = self.task_row(store, task_id)
                self.assertEqual((row['status'], row['attempts'], row['next_run'] - self.CLOCK),
                                 ('retry', 1, 30))
                self.assertEqual(store.setting(SHARED_COOLDOWN_KEY, 0), 0)

    def test_unsafe_cleanup_path_has_priority_and_never_reaches_unlink_or_index(self):
        store, worker, (task_id, _, _) = self.fixture()
        self.assertEqual(self.run_job(worker, task_id, dict(type='rate_limit', scope='shared', retry_after=900),
                                      deny_path=True), (0, 0))
        row = self.task_row(store, task_id)
        self.assertEqual((row['status'], row['attempts'], row['error']), ('retry', 1, engine.WRITE_PATH_ERROR))
        self.assertEqual(store.setting(SHARED_COOLDOWN_KEY, 0), 0)

    def test_cancel_and_shutdown_keep_existing_lease_rules_with_cleanup_and_index_errors(self):
        for action in ('cancel', 'shutdown'):
            with self.subTest(action=action):
                store, worker, (task_id, _, _) = self.fixture()
                self.assertEqual(self.run_job(worker, task_id, dict(type='completed'), action=action), (1, 1))
                row = self.task_row(store, task_id)
                expected = ('cancelled', 1) if action == 'cancel' else ('queued', 0)
                self.assertEqual((row['status'], row['attempts']), expected)
                self.assertEqual(store.setting(SHARED_COOLDOWN_KEY, 0), 0)

                store, worker, (task_id, _, _) = self.fixture()
                # Cancellation fences off finishing the task, but not the shared rate limit.
                # Shutdown without cancellation retains the upstream cooldown, not a plain requeue.
                calls = self.run_job(worker, task_id, dict(type='rate_limit', scope='shared', retry_after=900),
                                     fault=PermissionError, index_error=True, action=action)
                reopened = Store(store.root)
                self.assertEqual(reopened.setting(SHARED_COOLDOWN_KEY, 0), self.CLOCK + 900)
                self.assertEqual(calls, (1, 1))
                row = self.task_row(reopened, task_id)
                expected = ('cancelled', 1) if action == 'cancel' else ('retry', 0)
                self.assertEqual((row['status'], row['attempts']), expected)
                if action == 'shutdown':
                    self.assertIn('索引失败', row['error'])
                self.assertIsNone(reopened.claim('slow', pool=AccountPool(reopened)))

    def test_ordinary_interrupt_does_not_make_failing_index_succeed(self):
        for action, status in (('cancel', 'cancelled'), ('shutdown', 'retry')):
            with self.subTest(action=action):
                store, worker, (task_id, _, _) = self.fixture()
                self.assertEqual(self.run_job(worker, task_id, dict(type='completed'), index_error=True,
                                              action=action), (1, 1))
                row = self.task_row(store, task_id)
                self.assertEqual((row['status'], row['attempts']), (status, 1))
                self.assertEqual(store.setting(SHARED_COOLDOWN_KEY, 0), 0)

    def test_cancelled_lease_does_not_apply_observed_auth_failure(self):
        store, worker, (task_id, same, _) = self.fixture()
        self.assertEqual(self.run_job(worker, task_id, dict(type='auth_failure', status=401), fault=PermissionError,
                                      action='cancel'), (1, 1))
        reopened = Store(store.root)
        self.assertEqual(self.task_row(reopened, task_id)['status'], 'cancelled')
        self.assertNotEqual(self.primary(reopened)['auth_state'], 'invalid')
        self.assertEqual(reopened.claim('slow', pool=AccountPool(reopened))['id'], same)


if __name__ == '__main__':
    unittest.main()
