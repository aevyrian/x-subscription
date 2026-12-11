import tempfile
import time
import unittest
from datetime import datetime
from unittest.mock import patch

from fastapi.testclient import TestClient

from xarchive.app import create_app
from xarchive.engine import Engine
from xarchive.library import list_bloggers
from xarchive.store import LOCAL_TIME, SUSPENDED_RECHECK_SECONDS, Store, replies_backfill_user, target
from xarchive.worker import DownloadError, Worker


def moment(day=2, hour=9, minute=10):
    return datetime(2028, 1, day, hour, minute, tzinfo=LOCAL_TIME).timestamp()


class RepliesBackfillTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(self.tmp.name)
        self.store.set_setting('x_cookies', {'auth_token': 'fixture-only'})

    def test_single_post_config_keeps_author_self_replies_only(self):
        task, duplicate = self.store.submit('https://x.com/alice/status/123')
        self.assertFalse(duplicate)
        config = Engine(self.store).config(task)
        self.assertEqual(config['extractor']['twitter']['replies'], 'self')
        profile, _ = self.store.submit('alice')
        self.assertNotIn('replies', Engine(self.store).config(profile)['extractor']['twitter'])

    def test_with_replies_url_enqueues_reply_backfill_and_deduplicates(self):
        self.assertEqual(replies_backfill_user('https://twitter.com/Alice/with_replies/'), 'alice')
        self.assertEqual(replies_backfill_user('https://x.com/alice/tweets'), None)
        self.assertEqual(target('https://x.com/alice/with_replies')['post_id'], None)
        task, duplicate = self.store.submit('https://twitter.com/Alice/with_replies')
        self.assertFalse(duplicate)
        self.assertEqual((task['task_kind'], task['crawl_mode']), ('profile_backfill', 'replies'))
        self.assertEqual(task['url'], 'https://x.com/alice/with_replies')
        again, duplicate = self.store.submit('https://x.com/alice/with_replies')
        self.assertTrue(duplicate)
        self.assertEqual(again['id'], task['id'])
        self.assertEqual(self.store.query('SELECT COUNT(*) n FROM tasks')[0]['n'], 1)

    def test_include_replies_subscription_queues_once_for_schedule_and_manual_update(self):
        now = moment()
        self.store.subscribe('alice', 'weekly', True)
        self.store.execute('DELETE FROM tasks')
        self.store.execute('UPDATE subscriptions SET next_run=? WHERE user=?', (now - 60, 'alice'))
        self.assertEqual(self.store.schedule(now), 1)
        modes = [row['crawl_mode'] for row in self.store.query(
            "SELECT crawl_mode FROM tasks WHERE task_kind='profile_backfill'")]
        self.assertEqual(modes, ['replies'])
        self.assertEqual(len(self.store.query("SELECT 1 FROM tasks WHERE task_kind='profile_backfill'")), 1)
        self.store.submit('alice', source='update')
        self.assertEqual(len(self.store.query("SELECT 1 FROM tasks WHERE task_kind='profile_backfill'")), 1)
        row = list_bloggers(self.store, user='alice')['items'][0]
        self.assertIs(row['include_replies'], True)

    def test_subscription_api_round_trips_include_replies(self):
        app = create_app(self.tmp.name + '/app', run_worker=False)
        client = self.enterContext(TestClient(app))
        client.post('/api/v1/auth/setup', json={'password': 'test-admin-only'})
        response = client.post('/api/v1/tasks', json={'url': '@alice', 'include_replies': True})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(app.state.store.query('SELECT include_replies FROM subscriptions')[0]['include_replies'], 1)
        self.assertIs(client.get('/api/v1/bloggers?user=alice').json()['items'][0]['include_replies'], True)
        self.assertEqual(client.patch('/api/v1/subscriptions/alice',
                                      json={'schedule': 'weekly', 'include_replies': False}).status_code, 200)
        self.assertIs(client.get('/api/v1/subscriptions').json()['items'][0]['include_replies'], False)


class SuspendedAccountTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(self.tmp.name)

    def suspend(self, now, schedule='weekly'):
        self.store.subscribe('alice', schedule)
        self.store.execute('DELETE FROM tasks')
        with self.store.connect() as db:
            db.execute('UPDATE bloggers SET suspended_at=?,suspend_check_at=? WHERE user=?',
                       (now - 5 * 86400, now + SUSPENDED_RECHECK_SECONDS, 'alice'))
            db.execute('UPDATE subscriptions SET include_replies=0,enabled=1,schedule=?,next_run=? WHERE user=?',
                       (schedule, now + SUSPENDED_RECHECK_SECONDS, 'alice'))

    def test_suspended_result_fails_without_short_retry_and_pauses_subscription(self):
        now = moment()
        self.suspend(now)
        task, _ = self.store.submit('alice', source='update')
        self.store.execute('UPDATE tasks SET next_run=0 WHERE id=?', (task['id'],))
        with self.store.connect() as db:
            db.execute("""INSERT INTO tasks(id,user,url,limit_count,source,next_run,created,task_kind,status)
                          VALUES ('extra','alice','https://x.com/alice/extra',0,'scheduled',?,?,'incremental','queued')""",
                       (now + 1000, now))

        def suspended(*args):
            raise DownloadError('该博主账号已被 X 封禁，已暂停常规下载，15 天后自动复查',
                                account_suspended=True)

        worker = Worker(self.store, suspended)
        with patch('xarchive.store.time.time', return_value=now):
            self.assertTrue(worker.run_one())

        row = self.store.query('SELECT * FROM tasks WHERE id=?', (task['id'],))[0]
        self.assertEqual(row['status'], 'failed')
        self.assertNotEqual(row['status'], 'retry')
        self.assertIn('预计 ', row['error'])
        self.assertIn('自动复查', row['error'])
        self.assertLessEqual(row['next_run'], now + 5)
        check_at = now + SUSPENDED_RECHECK_SECONDS
        self.assertAlmostEqual(self.store.query('SELECT suspend_check_at FROM bloggers')[0]['suspend_check_at'],
                               check_at, delta=0.001)
        self.assertAlmostEqual(self.store.query('SELECT suspended_at FROM bloggers')[0]['suspended_at'],
                               now - 5 * 86400, delta=0.001)
        subscription = self.store.query('SELECT enabled,schedule,next_run FROM subscriptions')[0]
        self.assertEqual((subscription['enabled'], subscription['schedule']), (1, 'weekly'))
        self.assertAlmostEqual(subscription['next_run'], check_at, delta=0.001)
        extra = self.store.query("SELECT status,error FROM tasks WHERE id='extra'")[0]
        self.assertEqual((extra['status'], extra['error']), ('cancelled', '博主账号已封禁，15 天后自动复查'))

    def test_schedule_skips_future_recheck_then_extends_another_15_days(self):
        now = moment()
        self.suspend(now)
        self.store.execute('UPDATE subscriptions SET next_run=? WHERE user=?', (now - 60, 'alice'))
        self.assertEqual(self.store.schedule(now), 0)
        self.assertFalse(self.store.query('SELECT 1 FROM tasks'))

        self.store.execute('UPDATE bloggers SET suspend_check_at=? WHERE user=?', (now - 1, 'alice'))
        self.assertEqual(self.store.schedule(now), 1)
        task = self.store.claim(now)
        self.assertIsNotNone(task)
        with patch('xarchive.store.time.time', return_value=now):
            self.store.finish(task, error='该博主账号已被 X 封禁，已暂停常规下载，15 天后自动复查',
                              account_suspended=True)
        check_at = self.store.query('SELECT suspend_check_at FROM bloggers')[0]['suspend_check_at']
        self.assertAlmostEqual(check_at, now + SUSPENDED_RECHECK_SECONDS, delta=0.001)
        self.assertEqual(self.store.query('SELECT status FROM tasks WHERE id=?', (task['id'],))[0]['status'], 'failed')

    def test_successful_early_recheck_clears_suspension_and_restores_cadence(self):
        now = moment()
        self.suspend(now)
        old_check = self.store.query('SELECT suspend_check_at FROM bloggers')[0]['suspend_check_at']
        task, _ = self.store.submit('alice', source='update')
        self.store.execute('UPDATE tasks SET next_run=0 WHERE id=?', (task['id'],))
        worker = Worker(self.store, lambda *args: (1, 2))
        with patch('xarchive.store.time.time', return_value=now):
            self.assertTrue(worker.run_one())
        blogger = self.store.query('SELECT suspended_at,suspend_check_at FROM bloggers')[0]
        self.assertEqual((blogger['suspended_at'], blogger['suspend_check_at']), (None, None))
        subscription = self.store.query('SELECT enabled,schedule,next_run FROM subscriptions')[0]
        self.assertEqual((subscription['enabled'], subscription['schedule']), (1, 'weekly'))
        self.assertLess(subscription['next_run'], old_check)
        self.assertGreater(subscription['next_run'], now)


class SuspensionDetectionTests(unittest.TestCase):
    def test_detection_ignores_rate_limits_and_auth_failures(self):
        from xarchive.gallery_runner import is_account_suspended
        self.assertTrue(is_account_suspended({'data': {'user': {'result': {
            '__typename': 'UserUnavailable', 'reason': 'Suspended'}}}}))
        self.assertTrue(is_account_suspended('User has been suspended'))
        self.assertTrue(is_account_suspended('账户已被冻结'))
        self.assertFalse(is_account_suspended('Rate limit exceeded (429)'))
        self.assertFalse(is_account_suspended('401 Unauthorized: cookies expired'))
        self.assertFalse(is_account_suspended('404 Tweet unavailable (Suspended)' ))

    def test_checked_response_emits_account_suspended_for_user_lookup(self):
        from xarchive.gallery_runner import SmartStop, checked_response
        events = []

        class Response:
            status_code = 200
            headers = {}
            url = 'https://x.com/i/api/graphql/hash/UserByScreenName'

            @staticmethod
            def json():
                return {'data': {'user': {'result': {
                    '__typename': 'UserUnavailable', 'reason': 'Suspended',
                    'message': 'User has been suspended'}}}}

        with self.assertRaises(SmartStop) as caught:
            checked_response(Response(), Response.url, lambda *args: None, events.append)
        self.assertEqual(caught.exception.outcome, 'account_suspended')
        self.assertEqual(events, [{'type': 'account_suspended'}])


if __name__ == '__main__':
    unittest.main()
