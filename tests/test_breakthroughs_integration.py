import io
import functools
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit

from fastapi.testclient import TestClient
from PIL import Image

from xarchive.app import create_app
from xarchive.engine import Engine
from xarchive.gallery_runner import legacy_main
from xarchive.store import LOCAL_TIME, Store
from xarchive.worker import Interrupted, Worker


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class BreakthroughIntegrationTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        with patch.dict('os.environ', {'XARCHIVE_SHARE_ORIGIN': 'https://share.example.test'}):
            self.app = create_app(root, run_worker=False)
        self.store = self.app.state.store
        self.client = self.enterContext(TestClient(self.app))
        self.assertEqual(self.client.post('/api/v1/auth/setup', json={'password': 'local-test-only'}).status_code, 200)

    def wait_for(self, operation, timeout=4):
        deadline = time.monotonic() + timeout
        while not (result := operation()):
            if time.monotonic() >= deadline:
                self.fail('后台任务未在等待期内完成')
            time.sleep(.01)
        return result

    def media(self, post_id='1', user='alice', kind='image', payload=None):
        folder = self.store.downloads / user
        folder.mkdir(exist_ok=True)
        path = folder / (post_id + ('_1.jpg' if kind == 'image' else '_1.mp4'))
        if payload is None:
            Image.new('RGB', (128, 64), 'navy').save(path)
        else:
            path.write_bytes(payload)
        with self.store.connect() as db:
            self.store.add_blogger(user, db)
            db.execute('INSERT INTO posts(id,user,url,added,content) VALUES (?,?,?,?,?)',
                       (post_id, user, f'https://x.com/{user}/status/{post_id}', time.time(), 'long text ' * 256))
            db.execute('INSERT INTO media(id,post_id,path,kind,size) VALUES (?,?,?,?,?)',
                       (int(post_id), post_id, f'{user}/{path.name}', kind, path.stat().st_size))
        return path

    def test_lanes_overlap_for_different_users_and_wait_for_both_during_deletion(self):
        self.media(user='bob')
        worker = self.app.state.worker
        alice, _ = self.store.subscribe('alice', 'once')
        alice_single, _ = self.store.submit('https://x.com/alice/status/2')
        started = {name: threading.Event() for name in ('alice', 'bob')}
        cancelled, release_bob, release_alice = (threading.Event() for _ in range(3))

        def runner(task, interrupted, _):
            user = task['user']
            started[user].set()
            if user == 'bob':
                self.wait_for(interrupted)
                cancelled.set()
                release_bob.wait(5)
                raise Interrupted()
            release_alice.wait(5)
            return 0, 0

        self.client.put('/api/v1/settings', json={'cookies': 'auth_token=fixture-primary'})
        worker.runner = runner
        with patch('xarchive.store.in_update_window', return_value=True):
            # Give the slow lane a head start, then wait for the fast lane to go idle.
            self.store.execute('UPDATE tasks SET next_run=? WHERE id=?', (time.time() + 60, alice_single['id']))
            worker.start()
            try:
                self.assertTrue(started['alice'].wait(2))
                self.wait_for(worker.healthy)
                self.store.execute('UPDATE tasks SET next_run=0 WHERE id=?', (alice_single['id'],))
                submitted = self.client.post('/api/v1/tasks', json={'url': 'https://x.com/bob/status/1'}).json()['task']
                self.assertTrue(started['bob'].wait(.85), '快道没有被提交立即唤醒')
                active = self.client.get('/api/v1/tasks/overview').json()['items']
                self.assertEqual({row['id']: row['lane'] for row in active if row['status'] == 'running'},
                                 {alice['id']: 'slow', submitted['id']: 'fast'})
                self.assertEqual(self.client.get('/health').json()['lanes'], {'fast': True, 'slow': True})
                responses = []
                delete = threading.Thread(target=lambda: responses.append(self.client.delete('/api/v1/posts/1')))
                delete.start()
                try:
                    self.assertTrue(cancelled.wait(2))
                    self.assertTrue(delete.is_alive())
                    self.assertTrue((self.store.downloads / 'bob' / '1_1.jpg').exists())
                finally:
                    release_bob.set()
                    delete.join(4)
                self.assertEqual(responses[0].status_code, 200)
                self.assertEqual(self.store.query('SELECT status FROM tasks WHERE id=?', (alice['id'],))[0]['status'], 'running')
                self.assertEqual(self.store.query('SELECT status FROM tasks WHERE id=?', (alice_single['id'],))[0]['status'], 'queued')
            finally:
                release_bob.set()
                release_alice.set()
                worker.stop()

    def test_lane_priority_and_history_tasks_claim_around_the_clock(self):
        slow, _ = self.store.subscribe('alice', 'once')
        self.store.submit('alice', source='update')
        single, _ = self.store.submit('https://x.com/bob/status/2')
        night = datetime(2030, 1, 2, 2, tzinfo=LOCAL_TIME).timestamp()
        self.assertIn('account_id', self.store.query('SELECT * FROM tasks LIMIT 1')[0])
        self.assertEqual(self.store.claim(lane='fast', timestamp=night)['id'], single['id'])
        claimed = Store(self.store.root).claim(lane='slow', timestamp=night)
        self.assertEqual((claimed['id'], claimed['source'], claimed['task_kind']),
                         (slow['id'], 'subscription', 'history'))
        self.store.finish(claimed)
        self.assertIsNone(self.store.claim(lane='slow', timestamp=night))

    def test_deletion_waits_for_both_lanes_when_post_uses_an_alias_folder(self):
        old = self.media(user='alice')
        self.store.execute("UPDATE posts SET user='renamed' WHERE id='1'")
        self.store.submit('https://x.com/renamed/status/1')
        self.store.subscribe('alice', 'once')
        started = {name: threading.Event() for name in ('fast', 'slow')}
        cancelled = {name: threading.Event() for name in ('fast', 'slow')}
        released = {name: threading.Event() for name in ('fast', 'slow')}

        def runner(job, interrupted, _):
            lane = 'fast' if job['post_id'] else 'slow'
            started[lane].set()
            self.wait_for(interrupted)
            cancelled[lane].set()
            released[lane].wait(5)
            raise Interrupted()

        worker = self.app.state.worker
        worker.runner = runner
        self.client.put('/api/v1/settings', json={'cookies': 'auth_token=fixture-only'})
        with patch('xarchive.store.in_update_window', return_value=True):
            worker.start()
            try:
                self.assertTrue(all(event.wait(2) for event in started.values()))
                responses = []
                removal = threading.Thread(target=lambda: responses.append(self.client.delete('/api/v1/posts/1')))
                removal.start()
                try:
                    self.assertTrue(all(event.wait(2) for event in cancelled.values()))
                    released['fast'].set()
                    self.wait_for(lambda: not self.store.query("SELECT 1 FROM tasks WHERE status='running'"))
                    self.assertTrue(old.is_file())
                    self.assertTrue(removal.is_alive())
                finally:
                    released['slow'].set()
                    removal.join(4)
                self.assertEqual(responses[0].status_code, 200)
                self.assertFalse(old.exists())
            finally:
                for event in released.values():
                    event.set()
                worker.stop()

    def test_engine_uses_bound_credentials_and_other_account_keeps_working(self):
        old = self.client.put('/api/v1/settings', json={'cookies': 'auth_token=primary-fixture'})
        self.assertEqual(old.status_code, 200)
        self.assertTrue(self.client.get('/api/v1/settings').json()['cookie_configured'])
        secondary = self.client.post('/api/v1/accounts', json={'label': '备用', 'cookies': 'auth_token=secondary-fixture'})
        self.assertEqual(secondary.status_code, 201)
        second_account = secondary.json()['id']
        pool = self.app.state.account_pool
        first, _ = self.store.submit('https://x.com/alice/status/1')
        second, _ = self.store.submit('https://x.com/bob/status/2')
        self.store.execute('UPDATE tasks SET account_id=? WHERE id=?', (second_account, second['id']))
        seen = []
        engine = Engine(self.store)

        def run_process(command, **kwargs):
            with open(command[command.index('-c') + 1], encoding='utf-8') as config:
                seen.append(json.load(config)['extractor']['twitter']['cookies']['auth_token'])
            output = ('XARCHIVE_EVENT {"type":"rate_limit","scope":"account","retry_after":120}\n'
                      if len(seen) == 1 else 'XARCHIVE_POST 2\n')
            return SimpleNamespace(poll=lambda: 0, returncode=0, stdout=io.StringIO(output))

        worker = Worker(self.store, engine, pool=pool)
        with patch('xarchive.engine.subprocess.Popen', side_effect=run_process):
            self.assertTrue(worker.run_one('fast'))
            self.assertTrue(worker.run_one('fast'))
        self.assertEqual(seen, ['primary-fixture', 'secondary-fixture'])
        self.assertEqual(self.store.query('SELECT status,account_id FROM tasks WHERE id=?', (first['id'],)),
                         [{'status': 'retry', 'account_id': 'primary'}])
        self.assertEqual(next(item for item in pool.list_accounts() if item['id'] == second_account)['auth_state'], 'ok')
        self.assertEqual(self.client.get('/api/v1/stats').json()['cooldown_until'], 0)
        self.client.post(f"/api/v1/tasks/{first['id']}/retry")
        self.store.execute('UPDATE tasks SET next_run=0,cooldown_until=0 WHERE id=?', (first['id'],))
        self.assertIsNone(self.store.claim(lane='fast', pool=pool))
        self.assertNotIn('_credentials', self.client.get(f"/api/v1/tasks/{first['id']}").json()['task'])
        self.client.put('/api/v1/settings', json={'clear_cookies': True})
        self.assertFalse(self.client.get('/api/v1/settings').json()['cookie_configured'])

    def test_auth_and_shared_cooldown_use_the_claimed_credential_revision(self):
        self.client.put('/api/v1/settings', json={'cookies': 'auth_token=primary-fixture'})
        pool = self.app.state.account_pool
        task, _ = self.store.submit('https://x.com/alice/status/1')
        worker = Worker(self.store, Engine(self.store), pool=pool)
        event = 'XARCHIVE_EVENT {"type":"auth_failure","status":403}\n'

        def result(output):
            return SimpleNamespace(poll=lambda: 0, returncode=0, stdout=io.StringIO(output))

        def stale_failure(*args, **kwargs):
            self.client.put('/api/v1/settings', json={'cookies': 'auth_token=fresh-fixture'})
            return result(event)

        with patch('xarchive.engine.subprocess.Popen', side_effect=stale_failure):
            self.assertTrue(worker.run_one('fast'))
        self.assertEqual(pool.list_accounts()[0]['auth_state'], 'ok')
        self.store.execute('UPDATE tasks SET next_run=0 WHERE id=?', (task['id'],))
        with patch('xarchive.engine.subprocess.Popen', return_value=result(event)):
            self.assertTrue(worker.run_one('fast'))
        self.assertEqual(pool.list_accounts()[0]['auth_state'], 'invalid')
        self.assertIsNone(self.store.claim(lane='fast', pool=pool))
        self.client.put('/api/v1/settings', json={'cookies': 'auth_token=restored-fixture'})
        self.store.execute('UPDATE tasks SET next_run=0 WHERE id=?', (task['id'],))
        with patch('xarchive.engine.subprocess.Popen', return_value=result(
                'XARCHIVE_EVENT {"type":"rate_limit","scope":"shared","retry_after":60}\n')):
            self.assertTrue(worker.run_one('fast'))
        cooldown = self.client.get('/api/v1/stats').json()['cooldown_until']
        self.assertGreater(cooldown, time.time())
        self.assertEqual(self.client.get('/api/v1/tasks/overview').json()['cooldown_until'], cooldown)

    def test_webp_etag_metadata_filter_and_delete_cleanup(self):
        self.media()
        thumb = '/api/v1/media/1/thumb'
        image = self.client.get(thumb)
        self.assertEqual(image.status_code, 200)
        self.assertEqual(Image.open(io.BytesIO(image.content)).format, 'WEBP')
        etag = {'If-None-Match': image.headers['etag']}
        self.assertEqual(self.client.get(thumb, headers=etag).status_code, 304)
        from xarchive.media_assets import ThumbBusyError
        with patch.object(self.app.state.media_assets, 'get_thumbnail', side_effect=ThumbBusyError(3)):
            busy = self.client.get(thumb)
        self.assertEqual((busy.status_code, busy.headers['Retry-After']), (503, '3'))
        feed = self.client.get('/api/v1/posts', params={'orientation': 'landscape', 'min_size': 1}).json()
        media = feed['items'][0]['media'][0]
        self.assertEqual((media['width'], media['height'], media['orientation']), (128, 64, 'landscape'))
        self.assertTrue(media['thumb_url'].startswith(thumb))
        self.assertFalse({'sha256', 'probe_error', 'file_sig'}.intersection(media))
        self.assertEqual(self.client.get('/api/v1/posts?orientation=portrait').json()['total'], 0)
        thumbnail = self.app.state.media_assets.get_thumbnail(1)
        self.assertTrue(thumbnail.is_file())
        self.assertEqual(self.client.delete('/api/v1/posts/1').status_code, 200)
        self.assertFalse(thumbnail.exists())
        self.assertEqual(self.client.get(thumb, headers=etag).status_code, 404)

    def test_backup_and_maintenance_routes(self):
        path = self.media()
        path.write_bytes(b'')
        prefix = '/api/v1/maintenance/'
        with TestClient(self.app) as visitor:
            for route in (prefix + 'scan', prefix + 'dedupe', prefix + 'repair', '/api/v1/backups'):
                self.assertEqual(visitor.post(route, json={}).status_code, 401)
        scan = self.client.post(prefix + 'scan', json={'mode': 'deep'}).json()
        report = self.wait_for(lambda: self.completed_report(prefix + 'report'))
        self.assertEqual(report['job_id'], scan['job_id'])
        request = {'report_id': scan['job_id']}
        self.assertEqual(self.client.post(prefix + 'dedupe', json=request).status_code, 200)
        queued, _ = self.store.submit('https://x.com/alice/status/1')
        repair = self.client.post(prefix + 'repair', json=request).json()
        self.assertEqual(repair['existing_tasks'][0]['id'], queued['id'])
        self.assertEqual(self.store.query('SELECT source FROM tasks'), [{'source': 'maintenance_repair'}])
        self.assertEqual(self.client.post('/api/v1/backups').status_code, 202)
        backup = self.wait_for(lambda: self.client.get('/api/v1/backups').json().get('items'))[0]
        download = self.client.get('/api/v1/backups/' + backup['id'] + '/download')
        self.assertEqual(download.status_code, 200)
        self.assertTrue(download.content.startswith(b'SQLite format 3\0'))
        with sqlite3.connect(':memory:') as snapshot:
            snapshot.deserialize(download.content)
            self.assertEqual(snapshot.execute('SELECT id FROM posts').fetchone(), ('1',))

    def completed_report(self, url):
        data = self.client.get(url).json()
        return data if data.get('status') == 'completed' else None

    def test_gallery_structures_account_limit_and_api_unauthorized(self):
        from contextlib import redirect_stdout
        from requests import Session

        for status, headers, expected in (
            (429, {'X-Rate-Limit-Scope': 'account', 'Retry-After': '99'}, '"scope": "account"'),
            (401, {}, '"type": "auth_failure"'),
        ):
            with self.subTest(status=status):
                output = io.StringIO()

                def request():
                    Session().request('GET', 'https://x.com/i/api/graphql/fixture/TweetDetail')
                    self.fail('上游限流或会话失效后继续执行')

                with patch('requests.Session.request', return_value=SimpleNamespace(status_code=status, headers=headers)), \
                        patch('xarchive.gallery_runner.main', side_effect=request), redirect_stdout(output):
                    legacy_main()
                self.assertIn(expected, output.getvalue())

    def test_repair_download_replaces_inode_not_the_other_hardlink(self):
        target = self.media(payload=b'corrupt bytes')
        alias = target.with_name('already-linked.jpg')
        os.link(target, alias)
        self.assertEqual(self.client.get('/api/v1/media/1/thumb').status_code, 404)
        self.assertEqual(self.store.query('SELECT health FROM media'), [{'health': 'corrupt'}])
        source = Path(self.enterContext(tempfile.TemporaryDirectory()))
        Image.new('RGB', (128, 64), 'green').save(source / 'replacement.jpg')
        server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(source)))
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        self.addCleanup(server_thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.store.set_setting('x_cookies', {'auth_token': 'fixture-only'})
        self.store.submit('https://x.com/alice/status/1', source='maintenance_repair')
        task = self.store.claim(lane='fast')
        task['url'] = f'http://127.0.0.1:{server.server_port}/replacement.jpg'
        engine = Engine(self.store)
        config = engine.config(task)
        config['extractor']['keywords'] = {'tweet_id': 1, 'num': 1, 'author': {'name': 'alice'}}
        with patch.object(engine, 'config', return_value=config):
            engine(task, lambda: False, lambda _: None)
        self.assertEqual(target.read_bytes(), (source / 'replacement.jpg').read_bytes())
        self.assertEqual(alias.read_bytes(), b'corrupt bytes')
        self.assertFalse(list(target.parent.glob('.repair-*.part')))
        self.assertEqual(self.client.get('/api/v1/media/1/thumb').status_code, 200)

    def test_http_allowlist_range_and_revocation(self):
        self.media(kind='video', payload=b'0123456789' * 512)
        gzip = {'Accept-Encoding': 'gzip'}
        self.assertEqual(self.client.get('/api/v1/posts', headers=gzip).headers.get('Content-Encoding'), 'gzip')
        self.assertEqual(self.client.get('/static/app.js', headers=gzip).headers.get('Content-Encoding'), 'gzip')
        self.assertNotIn('Content-Encoding', self.client.get('/integrations/xarchive.user.js', headers=gzip).headers)
        media = '/api/v1/media/1'
        part = self.client.get(media, headers={**gzip, 'Range': 'bytes=2-4'})
        self.assertEqual((part.status_code, part.content), (206, b'234'))
        self.assertNotIn('Content-Encoding', part.headers)
        self.assertIn('private', part.headers['Cache-Control'])
        share = urlsplit(self.client.post('/api/v1/posts/1/share').json()['url']).path + '/media/1'
        with TestClient(self.app) as visitor:
            result = visitor.get(share, headers=gzip)
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.headers['Cache-Control'], 'private, no-store')
            self.assertNotIn('Content-Encoding', result.headers)
            etag = {'If-None-Match': result.headers['etag']}
            self.client.delete('/api/v1/posts/1/share')
            self.assertEqual(visitor.get(share, headers=etag).status_code, 404)
