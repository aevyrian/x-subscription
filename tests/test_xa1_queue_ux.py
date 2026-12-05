import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from xarchive.app import create_app
from xarchive.store import LOCAL_TIME


class QueueUXTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.app = create_app(root, run_worker=False)
        self.client = self.enterContext(TestClient(self.app))
        self.store = self.app.state.store
        self.pool = self.app.state.account_pool
        self.worker = self.app.state.worker
        self.assertEqual(self.client.post('/api/v1/auth/setup', json={'password': 'xa1-fixture-password'}).status_code, 200)
        self.now = datetime(2026, 7, 1, 10, tzinfo=LOCAL_TIME).timestamp()

    def submit(self, url, *, policy='reuse', mode='download', headers=None):
        body = {'url': url, 'mode': mode}
        if policy is not None:
            body['on_duplicate'] = policy
        response = self.client.post('/api/v1/tasks', json=body, headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def archive(self, post_id):
        with self.store.connect() as db:
            self.store.add_blogger('canonical', db)
            db.execute("INSERT INTO posts(id,user,url,added) VALUES (?,'canonical',?,?)",
                       (post_id, f'https://x.com/canonical/status/{post_id}', self.now))

    def tasks_for(self, post_id):
        return self.store.query('SELECT id,status FROM tasks WHERE post_id=?', (post_id,))

    def test_concurrent_same_post_different_handles_reuse_exact_task(self):
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(self.submit, (
                'https://x.com/old_handle/status/1001/photo/1', 'https://twitter.com/canonical/status/1001?source=fixture',
            )))
        self.assertEqual(sorted(result['duplicate'] for result in results), [False, True])
        primary, duplicate = sorted(results, key=lambda result: result['duplicate'])
        identifier = primary['task']['id']
        self.assertEqual(duplicate['outcome'], {'kind': 'pending', 'task_id': identifier})
        self.assertEqual(duplicate['task']['id'], identifier)
        self.assertEqual(len(self.tasks_for('1001')), 1)
        # A rolled-forward job still resolves through the same ID.
        self.store.execute("UPDATE tasks SET status='running' WHERE id=?", (identifier,))
        self.assertEqual(self.client.get(f'/api/v1/tasks/{identifier}').json()['task']['status'], 'running')

    def test_archive_by_posts_id_even_without_a_task_or_original_handle(self):
        self.archive('1002')
        with patch.object(self.worker, 'wake') as wake:
            result = self.submit('https://x.com/different/status/1002')
        wake.assert_not_called()
        self.assertTrue(result['duplicate'])
        self.assertIsNone(result['task'])
        self.assertEqual(result['outcome'], {'kind': 'archived', 'post_id': '1002'})
        self.assertEqual(result['archive_path'], '/?post=1002')
        self.assertEqual(self.tasks_for('1002'), [])
        self.assertFalse(self.store.query("SELECT 1 FROM bloggers WHERE user='different'"))
        post = self.client.get('/api/v1/posts?post=1002').json()['items'][0]
        self.assertEqual((post['id'], post['user']), ('1002', 'canonical'))

    def test_archive_only_recheck_is_explicit_and_racing_writes_reuse(self):
        self.archive('1010')
        saved = self.client.get('/api/v1/posts?post=1010').json()['items'][0]
        self.assertEqual(saved['url'], 'https://x.com/canonical/status/1010')
        self.assertEqual(self.submit('https://x.com/stale/status/1010')['outcome'],
                         {'kind': 'archived', 'post_id': '1010'})
        self.assertEqual(self.tasks_for('1010'), [])
        with ThreadPoolExecutor(max_workers=2) as executor:
            replies = list(executor.map(lambda _: self.submit(saved['url'], policy='recheck'), range(2)))
        first, second = sorted(replies, key=lambda reply: reply['duplicate'])
        self.assertFalse(first['duplicate'])
        self.assertTrue(second['duplicate'])
        self.assertEqual(first['task']['url'], saved['url'])
        self.assertEqual(second['outcome'], {'kind': 'pending', 'task_id': first['task']['id']})
        self.assertEqual(len(self.tasks_for('1010')), 1)

    def test_empty_account_pool_does_not_report_cooling_but_preserves_dispatch_gate(self):
        self.store.subscribe('@canonical', 'daily')
        self.store.execute('DELETE FROM tasks')
        self.store.execute('UPDATE subscriptions SET next_run=?', (self.now - 1,))
        self.store.set_setting('x_shared_rate_limit_until', self.now + 60)
        with patch('xarchive.app.time.time', return_value=self.now):
            self.assertEqual(self.client.get('/api/v1/stats').json()['cooldown_until'], 0)
            self.assertEqual(self.store.schedule(self.now, pool=self.pool), 0)
        self.assertFalse(self.store.query('SELECT 1 FROM tasks'))

    def test_completed_without_archive_is_not_archived_and_can_explicitly_recheck(self):
        url = 'https://x.com/canonical/status/1003'
        identifier = self.submit(url)['task']['id']
        self.store.execute("UPDATE tasks SET status='succeeded' WHERE id=?", (identifier,))
        duplicate = self.submit(url)
        self.assertEqual(duplicate['outcome'], {'kind': 'completed', 'task_id': identifier})
        self.assertEqual(len(self.tasks_for('1003')), 1)
        self.archive('1003')
        self.assertEqual(self.submit(url)['outcome'], {'kind': 'archived', 'post_id': '1003'})
        fresh = self.submit(url, policy='recheck')
        self.assertFalse(fresh['duplicate'])
        self.assertNotEqual(fresh['task']['id'], identifier)
        self.assertEqual(self.submit(url, policy='recheck')['outcome'],
                         {'kind': 'pending', 'task_id': fresh['task']['id']})

    def test_old_api_keeps_real_task_for_script_and_handle_is_not_post(self):
        self.archive('1004')
        token = self.client.post('/api/v1/clients', json={'name': 'Fixture script'}).json()['token']
        legacy = self.submit('https://x.com/canonical/status/1004', policy=None,
                             headers={'Authorization': 'Bearer ' + token})
        self.assertEqual(set(legacy), {'task', 'duplicate', 'archive_path'})
        self.assertEqual(legacy['task']['id'], self.tasks_for('1004')[0]['id'])
        first = self.submit('@canonical', mode='subscribe')
        again = self.submit('@canonical', mode='subscribe')
        self.assertTrue(again['duplicate'])
        self.assertEqual(again['task']['id'], first['task']['id'])
        self.assertNotIn('outcome', again)
        self.assertEqual(again['archive_path'], '/?user=canonical')

    def test_pending_manual_promotion_and_repair_reuse_keep_existing_lease(self):
        url = 'https://x.com/canonical/status/1005'
        task, _ = self.store.submit(url, source='scheduled')
        due = self.now + 60
        self.store.execute("UPDATE tasks SET next_run=? WHERE id=?", (due, task['id']))
        with patch('xarchive.app.time.time', return_value=self.now):
            data = self.submit(url)
        self.assertEqual(data['outcome'], {'kind': 'pending', 'task_id': task['id']})
        self.assertEqual((data['task']['source'], data['task']['next_run']), ('website', self.now))
        repair, duplicate = self.store.submit(url, source='maintenance_repair')
        self.assertTrue(duplicate)
        again = self.submit(url)
        self.assertEqual((again['task']['id'], again['task']['source']), (repair['id'], 'maintenance_repair'))

    def add(self, url, source='website', **fields):
        with patch('xarchive.app.time.time', return_value=self.now - 10):
            task, _ = self.store.submit(url, source=source)
        if fields:
            self.store.execute('UPDATE tasks SET ' + ','.join(f'{key}=?' for key in fields) + ' WHERE id=?',
                               (*fields.values(), task['id']))
        return task['id']

    def views(self, path='/api/v1/tasks', *, now=None):
        with patch('xarchive.app.time.time', return_value=self.now if now is None else now):
            response = self.client.get(path)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotIn('xa1-cookie-sentinel', response.text)
        data = response.json()
        return {item['id']: item.get('wait_state') for item in (data['items'] if 'items' in data else [data['task']])}

    def configure(self):
        self.pool.update_account('primary', cookies_raw='auth_token=xa1-cookie-sentinel')

    def test_claim_windows_and_spacing_follow_lane_and_source_not_dispatch(self):
        self.configure()
        self.worker.threads = {lane: Mock(is_alive=Mock(return_value=True)) for lane in ('fast', 'slow')}
        fast = self.add('https://x.com/alice/status/2001')
        slow = self.add('@bob')
        scheduled = self.add('@carol', 'scheduled')
        self.store.set_setting('scheduled_dispatch_after', self.now + 999)
        self.store.set_setting('scheduled_claim_after', self.now + 600)
        during = self.views()
        self.assertEqual(during[scheduled], {'code': 'scheduled_spacing', 'until': self.now + 600})
        self.assertEqual(during[slow], {'code': 'unclaimed', 'until': None})
        self.assertEqual(during[fast], {'code': 'unclaimed', 'until': None})
        self.assertEqual(during, self.views('/api/v1/tasks/overview'))
        self.assertEqual({scheduled: during[scheduled]}, self.views('/api/v1/tasks/' + scheduled))
        night = self.now + 8 * 3600
        closed = self.views(now=night)
        self.assertEqual(closed[slow], {'code': 'work_window', 'until': night + 14 * 3600})
        self.assertEqual(closed[scheduled], closed[slow])
        self.assertEqual(closed[fast]['code'], 'unclaimed')

    def test_slots_only_after_real_gates_and_no_get_writes(self):
        self.configure()
        self.worker.threads = {lane: Mock(is_alive=Mock(return_value=True)) for lane in ('fast', 'slow')}
        active = self.add('https://x.com/alice/status/2002', status='running')
        self.worker.running[active] = (self.store.query('SELECT * FROM tasks WHERE id=?', (active,))[0], None)
        same_post = self.add('https://x.com/old_alice/status/2002')
        same_user = self.add('https://x.com/alice/status/2003')
        other = self.add('https://x.com/bob/status/2004')
        slow = self.add('@carol')
        delayed = self.add('https://x.com/dave/status/2005', status='retry', next_run=self.now + 31)
        limited = self.add('https://x.com/erin/status/2006', status='retry', next_run=self.now + 90,
                           cooldown_until=self.now + 90, cooldown_scope='task')
        with self.store.connect() as db:
            before = list(db.iterdump())
        cases = self.views()
        self.assertIsNone(cases[active])
        self.assertEqual(cases[same_post]['code'], 'same_post')
        self.assertEqual(cases[same_user]['code'], 'same_author')
        self.assertEqual(cases[other]['code'], 'lane_busy')
        self.assertEqual(cases[slow]['code'], 'unclaimed')
        self.assertEqual(cases[delayed], {'code': 'retry_delay', 'until': self.now + 31})
        self.assertEqual(cases[limited], {'code': 'task_cooldown', 'until': self.now + 90})
        with self.worker.hold_download_claims(['bob'], wait=False):
            self.assertEqual(self.views()[other]['code'], 'maintenance')
        self.store.set_setting('x_rate_limit_until', self.now + 120)
        self.assertEqual(self.views()[other], {'code': 'global_cooldown', 'until': self.now + 120})
        self.store.execute("DELETE FROM settings WHERE key='x_rate_limit_until'")
        with self.store.connect() as db:
            self.assertEqual(list(db.iterdump()), before)

    def test_preferred_account_cooldown_and_neutral_fallback(self):
        self.configure()
        secondary = self.pool.create_account('备用', 'auth_token=second-fixture')
        self.pool.record_rate_limit('primary', 2, 75, now=self.now)
        self.assertEqual(self.pool.select_account('primary', self.now)[1], 'cooldown')
        preferred = self.add('https://x.com/alice/status/2007', account_id='primary')
        unbound = self.add('https://x.com/bob/status/2008')
        disabled = self.add('https://x.com/carol/status/2009', account_id=secondary['id'])
        self.pool.update_account(secondary['id'], enabled=False)
        codes = self.views()
        self.assertEqual(codes[preferred], {'code': 'account_cooldown', 'until': self.now + 75})
        self.assertEqual(codes[unbound], codes[preferred])
        self.assertEqual(codes[disabled]['code'], 'account_unavailable')
        self.pool.update_account(secondary['id'], enabled=True)
        codes = self.views()
        self.assertEqual(codes[preferred]['code'], 'account_cooldown')
        self.assertEqual(codes[unbound], {'code': 'waiting', 'until': None})
        for delay in (35, 120):
            self.store.set_setting('x_shared_rate_limit_until', self.now + delay)
            codes = self.views()
            self.assertEqual(codes[preferred], {'code': 'account_cooldown', 'until': self.now + max(delay, 75)})
            self.assertEqual(codes[unbound], {'code': 'account_cooldown', 'until': self.now + delay})
