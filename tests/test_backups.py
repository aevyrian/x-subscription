import json
import os
import shutil
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient

from xarchive.library import list_posts
from xarchive.store import Store


class BackupTests(unittest.TestCase):
    def setUp(self):
        from xarchive.backups import BackupService, register_backup_routes

        root = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(root)
        self.service = BackupService(self.store)
        self.addCleanup(self.service.stop)
        app = FastAPI()

        def admin(x_account: str = Header(default='')):
            if not x_account:
                raise HTTPException(401)
            if x_account != 'admin':
                raise HTTPException(403)

        register_backup_routes(app, self.service, admin)
        self.app = app
        self.client = self.enterContext(TestClient(app, headers={'X-Account': 'admin'}))
        self.url = '/api/v1/backups'
        self.directory = self.store.config / 'backups'
        self.store.subscribe('example', 'daily')
        with self.store.connect() as db:
            db.executemany('INSERT INTO posts(rowid,id,user,content,url,added) VALUES(?,?,?,?,?,0)', [
                (10, '101', 'example', '删除夹具', ''), (31, '102', 'example', '热备演练关键字', ''),
            ])
            db.execute("DELETE FROM posts WHERE id='101'")

    def test_live_wal_snapshot_restores_posts_subscriptions_and_fts_in_new_store(self):
        with closing(sqlite3.connect(self.store.path)) as writer:
            writer.execute("UPDATE posts SET content='热备演练已提交' WHERE id='102'")
            writer.commit()
            writer.execute("UPDATE posts SET content='不应备份的未提交内容' WHERE id='102'")
            snapshot = self.service.create_backup()
            writer.rollback()
        self.assertEqual(snapshot['status'], 'verified')
        self.assertIsNotNone(snapshot['verified_at'])
        self.assertRegex(snapshot['id'], r'^archive-\d{8}-\d{6}\.sqlite3$')
        saved = self.directory / snapshot['id']
        self.assertEqual(snapshot['size'], saved.stat().st_size)
        with closing(sqlite3.connect(saved)) as db:
            self.assertEqual(db.execute('PRAGMA quick_check').fetchall(), [('ok',)])
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
            db.execute("INSERT INTO posts_fts(posts_fts,rank) VALUES('integrity-check',1)")

        restored_root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (restored_root / 'config').mkdir()
        shutil.copyfile(saved, restored_root / 'config' / 'archive.sqlite3')
        restored = Store(restored_root)
        self.assertTrue(restored.fts_enabled)
        self.assertEqual(restored.query('SELECT rowid,id,content FROM posts'), [
            {'rowid': 31, 'id': '102', 'content': '热备演练已提交'},
        ])
        self.assertEqual(restored.query('SELECT user,schedule FROM subscriptions'), [
            {'user': 'example', 'schedule': 'daily'},
        ])
        self.assertEqual([p['id'] for p in list_posts(restored, q='演练已')['items']], ['102'])
        self.assertEqual(restored.query("SELECT rowid FROM posts_fts WHERE posts_fts MATCH '演练已'"), [{'rowid': 31}])

    def test_concurrent_post_returns_409_and_reports_running_state(self):
        began, proceed, done = threading.Event(), threading.Event(), threading.Event()
        original = self.service._create_snapshot

        def held_snapshot():
            began.set()
            try:
                if not proceed.wait(5):
                    raise TimeoutError
                return original()
            finally:
                done.set()

        with patch.object(self.service, '_create_snapshot', held_snapshot):
            try:
                self.assertEqual(self.client.post(self.url).status_code, 202)
                self.assertTrue(began.wait(5))
                self.assertTrue(self.client.get(self.url).json()['task']['running'])
                self.assertEqual(self.client.post(self.url).status_code, 409)
            finally:
                proceed.set()
                self.assertTrue(done.wait(5))

    def test_rotation_keeps_seven_and_catches_up_after_active_download(self):
        first = self.service.create_backup()['id']
        historical = self.directory / 'old-release'
        historical.mkdir()
        sentinel = historical / first
        sentinel.write_bytes(b'historical backup')
        unrelated = self.directory / 'archive-keep.sqlite3'
        unrelated.write_bytes(b'unrelated backup')
        with self.service.read_lease(first):
            newest = [self.service.create_backup()['id'] for _ in range(8)]
            self.assertEqual({r['id'] for r in self.service.list_backups()}, {first, *newest[-7:]})
        self.assertEqual([r['id'] for r in self.service.list_backups()], newest[-7:][::-1])
        self.assertEqual(sentinel.read_bytes(), b'historical backup')
        self.assertEqual(unrelated.read_bytes(), b'unrelated backup')

    def test_download_holds_lease_until_stream_finishes(self):
        identifier = self.service.create_backup()['id']
        download = f'{self.url}/{identifier}/download'
        deletion = f'{self.url}/{identifier}'
        statuses = []

        async def check_lease_in_stream(scope, receive, send):
            async def inspect(message):
                if message['type'] == 'http.response.start' and scope['path'] == download:
                    statuses.append(self.client.delete(deletion).status_code)
                await send(message)

            await self.app(scope, receive, inspect)

        with TestClient(check_lease_in_stream, headers={'X-Account': 'admin'}) as client:
            response = client.get(download)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(statuses, [409])
        self.assertEqual(response.headers['Cache-Control'], 'private, no-store')
        self.assertIn(identifier, response.headers['Content-Disposition'])
        self.assertEqual(response.content, (self.directory / identifier).read_bytes())
        self.assertEqual(self.client.delete(deletion).status_code, 200)
        self.assertEqual(self.client.get(download).status_code, 404)

    def test_interrupted_download_releases_the_lease(self):
        identifier = self.service.create_backup()['id']

        async def disconnect(scope, receive, send):
            async def fail_on_body(message):
                if message['type'] == 'http.response.body':
                    raise ConnectionResetError('客户端下载已断开')
                await send(message)

            await self.app(scope, receive, fail_on_body)

        with TestClient(disconnect, headers={'X-Account': 'admin'}) as client:
            with self.assertRaises(ConnectionResetError):
                client.get(f'{self.url}/{identifier}/download')
        self.assertEqual(self.client.delete(f'{self.url}/{identifier}').status_code, 200)

    def test_routes_require_admin_and_never_resolve_untrusted_ids_or_links(self):
        identifier = self.service.create_backup()['id']
        for method, url in [('GET', self.url), ('POST', self.url),
                            ('GET', f'{self.url}/{identifier}/download'), ('DELETE', f'{self.url}/{identifier}')]:
            with self.subTest(method=method, url=url):
                self.assertEqual(self.client.request(method, url, headers={'X-Account': ''}).status_code, 401)
                self.assertEqual(self.client.request(method, url, headers={'X-Account': 'scriptcat'}).status_code, 403)

        for invalid in ('..%5Carchive.sqlite3', 'archive-20260101-000000.sqlite3.json',
                        'archive-２０２６0101-000000.sqlite3'):
            self.assertEqual(self.client.get(f'{self.url}/{invalid}/download').status_code, 404)
            self.assertEqual(self.client.delete(f'{self.url}/{invalid}').status_code, 404)
        data = self.client.get(self.url).json()
        self.assertNotIn(json.dumps(str(self.store.root))[1:-1], json.dumps(data))
        self.assertEqual(data['schedule']['timezone'], 'Asia/Shanghai')
        self.assertTrue(data['notice'])

        link = self.directory / 'archive-20260101-000000.sqlite3'
        try:
            link.symlink_to(self.store.path)
        except OSError as exc:
            if os.name != 'nt' or exc.winerror != 1314:
                raise
            os.link(self.store.path, link)
        self.assertEqual(self.client.get(f'{self.url}/{link.name}/download').status_code, 404)
        self.assertEqual(self.client.delete(f'{self.url}/{link.name}').status_code, 404)
        self.assertTrue(self.store.path.is_file())

    def test_unverified_or_changed_snapshots_cannot_be_downloaded(self):
        first = self.service.create_backup()
        (self.directory / (first['id'] + '.json')).unlink()
        second = self.service.create_backup()
        with (self.directory / second['id']).open('ab') as file:
            file.write(b'changed')
        self.assertEqual({r['id']: r['status'] for r in self.service.list_backups()}, {
            first['id']: 'pending', second['id']: 'corrupt',
        })
        for row in (first, second):
            self.assertEqual(self.client.get(f'{self.url}/{row["id"]}/download').status_code, 409)

    def test_low_disk_or_failed_validation_preserves_old_snapshot_and_no_temp_files(self):
        from xarchive.backups import BackupError

        original = self.service.create_backup()
        before = {p.name: p.read_bytes() for p in self.directory.iterdir()}
        with patch('xarchive.backups.shutil.disk_usage', return_value=SimpleNamespace(free=10)):
            with self.assertRaisesRegex(BackupError, '空间'):
                self.service.create_backup()
        self.store.execute("DROP TRIGGER posts_fts_update")
        self.store.execute("UPDATE posts SET content='损坏全文索引' WHERE id='102'")
        with self.assertRaisesRegex(BackupError, '全文索引'):
            self.service.create_backup()
        self.assertEqual(self.service.list_backups(), [original])
        self.assertEqual({p.name: p.read_bytes() for p in self.directory.iterdir()}, before)

    def test_foreign_key_damage_is_not_published(self):
        from xarchive.backups import BackupError

        with closing(sqlite3.connect(self.store.path)) as db:
            db.execute('PRAGMA foreign_keys=OFF')
            db.execute("UPDATE subscriptions SET user='missing'")
            db.commit()
        with self.assertRaisesRegex(BackupError, '外键'):
            self.service.create_backup()
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_manifest_publish_failure_cleans_up_only_the_new_snapshot(self):
        from xarchive.backups import BackupError

        original = self.service.create_backup()
        replace = os.replace

        def fail_manifest(source, target):
            if target.name.endswith('.json'):
                raise OSError('清单无法发布')
            replace(source, target)

        with patch('xarchive.backups.os.replace', side_effect=fail_manifest):
            with self.assertRaises(BackupError):
                self.service.create_backup()
        self.assertEqual(self.service.list_backups(), [original])
        self.assertEqual({p.name for p in self.directory.iterdir()}, {original['id'], original['id'] + '.json'})

    def test_scheduler_catches_up_once_per_beijing_day(self):
        from xarchive.backups import BEIJING

        # 16:01 UTC is already the next day in Beijing, although its filename is still UTC.
        moment = datetime(2026, 1, 2, 16, 1, tzinfo=UTC)
        with patch('xarchive.backups._now', return_value=moment) as clock:
            self.service.create_backup()
            clock.return_value = moment + timedelta(hours=4)
            self.service._run_scheduled_backup()
            self.assertEqual(len(self.service.list_backups()), 1)
            clock.return_value += timedelta(days=1)
            self.service._run_scheduled_backup()
            rows = self.service.list_backups()
            self.assertEqual(len(rows), 2)
            next_run = datetime.fromisoformat(self.service.status()['schedule']['next_run_at'])
            self.assertEqual(next_run, datetime(2026, 1, 5, 3, 30, tzinfo=BEIJING))

    def test_scheduler_starts_and_stops_without_running_twice_on_the_same_day(self):
        finished = threading.Event()
        real_finish = self.service._finish

        def record_finish(**kwargs):
            real_finish(**kwargs)
            finished.set()

        with patch('xarchive.backups._now', return_value=datetime(2026, 1, 2, 20, 1, tzinfo=UTC)):
            with patch.object(self.service, '_finish', side_effect=record_finish):
                self.service.start()
                self.service.start()
                self.assertTrue(finished.wait(5))
                self.assertTrue(self.service.status()['schedule']['enabled'])
                self.service.stop()
                self.assertFalse(self.service.status()['schedule']['enabled'])
                self.assertEqual(len(self.service.list_backups()), 1)


if __name__ == '__main__':
    unittest.main()
