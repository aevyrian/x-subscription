import json
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from xarchive.accounts import AccountConflict, AccountPool, init_schema, register_account_routes
from xarchive.store import Store


AUTH = 'fixture-auth-sentinel-987654'
CSRF = 'fixturecsrf9289'
COOKIE = f'auth_token={AUTH}; ct0={CSRF}'
BASE = '/api/v1/accounts'
PUBLIC_FIELDS = set('id label is_primary configured enabled priority cooldown_until auth_state '
                    'last_error last_ok_at screen_name consecutive_failures credential_revision created updated'.split())


class AccountMigrationTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')

    def legacy(self, until):
        with self.db:
            self.db.executemany('INSERT INTO settings VALUES (?, ?)', (
                ('x_cookies', json.dumps({'auth_token': AUTH, 'ct0': CSRF})),
                ('x_rate_limit_until', json.dumps(until)),
            ))

    def test_migrates_once_and_preserves_updated_primary(self):
        until = time.time() + 900
        self.legacy(until)
        with self.db:
            init_schema(self.db)
        row = self.db.execute('SELECT id,label,priority,cookies_json,cooldown_until,auth_state FROM x_accounts').fetchone()
        self.assertEqual(row[:3], ('primary', '主账号', 10))
        self.assertEqual(json.loads(row[3]), {'auth_token': AUTH, 'ct0': CSRF})
        self.assertEqual(row[4:], (until, 'unknown'))
        with self.db:
            self.db.execute("UPDATE x_accounts SET label='已改名', cookies_json='{}', auth_state='unconfigured' WHERE id='primary'")
            init_schema(self.db)
        self.assertEqual(self.db.execute('SELECT label,cookies_json,cooldown_until FROM x_accounts').fetchall(),
                         [('已改名', '{}', until)])
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM settings WHERE key='x_accounts_v1'").fetchone())

    def test_expired_legacy_limit_does_not_migrate(self):
        self.legacy(time.time() - 5)
        with self.db:
            init_schema(self.db)
        self.assertEqual(self.db.execute('SELECT cooldown_until FROM x_accounts').fetchone(), (0.0,))

    def test_schema_joins_existing_transaction(self):
        self.db.execute('BEGIN IMMEDIATE')
        init_schema(self.db)
        self.db.rollback()
        self.assertIsNone(self.db.execute("SELECT 1 FROM sqlite_master WHERE name='x_accounts'").fetchone())
        self.assertIsNone(self.db.execute("SELECT 1 FROM settings WHERE key='x_accounts_v1'").fetchone())


class AccountPoolTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store(directory.name)
        with self.store.connect() as db:
            init_schema(db)
        self.pool = AccountPool(self.store)

    def primary(self):
        with self.store.connect() as db:
            self.pool.sync_primary_cookies(db, {'auth_token': 'primary_fixture'})
        return self.pool.list_accounts()[0]

    def test_primary_bridge_updates_legacy_and_clear_survives_restart(self):
        self.assertFalse(self.pool.primary_configured())
        primary = self.primary()
        self.assertTrue(self.pool.primary_configured())
        self.assertEqual(self.store.setting('x_cookies'), {'auth_token': 'primary_fixture'})
        until = time.time() + 900
        self.pool.record_rate_limit('primary', primary['credential_revision'], 900, now=until - 900)
        with self.store.connect() as db:
            self.pool.sync_primary_cookies(db, {})
        # Simulates a stale value left by the legacy settings writer.
        self.store.set_setting('x_cookies', {'auth_token': AUTH})
        with self.store.connect() as db:
            init_schema(db)
        restarted = AccountPool(self.store)
        self.assertFalse(restarted.primary_configured())
        self.assertEqual(restarted.select_account('primary'), (None, 'unconfigured'))
        current = restarted.list_accounts()[0]
        self.assertEqual(current['credential_revision'], primary['credential_revision'] + 1)
        self.assertEqual(current['cooldown_until'], until)

    def test_crud_keeps_only_public_fields_and_orders_by_priority_then_created(self):
        one = self.pool.create_account(' 一号 ', COOKIE, priority=8)
        two = self.pool.create_account('二号', 'auth_token=secondary', priority=8)
        self.assertEqual([a['id'] for a in self.pool.list_accounts()], [one['id'], two['id'], 'primary'])
        self.assertEqual(set(one), PUBLIC_FIELDS)
        self.assertEqual(one['label'], '一号')
        self.assertTrue(one['configured'])
        self.assertIs(one['enabled'], True)
        self.assertIs(one['is_primary'], False)
        updated = self.pool.update_account(two['id'], label='改名', enabled=False, priority=9)
        self.assertEqual((updated['label'], updated['enabled'], updated['priority']), ('改名', False, 9))
        self.assertEqual(updated['credential_revision'], two['credential_revision'])
        self.assertEqual(self.pool.select_account(two['id']), (None, 'disabled'))
        self.assertNotIn(AUTH, json.dumps(self.pool.list_accounts()))
        self.pool.delete_account(two['id'])
        self.assertNotIn(two['id'], [a['id'] for a in self.pool.list_accounts()])

    def test_invalid_writes_leave_rows_unchanged(self):
        for label, raw, kwargs in (
            ('  ', COOKIE, {}), ('账号', 'ct0=fixture', {}), ('账号', '', {}),
            ('账号', 'auth_token=fixture value', {}), ('账号', COOKIE, {'enabled': 1}),
            ('账号', COOKIE, {'priority': True}), ('账号', COOKIE, {'priority': -1}),
        ):
            with self.subTest(label=label, kwargs=kwargs), self.assertRaises(ValueError):
                self.pool.create_account(label, raw, **kwargs)
        account = self.pool.create_account('账号', COOKIE)
        with self.assertRaises(ValueError):
            self.pool.update_account(account['id'], label='不应保存', cookies_raw=COOKIE, clear_cookies=True)
        self.assertEqual(self.pool.list_accounts(), [self.pool.list_accounts()[0], account])
        self.assertEqual(self.pool.list_accounts()[0]['id'], 'primary')
        primary = self.pool.update_account('primary', cookies_raw=COOKIE)
        self.assertTrue(primary['configured'])
        self.assertEqual(self.store.setting('x_cookies'), {'auth_token': AUTH, 'ct0': CSRF})
        self.pool.update_account('primary', clear_cookies=True)
        self.assertEqual(self.store.setting('x_cookies'), {})

    def test_netscape_cookie_uses_only_supported_x_fields(self):
        account = self.pool.create_account('导入', '\n'.join((
            f'#HttpOnly_.x.com\tTRUE\t/\tTRUE\t0\tauth_token\t{AUTH}',
            f'.twitter.com\tTRUE\t/\tTRUE\t0\tct0\t{CSRF}',
            '.other.example\tTRUE\t/\tTRUE\t0\tauth_token\twrong_domain',
        )))
        self.assertEqual(self.pool.select_account(account['id'])[0]['cookies'], {'auth_token': AUTH, 'ct0': CSRF})

    def test_primary_bridge_rolls_back_with_legacy_mirror(self):
        initial = self.primary()
        self.store.execute('''CREATE TRIGGER fail_primary_mirror BEFORE UPDATE ON settings
                              WHEN OLD.key='x_cookies' BEGIN SELECT RAISE(ABORT,'fixture failure'); END''')
        with self.assertRaises(sqlite3.IntegrityError), self.store.connect() as db:
            self.pool.sync_primary_cookies(db, {})
        self.assertEqual(self.pool.list_accounts()[0], initial)
        self.assertEqual(self.store.setting('x_cookies'), {'auth_token': 'primary_fixture'})

    def test_account_capacity_includes_primary(self):
        for index in range(19):
            self.pool.create_account(f'账号 {index}', f'auth_token=fixture_{index}')
        with self.assertRaises(ValueError):
            self.pool.create_account('超出数量', COOKIE)
        self.assertEqual(len(self.pool.list_accounts()), 20)

    def test_delete_rejects_primary_and_bound_active_tasks(self):
        with self.assertRaises(ValueError):
            self.pool.delete_account('primary')
        one = self.pool.create_account('副账号', COOKIE)
        with self.store.connect() as db:
            if 'account_id' not in {r['name'] for r in db.execute('PRAGMA table_info(tasks)')}:
                db.execute('ALTER TABLE tasks ADD COLUMN account_id TEXT')
            self.store.submit('archivefixture', db=db)
            db.execute('UPDATE tasks SET account_id=?', (one['id'],))
        for status in ('queued', 'running', 'retry', 'awaiting_confirmation'):
            self.store.execute('UPDATE tasks SET status=?', (status,))
            with self.subTest(status=status), self.assertRaises(AccountConflict):
                self.pool.delete_account(one['id'])
        self.store.execute("UPDATE tasks SET status='succeeded'")
        self.pool.delete_account(one['id'])

    def test_account_cooldowns_are_independent_and_bound_tasks_never_switch(self):
        primary = self.primary()
        other = self.pool.create_account('副账号', COOKIE)
        self.assertTrue(self.pool.record_rate_limit('primary', primary['credential_revision'], 60, now=10))
        self.assertEqual(self.pool.select_account('primary', now=10), (None, 'cooldown'))
        choice, reason = self.pool.select_account(now=10)
        self.assertIsNone(reason)
        self.assertEqual(choice, {'account_id': other['id'], 'cookies': {'auth_token': AUTH, 'ct0': CSRF},
                                  'credential_revision': other['credential_revision'], 'auth_version': 0})
        self.assertEqual(self.pool.effective_cooldown_until(now=10), 0)
        self.pool.record_rate_limit(other['id'], other['credential_revision'], 30, now=10)
        self.assertEqual(self.pool.select_account(now=10), (None, 'cooldown'))
        self.assertEqual(self.pool.effective_cooldown_until(now=10), 40)
        self.assertEqual(self.pool.effective_cooldown_until(now=40), 0)
        self.assertEqual(self.pool.select_account('primary', now=70)[0]['account_id'], 'primary')

    def test_shared_cooldown_blocks_all_and_does_not_end_on_shorter_limit_or_success(self):
        primary = self.primary()
        other = self.pool.create_account('副账号', COOKIE)
        rev = primary['credential_revision']
        self.pool.record_rate_limit('primary', rev, 60, scope='shared', now=100)
        self.pool.record_rate_limit('primary', rev, 10, scope='shared', now=101)
        self.pool.record_success('primary', rev, 'primary_handle')
        self.pool.update_account('primary', cookies_raw='auth_token=replacement', clear_local_backoff=True)
        self.assertEqual(self.pool.select_account(other['id'], now=120), (None, 'cooldown'))
        self.assertEqual(self.pool.select_account(now=120), (None, 'cooldown'))
        self.assertEqual(self.pool.effective_cooldown_until(now=120), 160)
        self.assertEqual(self.pool.list_accounts()[0]['cooldown_until'], 160)
        self.assertEqual(self.pool.effective_cooldown_until(now=160), 0)

    def test_old_credential_results_do_not_mark_new_cookie_or_write_shared_limit(self):
        account = self.pool.create_account('副账号', COOKIE)
        identifier, old = account['id'], account['credential_revision']
        self.pool.record_rate_limit(identifier, old, 30, now=100)
        self.pool.record_auth_failure(identifier, old, reason=AUTH)
        invalid = self.pool.list_accounts()[1]
        self.assertEqual((invalid['auth_state'], invalid['last_error'], invalid['consecutive_failures']),
                         ('invalid', 'auth_failed', 1))
        self.assertEqual(self.pool.select_account(identifier, now=200), (None, 'cooldown'))
        reset = self.pool.update_account(identifier, clear_local_backoff=True)
        self.assertEqual((reset['auth_state'], reset['consecutive_failures'], reset['cooldown_until']), ('ok', 0, 0))
        fresh = self.pool.update_account(identifier, cookies_raw='auth_token=replacement')
        self.assertEqual((fresh['credential_revision'], fresh['auth_state'], fresh['last_error'], fresh['cooldown_until']),
                         (old + 1, 'ok', '', 0))
        self.assertFalse(self.pool.record_rate_limit(identifier, old, 999, scope='shared', now=100))
        self.assertFalse(self.pool.record_auth_failure(identifier, old))
        self.assertFalse(self.pool.record_success(identifier, old, 'old_account'))
        self.assertEqual(self.pool.list_accounts()[1], fresh)
        self.assertEqual(self.pool.effective_cooldown_until(now=130), 0)

    def test_forbidden_and_401_accounts_recover_after_their_cooldown(self):
        account = self.pool.create_account('副账号', COOKIE)
        identifier, revision = account['id'], account['credential_revision']
        now = time.time()
        self.assertTrue(self.pool.record_auth_failure(identifier, revision, 'forbidden'))
        blocked = self.pool.list_accounts()[1]
        self.assertEqual((blocked['auth_state'], blocked['last_error']), ('invalid', 'forbidden'))
        self.assertEqual(self.pool.select_account(identifier, now=now + 60), (None, 'cooldown'))
        recovered, reason = self.pool.select_account(identifier, now=now + 901)
        self.assertIsNone(reason)
        self.assertEqual(recovered['account_id'], identifier)
        self.assertTrue(self.pool.record_auth_failure(identifier, revision, 'unauthorized'))
        self.assertEqual(self.pool.select_account(identifier, now=now + 901), (None, 'cooldown'))
        self.assertEqual(self.pool.select_account(identifier, now=now + 3601)[0]['account_id'], identifier)

    def test_cookie_save_and_reset_force_auth_recovery_but_keep_rate_limits(self):
        account = self.pool.create_account('副账号', COOKIE)
        identifier, revision = account['id'], account['credential_revision']
        self.pool.record_auth_failure(identifier, revision, 'forbidden')
        saved = self.pool.update_account(identifier, cookies_raw='auth_token=replacement')
        self.assertEqual((saved['auth_state'], saved['last_error'], saved['cooldown_until']), ('ok', '', 0))
        self.assertIsNone(self.pool.select_account(identifier)[1])
        limited = self.pool.create_account('限流账号', COOKIE)
        self.pool.record_rate_limit(limited['id'], limited['credential_revision'], 600)
        cleared = self.pool.update_account(limited['id'], clear_local_backoff=True)
        self.assertGreater(cleared['cooldown_until'], time.time())
        self.pool.record_auth_failure(identifier, saved['credential_revision'], 'unauthorized')
        reset = self.pool.update_account(identifier, clear_local_backoff=True)
        self.assertEqual((reset['auth_state'], reset['last_error'], reset['cooldown_until']), ('ok', '', 0))
        self.assertIsNone(self.pool.select_account(identifier)[1])

    def test_selection_prefers_recent_success_only_after_priority_and_failures(self):
        first = self.pool.create_account('甲', 'auth_token=alpha', priority=25)
        second = self.pool.create_account('乙', 'auth_token=beta', priority=25)
        self.assertEqual(self.pool.select_account()[0]['account_id'], min(first['id'], second['id']))
        self.pool.record_success(first['id'], first['credential_revision'], 'alpha_x')
        self.assertEqual(self.pool.select_account()[0]['account_id'], first['id'])
        self.store.execute('UPDATE x_accounts SET consecutive_failures=1 WHERE id=?', (first['id'],))
        self.assertEqual(self.pool.select_account()[0]['account_id'], second['id'])
        self.pool.update_account(first['id'], priority=24)
        self.assertEqual(self.pool.select_account()[0]['account_id'], first['id'])


class BlockedQueueTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store(directory.name)
        with self.store.connect() as db:
            init_schema(db)
        self.pool = AccountPool(self.store)

    def task(self, user='alice'):
        task, _ = self.store.submit(f'https://x.com/{user}/status/1', source='website')
        return task

    def test_unusable_account_surfaces_reason_instead_of_silent_queue(self):
        task = self.task()
        self.assertIsNone(self.store.claim(lane='fast', pool=self.pool))
        row = self.store.query('SELECT status,error,attempts,next_run FROM tasks WHERE id=?', (task['id'],))[0]
        self.assertEqual((row['status'], row['attempts']), ('retry', 0))
        self.assertIn('Cookie', row['error'])
        with self.store.connect() as db:
            self.pool.sync_primary_cookies(db, {'auth_token': 'fixture-token'})
        self.assertIsNotNone(self.store.claim(lane='fast', pool=self.pool))

    def test_blocked_rows_are_not_rewritten_on_every_poll(self):
        self.task('alice')
        self.task('bob')
        self.assertIsNone(self.store.claim(lane='fast', pool=self.pool))
        self.assertIsNone(self.store.claim(lane='fast', pool=self.pool))
        before = self.store.query('SELECT id,status,error,next_run FROM tasks ORDER BY id')
        for _ in range(3):
            self.assertIsNone(self.store.claim(lane='fast', pool=self.pool))
        self.assertEqual(self.store.query('SELECT id,status,error,next_run FROM tasks ORDER BY id'), before)

    def test_cooldown_reader_unifies_legacy_and_shared_keys(self):
        self.store.set_setting('x_rate_limit_until', 100)
        with self.store.connect() as db:
            self.assertEqual(self.store._cooldown_until(db), 100)
        self.store.set_setting('x_shared_rate_limit_until', 200)
        with self.store.connect() as db:
            self.assertEqual(self.store._cooldown_until(db), 200)
        self.store.set_setting('x_rate_limit_until', 0)
        with self.store.connect() as db:
            self.assertEqual(self.store._cooldown_until(db), 200)


class AccountRouteTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store(directory.name)
        with self.store.connect() as db:
            init_schema(db)
        self.pool = AccountPool(self.store)
        self.app = FastAPI()
        self.calls = []
        self.probe_result = (200, 'valid_handle')

        @self.app.exception_handler(HTTPException)
        async def app_error(request, exc):
            return JSONResponse({'error': exc.detail}, status_code=exc.status_code)

        def admin(authorization: str | None = Header(default=None)):
            if authorization != 'fixture-admin':
                raise HTTPException(403 if authorization else 401, '需要管理员登录')

        register_account_routes(self.app, self.pool, admin, self.probe)
        self.client = TestClient(self.app, headers={'Authorization': 'fixture-admin'})
        self.addCleanup(self.client.close)

    def probe(self, cookies, proxy):
        self.calls.append((cookies, proxy))
        if isinstance(self.probe_result, Exception):
            raise self.probe_result
        if callable(self.probe_result):
            return self.probe_result()
        return self.probe_result

    def create(self):
        response = self.client.post(BASE, json={'label': '测试账号', 'cookies': COOKIE})
        self.assertEqual(response.status_code, 201)
        self.assert_unexposed(response)
        return response.json()['id']

    def assert_unexposed(self, response):
        for secret in (AUTH, CSRF, 'cookies_json', 'auth_token', 'ct0'):
            self.assertNotIn(secret, response.text)

    def test_all_account_routes_reject_non_admin(self):
        actions = (('GET', BASE, None), ('POST', BASE, {'label': '访客', 'cookies': COOKIE}),
                   ('PATCH', BASE + '/primary', {'cookies': COOKIE}), ('DELETE', BASE + '/primary', None),
                   ('POST', BASE + '/primary/test', None))
        with TestClient(self.app) as visitor:
            for method, path, body in actions:
                for headers, expected in (({}, 401), ({'Authorization': 'fixture-scriptcat'}, 403)):
                    with self.subTest(method=method, path=path, expected=expected):
                        response = visitor.request(method, path, json=body, headers=headers)
                        self.assertEqual(response.status_code, expected)
                        self.assert_unexposed(response)
        self.assertFalse(self.calls)

    def test_strict_validation_does_not_echo_payload_or_unknown_keys(self):
        identifier = self.create()
        for body in ({'cookies': {'auth_token': AUTH, 'ct0': CSRF}}, {'priority': '3', 'cookies': COOKIE},
                     {'enabled': 1, 'cookies': COOKIE}, {AUTH: CSRF}, {'clear_local_backoff': 'false'}):
            response = self.client.patch(f'{BASE}/{identifier}', json=body)
            self.assertEqual(response.status_code, 422)
            self.assert_unexposed(response)
        response = self.client.post(BASE, content=f'{{"cookies":"{AUTH}",', headers={'Content-Type': 'application/json'})
        self.assertEqual(response.status_code, 422)
        self.assert_unexposed(response)
        response = self.client.post(f'{BASE}/{identifier}/test', json={'cookies': COOKIE})
        self.assertEqual(response.status_code, 422)
        self.assert_unexposed(response)
        self.assertFalse(self.calls)

    def test_routes_crud_status_and_public_metadata(self):
        identifier = self.create()
        response = self.client.get(BASE)
        self.assertEqual([set(a) for a in response.json()['items']], [PUBLIC_FIELDS, PUBLIC_FIELDS])
        self.assert_unexposed(response)
        response = self.client.patch(f'{BASE}/{identifier}', json={'label': '修改', 'priority': 5})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['label'], '修改')
        self.assert_unexposed(response)
        self.assertEqual(self.client.delete(BASE + '/primary').status_code, 400)
        self.assertEqual(self.client.delete(f'{BASE}/{identifier}').status_code, 200)
        self.assertEqual(self.client.delete(f'{BASE}/{identifier}').status_code, 404)

    def test_unclassified_service_error_cannot_echo_secrets(self):
        with patch.object(self.pool, 'list_accounts', side_effect=ValueError(COOKIE)):
            response = self.client.get(BASE)
        self.assertEqual(response.status_code, 500)
        self.assert_unexposed(response)

    def test_cookie_cannot_be_saved_in_label_and_revealed_after_clearing(self):
        response = self.client.post(BASE, json={'label': f'误填 {AUTH}', 'cookies': COOKIE})
        self.assertEqual(response.status_code, 400)
        self.assert_unexposed(response)
        identifier = self.create()
        response = self.client.patch(f'{BASE}/{identifier}', json={'label': CSRF, 'clear_cookies': True})
        self.assertEqual(response.status_code, 400)
        self.assert_unexposed(response)
        self.assert_unexposed(self.client.get(BASE))

    def test_account_conflict_is_mapped_to_409(self):
        identifier = self.create()
        with self.store.connect() as db:
            if 'account_id' not in {r['name'] for r in db.execute('PRAGMA table_info(tasks)')}:
                db.execute('ALTER TABLE tasks ADD COLUMN account_id TEXT')
            self.store.submit('archivefixture', db=db)
            db.execute('UPDATE tasks SET account_id=?', (identifier,))
        response = self.client.delete(f'{BASE}/{identifier}')
        self.assertEqual(response.status_code, 409)
        self.assert_unexposed(response)

    def test_probe_skips_account_in_existing_cooldown(self):
        identifier = self.create()
        rev = self.pool.list_accounts()[1]['credential_revision']
        self.pool.record_rate_limit(identifier, rev, 120)
        response = self.client.post(f'{BASE}/{identifier}/test')
        self.assertEqual(response.status_code, 429)
        self.assertGreater(int(response.headers['retry-after']), 0)
        self.assertFalse(self.calls)
        self.assert_unexposed(response)

    def test_probe_429_sets_independent_cooldown_and_prevents_second_call(self):
        identifier = self.create()
        self.probe_result = (429, AUTH)
        for _ in range(2):
            response = self.client.post(f'{BASE}/{identifier}/test')
            self.assertEqual(response.status_code, 429)
            self.assert_unexposed(response)
        self.assertEqual(len(self.calls), 1)
        self.assertGreater(self.pool.list_accounts()[1]['cooldown_until'], time.time())

    def test_probe_success_writes_metadata_but_never_echoes_cookie_or_proxy_parts(self):
        identifier = self.create()
        self.store.set_setting('x_proxy', 'http://proxyfixture:fixturepassword@127.0.0.1:7890')
        path = f'{BASE}/{identifier}/test'
        for name, expected in (('valid_handle', 'valid_handle'), (CSRF, None), ('proxyfixture', None)):
            self.probe_result = (200, name)
            with patch('xarchive.accounts.time.time', return_value=200):
                response = self.client.post(path)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['screen_name'], expected)
            self.assert_unexposed(response)
            row = self.pool.list_accounts()[1]
            self.assertEqual((row['screen_name'], row['auth_state'], row['last_ok_at']), (expected, 'ok', 200))
        self.assertEqual(self.calls[0], ({'auth_token': AUTH, 'ct0': CSRF}, self.store.setting('x_proxy')))

    def test_probe_errors_only_return_safe_classification(self):
        identifier = self.create()
        path = f'{BASE}/{identifier}/test'
        for result, expected in ((RuntimeError(COOKIE), 502), (TimeoutError(COOKIE), 504), ((401, AUTH), 400)):
            self.probe_result = result
            response = self.client.post(path)
            self.assertEqual(response.status_code, expected)
            self.assert_unexposed(response)
        info = self.pool.list_accounts()[1]
        self.assertEqual((info['auth_state'], info['last_error']), ('invalid', 'unauthorized'))
        self.probe_result = (200, 'recovered')
        self.assertEqual(self.client.post(path).json()['screen_name'], 'recovered')

    def test_inflight_success_for_rotated_credential_does_not_update_new_account(self):
        identifier = self.create()

        def rotate():
            self.pool.update_account(identifier, cookies_raw='auth_token=newfixture')
            return 200, 'old_screen_name'

        self.probe_result = rotate
        response = self.client.post(f'{BASE}/{identifier}/test')
        self.assertEqual(response.status_code, 409)
        self.assert_unexposed(response)
        row = self.pool.list_accounts()[1]
        self.assertEqual((row['screen_name'], row['last_ok_at'], row['auth_state']), (None, None, 'ok'))


if __name__ == '__main__':
    unittest.main()
