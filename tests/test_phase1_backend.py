import io
import json
import os
import socketserver
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

from xarchive.app import create_app
from xarchive.engine import Engine, _request_x_connection
from xarchive.library import index_folder, list_posts
from xarchive.store import Store
from xarchive.worker import Interrupted


class PhaseOneTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.app = create_app(self.root / 'data', run_worker=False)
        self.store = self.app.state.store
        self.client = self.enterContext(TestClient(self.app))
        self.client.post('/api/v1/auth/setup', json={'password': 'phase-one-admin'})

    def post(self, identifier, user='alice', name='', content='', date='2026-01-02 12:00:00'):
        with self.store.connect() as db:
            self.store.add_blogger(user, db)
            db.execute('''INSERT INTO posts(id,user,display_name,content,posted_at,url,added)
                          VALUES (?,?,?,?,?,'url',0)''', (str(identifier), user, name, content, date))

    def media(self, identifier, path, size):
        self.store.execute('INSERT INTO media(post_id,path,kind,size) VALUES (?,?,?,?)',
                           (str(identifier), path, 'image', size))

    def test_historical_migration_is_additive_and_idempotent(self):
        root = self.root / 'pre-phase'
        (root / 'config').mkdir(parents=True)
        with closing(sqlite3.connect(root / 'config' / 'archive.sqlite3')) as old, old:
            old.execute('''CREATE TABLE posts(id TEXT PRIMARY KEY,user TEXT NOT NULL,display_name TEXT NOT NULL DEFAULT '',
                           content TEXT NOT NULL DEFAULT '',posted_at TEXT NOT NULL DEFAULT '',url TEXT NOT NULL,
                           favorite INTEGER NOT NULL DEFAULT 0,tags TEXT NOT NULL DEFAULT '',
                           note TEXT NOT NULL DEFAULT '',added REAL NOT NULL)''')
            old.execute("INSERT INTO posts VALUES ('123','alice','旧昵称','保留全文','','url',1,'标签','保留备注',0)")
        store = Store(root)
        first = store.query('SELECT * FROM posts')[0]
        self.assertGreater(first.get('rand_key', 0), 0)
        self.assertEqual(list_posts(store, q='保留全文')['total'], 1)
        self.assertEqual(Store(root).query('SELECT * FROM posts'), [first])
        self.assertEqual((first['favorite'], first['tags'], first['note']), (1, '标签', '保留备注'))
        self.assertEqual(store.query('PRAGMA quick_check'), [{'quick_check': 'ok'}])
        self.assertEqual(store.query('PRAGMA foreign_key_check'), [])
        for pragma, value in (('foreign_keys', 1), ('synchronous', 2), ('temp_store', 2),
                              ('cache_size', -65536), ('busy_timeout', 15000), ('journal_mode', 'wal')):
            self.assertEqual(next(iter(store.query('PRAGMA ' + pragma)[0].values())), value)

    def test_multiword_substrings_history_and_fts_edits(self):
        self.post(1, name='以往昵称', content='A FOCUS 在海边')
        self.post(2, name='新昵称', content='FOCUS 今天')
        self.post(3, user='bob', content='FOCUS 海边')
        self.client.patch('/api/v1/posts/2', json={'tags': '研究_%', 'note': '野外纪录'})
        for query, expected in (
            ('海 focus', ['3', '1']), ('海边 focus', ['3', '1']), ('在海边 FoCuS', ['1']),
            ('以往昵称 今天', ['2']), ('@ALICE focus', ['2', '1']), ('研究_% 野外', ['2']),
        ):
            with self.subTest(query=query):
                self.assertEqual([p['id'] for p in list_posts(self.store, q=query)['items']], expected)
        self.client.patch('/api/v1/posts/2', json={'note': '新备注内容'})
        self.assertEqual(list_posts(self.store, q='野外纪录')['total'], 0)
        self.assertEqual(list_posts(self.store, q='新备注')['total'], 1)
        self.store.execute("DELETE FROM posts WHERE id='2'")
        self.assertEqual(list_posts(self.store, q='新备注')['total'], 0)

    def test_indexed_random_pages_wrap_and_filter(self):
        for n in range(1, 34):
            self.post(n, content='随机测试', user='alice' if n % 2 else 'bob')
            self.store.execute('UPDATE posts SET rand_key=? WHERE id=?', (n * (2**63-1) // 34, str(n)))
        self.store.execute("UPDATE posts SET favorite=1,tags='标签' WHERE user='alice'")
        filters = dict(order='random', seed='phase-one', limit=3, favorite=True, tag='标签', q='随机测试', user='alice')
        first = list_posts(self.store, **filters)
        self.post(99, content='随机测试')
        self.store.execute("UPDATE posts SET favorite=1,tags='标签',added=? WHERE id='99'", (first['snapshot'] + 1,))
        items = [p['id'] for offset in range(0, 20, 3)
                 for p in list_posts(self.store, **filters, offset=offset, snapshot=first['snapshot'])['items']]
        self.assertEqual(len(items), 17)
        self.assertEqual(set(items), {str(n) for n in range(1, 34, 2)})
        self.assertEqual(items[:3], [p['id'] for p in first['items']])
        self.assertNotEqual(items[:3], [p['id'] for p in list_posts(
            self.store, **dict(filters, seed='another'), snapshot=first['snapshot'])['items']])
        self.assertNotIn('rand_key', first['items'][0])

    def test_all_narrow_random_filters_match_once_and_wrap(self):
        for n in range(1, 8):
            self.post(n, content='sunset observations' if n != 7 else 'other')
            self.media(n, f'alice/{n}_1.jpg', 10 if n != 6 else 0)
            self.store.execute('UPDATE posts SET rand_key=?,favorite=1,tags=?,note=?,posted_at=? WHERE id=?',
                               (9 * 10**18 if n == 2 else n * 2**60, 'Travel' if n != 5 else 'other', 'note' if n != 4 else '',
                                '2026-01-02' if n != 3 else '2025-12-31', str(n)))
        statements, connect = [], self.store.connect

        @contextmanager
        def traced():
            with connect() as db:
                db.set_trace_callback(statements.append)
                yield db

        filters = dict(order='random', seed='1', q='sunset observations', tag='travel',
                       kind='image', has_note=True, date_from='2026-01-01', date_to='2026-01-03',
                       user='alice', favorite=True)
        with patch.object(self.store, 'connect', traced):
            result = list_posts(self.store, **filters)
        self.assertEqual(result['total'], 2)
        post_queries = [sql for sql in statements if 'm.post_id=posts.id' in sql]
        self.assertEqual(len(post_queries), 1)
        self.assertNotIn('posts_user_favorite_random', post_queries[0])
        self.assertEqual([p['id'] for p in result['items']], ['2', '1'])
        second = list_posts(self.store, **filters, offset=1, limit=1, snapshot=result['snapshot'])
        self.assertEqual([p['id'] for p in second['items']], ['1'])
        beyond = list_posts(self.store, **filters, offset=2, snapshot=result['snapshot'])
        self.assertEqual((beyond['total'], beyond['items']), (2, []))

    def test_fallback_search_without_trigram_still_matches_literal_terms(self):
        self.post(1, name='旧显示名称', content='字面 A_B: 潮汐观察')
        self.post(2, name='现在的名字', content='FOCUS')
        self.post(3, user='bob', content='字面 aXb: 潮汐观察')
        self.store.fts_enabled = False
        self.assertEqual([p['id'] for p in list_posts(self.store, q='潮汐观察 A_B')['items']], ['1'])
        self.assertEqual([p['id'] for p in list_posts(self.store, q='旧显示名称 focus')['items']], ['2'])

    def test_snapshot_excludes_rows_from_an_uncommitted_writer(self):
        self.post(1)
        with self.store.connect() as writer:
            writer.execute("INSERT INTO posts(id,user,url,added) VALUES ('2','alice','url',?)", (time.time() - 1,))
            first = list_posts(self.store, order='random', seed='write-fence')
            self.assertEqual(first['total'], 1)
        after = list_posts(self.store, order='random', seed='write-fence', snapshot=first['snapshot'])
        self.assertEqual([post['id'] for post in after['items']], ['1'])

    def test_plan_aggregate_health_and_page_preserve_subscription_fields(self):
        self.post(10, name='曾用名')
        self.post(9)
        self.post(11, user='bob')
        self.media(10, 'alice/10_1.jpg', 10)
        self.media(10, '@legacy/alice/10_2.jpg', 20)
        self.media(11, 'bob/11_1.jpg', 0)
        a, _ = self.store.subscribe('alice', 'weekly')
        self.store.subscribe('bob', 'monthly')
        self.store.edit_subscription('bob', 'monthly', False)
        self.store.execute("UPDATE tasks SET status='failed',error='测试失败' WHERE id=?", (a['id'],))
        self.store.execute("UPDATE bloggers SET note='内部备注' WHERE user='alice'")
        for path in ('bloggers', 'subscriptions'):
            response = self.client.get('/api/v1/' + path, params={'sort': 'size', 'limit': 1}).json()
            self.assertEqual(response['total'], 2)
            row = response['items'][0]
            self.assertEqual((row['user'], row['post_count'], row['media_count'], row['media_bytes']), ('alice', 2, 2, 30))
            self.assertEqual(row['failed_tasks'], 1)
            self.assertEqual(self.client.get('/api/v1/' + path, params={'health': 'paused'}).json()['items'][0]['user'], 'bob')
            for q in ('曾用名', '内部备注'):
                query = self.client.get('/api/v1/' + path, params={'health': 'attention', 'q': q}).json()
                self.assertEqual([r['user'] for r in query['items']], ['alice'])
        self.assertEqual(self.client.get('/api/v1/subscriptions').json()['items'][0]['last_task'], a['id'])

    def test_unchanged_metadata_is_not_read_and_media_reconciles(self):
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        meta, image = folder / '1.json', folder / '1_1.jpg'
        meta.write_text(json.dumps({'tweet_id': 1, 'content': 'archived'}), encoding='utf-8')
        image.write_bytes(b'first')
        snapshot = {}
        self.assertEqual(index_folder(self.store, 'alice', snapshot=snapshot), (1, 1))
        with patch.object(Path, 'read_text', side_effect=AssertionError('unchanged JSON was read')):
            self.assertEqual(index_folder(self.store, 'alice', snapshot=snapshot), (0, 0))
            image.write_bytes(b'')
            index_folder(self.store, 'alice', snapshot=snapshot)
            self.assertEqual(self.store.query('SELECT size FROM media'), [{'size': 0}])
            image.write_bytes(b'repaired')
            index_folder(self.store, 'alice', snapshot=snapshot)
            self.assertEqual(self.store.query('SELECT size FROM media'), [{'size': 8}])
            image.unlink()
            index_folder(self.store, 'alice', snapshot=snapshot)
        self.assertEqual(self.store.query('SELECT size FROM media'), [{'size': 0}])
        self.assertEqual(list_posts(self.store)['total'], 1)

    def test_unchanged_orphan_media_is_retried_after_parent_is_added(self):
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        (folder / '1_1.jpg').write_bytes(b'found before parent')
        snapshot = {}
        self.assertEqual(index_folder(self.store, 'alice', snapshot=snapshot), (0, 0))
        self.assertNotIn('1_1.jpg', snapshot)
        self.post(1)
        self.assertEqual(index_folder(self.store, 'alice', snapshot=snapshot), (0, 1))
        self.assertIn('1_1.jpg', snapshot)
        (folder / '2_1.jpg').write_bytes(b'owned by another post')
        self.post(2)
        self.media(1, 'alice/2_1.jpg', 21)
        self.assertEqual(index_folder(self.store, 'alice', snapshot=snapshot), (0, 0))
        self.assertNotIn('2_1.jpg', snapshot)

    def test_engine_final_scan_catches_a_parent_added_without_a_folder_change(self):
        self.store.set_setting('x_cookies', {'auth_token': 'fixture'})
        self.store.submit('https://x.com/alice/status/1')
        task = self.store.claim()
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        (folder / '1_1.jpg').write_bytes(b'file appears before parent')
        elapsed = 0

        def sleep(delay):
            nonlocal elapsed
            elapsed += delay
            if elapsed == 5.5:
                self.assertEqual(self.store.query('SELECT path FROM media'), [])
                self.post(1)

        clock = SimpleNamespace(monotonic=lambda: elapsed, sleep=sleep)
        process = SimpleNamespace(returncode=0, stdout=io.StringIO('XARCHIVE_POST 1\n'),
                                  poll=lambda: 0 if elapsed >= 6 else None)
        with patch('xarchive.engine.subprocess.Popen', return_value=process), patch('xarchive.engine.time', clock):
            Engine(self.store)(task, lambda: False, lambda _: None)
        self.assertEqual(self.store.query('SELECT post_id,path FROM media'),
                         [{'post_id': '1', 'path': 'alice/1_1.jpg'}])
        self.assertEqual(self.store.query('SELECT new_media FROM tasks'), [{'new_media': 1}])

    def test_tags_and_extra_post_filters(self):
        self.post(1)
        self.post(2, date='2026-01-03')
        self.post(3, 'bob', date='2026-01-02T23:59:59')
        self.post(4, date='')
        self.media(1, 'alice/1_1.jpg', 0)
        self.media(2, 'alice/2_1.jpg', 10)
        self.client.patch('/api/v1/posts/1', json={'tags': '50%,a_b', 'favorite': True, 'note': '保留'})
        self.client.patch('/api/v1/posts/2', json={'tags': 'a_b,其他', 'favorite': True})
        self.client.patch('/api/v1/posts/3', json={'tags': 'a_b'})
        self.assertEqual(self.client.get('/api/v1/tags', params={'favorite': True, 'user': '@ALICE', 'limit': 1}).json(),
                         {'items': [{'tag': 'a_b', 'count': 2}], 'total': 3})
        result = self.client.get('/api/v1/posts', params={'kind': 'text', 'has_note': True,
                                                         'date_from': '2026-01-02', 'date_to': '2026-01-02'})
        self.assertEqual([p['id'] for p in result.json()['items']], ['1'])
        self.assertEqual(self.client.get('/api/v1/posts?date_to=2026-01-02').json()['total'], 2)
        for params in ({'date_from': '2026-02-31'}, {'date_from': '20260101'},
                       {'date_from': '2026-02-01', 'date_to': '2026-01-01'}, {'kind': 'audio'}):
            self.assertIn(self.client.get('/api/v1/posts', params=params).status_code, (400, 422))

    def test_tags_count_case_variants_once_per_post_and_match_the_filter(self):
        for n, tags in enumerate(('News,news,Été', 'news,été', 'Other', 'NEWS'), 1):
            self.post(n, 'bob' if n == 4 else 'alice')
            self.client.patch(f'/api/v1/posts/{n}', json={'tags': tags, 'favorite': n < 3})
        params = {'favorite': True, 'user': 'alice'}
        entries = self.client.get('/api/v1/tags', params=params).json()['items']
        self.assertEqual({row['tag'].lower(): row['count'] for row in entries}, {'news': 2, 'été': 2})
        for row in entries:
            self.assertEqual(self.client.get('/api/v1/posts', params=dict(params, tag=row['tag'])).json()['total'],
                             row['count'])

    def test_delete_post_and_blogger_keep_legacy_and_unrelated_files(self):
        folder = self.store.downloads / 'alice'
        old = self.root / 'legacy'
        folder.mkdir()
        old.mkdir()
        self.store.legacy = old
        for name in ('1.json', '1_1.jpg', '2.json', '2_1.jpg', 'keep.txt'):
            (folder / name).write_bytes(b'retain unless selected')
        (old / '1.jpg').write_bytes(b'legacy-fixture')
        (old / '2.jpg').write_bytes(b'legacy-fixture')
        self.post(1)
        self.post(2)
        self.media(1, 'alice/1_1.jpg', 11)
        self.media(1, '@legacy/1.jpg', 13)
        self.media(1, '../outside.jpg', 14)
        self.media(2, '@legacy/2.jpg', 15)
        (self.store.root / 'outside.jpg').touch()
        self.store.execute("INSERT INTO shares VALUES ('1','fixture-token',0)")
        task, _ = self.store.subscribe('alice', 'weekly')
        details = self.client.delete('/api/v1/posts/1').json()
        self.assertEqual(details, {'ok': True, 'deleted_files': 2, 'legacy_preserved': 1,
                                   'cleanup_complete': True, 'failed_files': 0})
        self.assertFalse((folder / '1.json').exists())
        self.assertEqual(self.store.query('SELECT * FROM shares'), [])
        self.assertTrue((self.store.root / 'outside.jpg').exists())
        self.assertEqual(self.client.delete('/api/v1/bloggers/alice?delete_files=true').json(),
                         {'ok': True, 'deleted_posts': 1, 'deleted_files': 2, 'legacy_preserved': 1,
                          'cleanup_complete': True, 'failed_files': 0})
        self.assertTrue((folder / 'keep.txt').exists())
        self.assertTrue((old / '1.jpg').exists() and (old / '2.jpg').exists())
        self.assertEqual(self.store.query('SELECT status FROM tasks WHERE id=?', (task['id'],)), [{'status': 'cancelled'}])
        self.assertEqual(self.store.query('PRAGMA foreign_key_check'), [])

    def test_delete_blogger_defaults_to_preserving_new_files(self):
        self.post(1)
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        path = folder / '1_1.jpg'
        path.touch()
        self.media(1, 'alice/1_1.jpg', 1)
        result = self.client.delete('/api/v1/bloggers/alice').json()
        self.assertEqual(result, {'ok': True, 'deleted_posts': 1, 'deleted_files': 0, 'legacy_preserved': 0,
                                  'cleanup_complete': True, 'failed_files': 0})
        self.assertTrue(path.exists())

    def test_blogger_file_removal_waits_for_cancelled_downloader_to_stop(self):
        self.post(1)
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        late = folder / '1_1.jpg'
        started, finished = threading.Event(), threading.Event()
        task, _ = self.store.subscribe('alice', 'weekly')

        def runner(_, interrupted, progress):
            started.set()
            deadline = time.monotonic() + 3
            while not interrupted() and time.monotonic() < deadline:
                time.sleep(0.01)
            time.sleep(0.15)
            late.write_bytes(b'finishing downloader')
            finished.set()
            raise Interrupted()

        worker = self.app.state.worker
        worker.runner = runner
        thread = threading.Thread(target=worker.run_one)
        thread.start()
        self.addCleanup(thread.join, 4)
        self.assertTrue(started.wait(2))
        result = self.client.delete('/api/v1/bloggers/alice?delete_files=true').json()
        self.assertTrue(finished.is_set())
        self.assertFalse(late.exists())
        self.assertFalse(folder.exists())
        self.assertEqual(result['deleted_files'], 1)
        self.assertEqual(self.store.query('SELECT status FROM tasks WHERE id=?', (task['id'],)), [{'status': 'cancelled'}])

    def test_delete_blogger_preserves_other_authors_in_a_shared_folder(self):
        folder, renamed = (self.store.downloads / handle for handle in ('alice', 'oldalice'))
        folder.mkdir()
        renamed.mkdir()
        self.post(1)
        self.post(2, 'bob')
        for location, name, content in (
            (folder, '1_1.jpg', b'retained post owns this path'),
            (folder, '2_1.jpg', b'bob media'),
            (folder, '2.json', b'{"tweet_id":2,"author":{"name":"bob"}}'),
            (folder, '3_1.jpg', b'unverified file'),
            (renamed, 'unexpected_prefix_1.json', b'{"tweet_id":1,"author":{"name":"alice"}}'),
            (renamed, '1_2.jpg', b'alice media'),
        ):
            (location / name).write_bytes(content)
        self.media(1, 'oldalice/1_2.jpg', 11)
        self.media(2, 'alice/1_1.jpg', 28)
        self.media(2, 'alice/2_1.jpg', 9)
        response = self.client.delete('/api/v1/bloggers/alice?delete_files=true')
        self.assertEqual(response.json()['deleted_files'], 2)
        self.assertFalse((renamed / 'unexpected_prefix_1.json').exists())
        self.assertFalse((renamed / '1_2.jpg').exists())
        self.assertEqual({p.name for p in folder.iterdir()}, {'1_1.jpg', '2_1.jpg', '2.json', '3_1.jpg'})
        self.assertEqual(self.store.query('SELECT id FROM posts'), [{'id': '2'}])

    def test_delete_preserves_a_file_referenced_by_another_post_via_an_alias(self):
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        image = folder / '1_1.jpg'
        image.write_bytes(b'shared media')
        alias = self.store.downloads / 'bob'
        if os.name == 'nt':
            subprocess.run(['cmd.exe', '/d', '/c', 'mklink', '/J', str(alias), str(folder)],
                           check=True, capture_output=True)
        else:
            alias.symlink_to(folder, target_is_directory=True)
        self.post(1)
        self.post(2, 'bob')
        self.media(1, 'alice/1_1.jpg', 12)
        self.media(2, 'bob/1_1.jpg', 12)
        self.assertEqual(self.client.delete('/api/v1/posts/1').json()['deleted_files'], 0)
        self.assertEqual((alias / image.name).read_bytes(), b'shared media')
        self.assertEqual(self.store.query('SELECT post_id FROM media'), [{'post_id': '2'}])

    def test_single_delete_waits_for_history_and_conflict_remains_retryable(self):
        self.post(1)
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        meta = folder / '1.json'
        meta.write_text('{"tweet_id":1,"author":{"name":"alice"}}', encoding='utf-8')
        task, _ = self.store.subscribe('alice', 'weekly')
        started, cancelled, release, finished = (threading.Event() for _ in range(4))

        def runner(job, interrupted, _):
            self.assertEqual(job['task_kind'], 'history')
            started.set()
            while not interrupted() and not release.wait(.01):
                pass
            cancelled.set()
            release.wait(4)
            index_folder(self.store, 'alice')
            finished.set()
            raise Interrupted()

        worker = self.app.state.worker
        worker.runner = runner
        thread = threading.Thread(target=worker.run_one)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(release.set)
        self.assertTrue(started.wait(2))
        with patch('xarchive.worker.ARCHIVE_STOP_TIMEOUT', .1, create=True):
            for _ in range(2):
                response = self.client.delete('/api/v1/posts/1')
                self.assertEqual(response.status_code, 409)
                self.assertIn('收尾', response.json()['error'])
                self.assertEqual(self.store.query('SELECT id FROM posts'), [{'id': '1'}])
                self.assertTrue(meta.exists())
        self.assertTrue(cancelled.is_set())
        release.set()
        self.assertTrue(finished.wait(2))
        result = self.client.delete('/api/v1/posts/1').json()
        self.assertTrue(result['cleanup_complete'])
        self.assertFalse(meta.exists())
        self.assertEqual(self.store.query('SELECT id FROM posts'), [])
        self.assertEqual(self.store.query('SELECT status FROM tasks WHERE id=?', (task['id'],)), [{'status': 'cancelled'}])

    def test_cleanup_failures_report_after_durable_db_delete(self):
        self.post(1)
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        image = folder / '1_1.jpg'
        image.write_bytes(b'blocked')
        self.media(1, 'alice/1_1.jpg', 7)
        with patch('os.unlink', side_effect=PermissionError('fixture locked')):
            response = self.client.delete('/api/v1/posts/1')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'ok': True, 'legacy_preserved': 0, 'deleted_files': 0,
                                          'cleanup_complete': False, 'failed_files': 1})
        self.assertTrue(image.exists())
        self.assertEqual(self.store.query('SELECT id FROM posts'), [])

    def test_delete_rollback_never_touches_files_and_legacy_inside_downloads_is_protected(self):
        self.post(1)
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        image = folder / '1_1.jpg'
        image.touch()
        self.media(1, 'alice/1_1.jpg', 1)
        self.store.execute("""CREATE TRIGGER reject_delete BEFORE DELETE ON posts
                              BEGIN SELECT RAISE(ABORT,'fixture rollback'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.client.delete('/api/v1/posts/1')
        self.assertTrue(image.exists())
        self.assertEqual(self.store.query('SELECT size FROM media'), [{'size': 1}])
        self.store.execute('DROP TRIGGER reject_delete')
        self.store.legacy = folder.resolve()
        self.assertEqual(self.client.delete('/api/v1/bloggers/alice?delete_files=true').json()['deleted_files'], 0)
        self.assertTrue(image.exists())

    def test_delete_does_not_follow_a_download_directory_link(self):
        old = self.root / 'legacy'
        old.mkdir()
        image = old / '1_1.jpg'
        image.write_bytes(b'old media')
        link = self.store.downloads / 'alice'
        if os.name == 'nt':
            subprocess.run(['cmd.exe', '/d', '/c', 'mklink', '/J', str(link), str(old)],
                           check=True, capture_output=True)
        else:
            link.symlink_to(old, target_is_directory=True)
        self.post(1)
        self.media(1, 'alice/1_1.jpg', 1)
        self.assertEqual(self.client.delete('/api/v1/posts/1').json()['deleted_files'], 0)
        self.assertEqual(image.read_bytes(), b'old media')

    def test_storage_totals_exclude_empty_rows_and_show_legacy(self):
        self.post(1, name='Alice')
        self.post(2, 'bob')
        self.media(1, '@legacy/Alice/1_1.jpg', 20)
        self.media(1, 'alice/1_2.jpg', 5)
        self.media(2, 'bob/2_1.jpg', 0)
        summary = self.client.get('/api/v1/storage/summary').json()
        self.assertEqual({k: v for k, v in summary.items() if k != 'top_bloggers'},
                         dict(total_bytes=25, downloads_bytes=5, legacy_bytes=20, total_media=2, legacy_media=1))
        self.assertEqual(summary['top_bloggers'][0],
                         dict(user='alice', display_name='alice', post_count=1, media_count=2,
                              media_bytes=25, legacy_bytes=20))

    def test_bulk_subscription_actions_validate_and_count_only_changes(self):
        self.store.subscribe('alice', 'weekly')
        self.store.subscribe('bob', 'monthly')
        endpoint = '/api/v1/subscriptions/bulk'
        for action, users, fields, expected in (
            ('pause', ['Alice', 'missing', '@alice'], {}, (1, 2)),
            ('pause', ['alice'], {}, (0, 1)),
            ('resume', ['alice'], {}, (1, 0)),
            ('schedule', ['alice', 'bob'], {'schedule': 'daily'}, (2, 0)),
            ('update_now', ['alice'], {}, (1, 0)),
            ('update_now', ['alice'], {}, (0, 1)),
            ('delete', ['bob'], {}, (1, 0)),
        ):
            with self.subTest(action=action):
                response = self.client.post(endpoint, json=dict(action=action, users=users, **fields))
                self.assertEqual(response.json(), dict(affected=expected[0], skipped=expected[1]))
        for invalid in (dict(action='schedule', users=['alice']), dict(action='pause', users=['alice', '..']),
                        dict(action='pause', users=['alice'], extra=True)):
            self.assertEqual(self.client.post(endpoint, json=invalid).status_code, 422)
        self.assertEqual(self.store.query('SELECT user,enabled,schedule FROM subscriptions'),
                         [dict(user='alice', enabled=1, schedule='daily')])

    def test_bulk_rolls_back_every_user_when_a_write_fails(self):
        for user in ('alice', 'bob'):
            self.store.subscribe(user)
        self.store.execute("""CREATE TRIGGER reject_bob BEFORE UPDATE OF enabled ON subscriptions WHEN OLD.user='bob'
                              BEGIN SELECT RAISE(ABORT,'fixture conflict'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.client.post('/api/v1/subscriptions/bulk', json={'action': 'pause', 'users': ['alice', 'bob']})
        self.assertEqual(self.store.query('SELECT enabled FROM subscriptions'), [{'enabled': 1}, {'enabled': 1}])

    def test_new_endpoints_keep_admin_and_scriptcat_boundaries(self):
        self.post(1)
        self.post(2)
        self.client.patch('/api/v1/posts/1', json={'note': '仅网站可见'})
        self.client.put('/api/v1/connection/password', json={'password': 'phase-one-script'})
        self.client.cookies.clear()
        headers = {'Authorization': 'Bearer phase-one-script'}
        for method, path in (
            ('GET', '/api/v1/tags'), ('GET', '/api/v1/storage/summary'), ('DELETE', '/api/v1/posts/1'),
            ('DELETE', '/api/v1/bloggers/alice'), ('POST', '/api/v1/settings/test-connection'),
            ('POST', '/api/v1/subscriptions/bulk'),
        ):
            self.assertEqual(self.client.request(method, path, headers=headers, json={} if method == 'POST' else None).status_code, 403)
        path = '/api/v1/scriptcat/posts/status'
        self.assertEqual(self.client.get(path, params={'ids': '2,999,1,2'}).status_code, 401)
        self.assertEqual(self.client.get(path, params={'ids': '2,999,1,2'}, headers=headers).json(), {'saved': ['2', '1']})
        for ids in ('', '1,', '１２', '0'*26, ','.join(['1']*101)):
            self.assertIn(self.client.get(path, params={'ids': ids}, headers=headers).status_code, (400, 422))

    def test_connection_probe_uses_drafts_or_saved_values_without_echoing_secrets(self):
        self.store.set_setting('x_cookies', {'auth_token': 'saved_auth_fixture'})
        self.store.set_setting('x_proxy', 'http://saved:pass@proxy.test:8080')
        endpoint = '/api/v1/settings/test-connection'
        with patch('xarchive.engine.probe_x_connection', return_value=(200, 'valid_user')) as probe:
            response = self.client.post(endpoint, json={'cookies': 'auth_token=draft_auth; ct0=draft_csrf',
                                                         'use_saved_proxy': False})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(probe.call_args.args, ({'auth_token': 'draft_auth', 'ct0': 'draft_csrf'}, None))
            self.assertTrue(response.json()['authenticated'])
            self.assertEqual(response.json()['screen_name'], 'valid_user')
            self.assertNotIn('draft_auth', response.text)
            self.client.post(endpoint, json={})
            self.assertEqual(probe.call_args.args, ({'auth_token': 'saved_auth_fixture'}, 'http://saved:pass@proxy.test:8080'))
            self.assertEqual(self.client.post(endpoint, json={'x_proxy': 'http://proxy.test:bad/private'}).status_code, 400)
        with patch('xarchive.engine.probe_x_connection', side_effect=OSError('saved_auth_fixture http://saved:pass@proxy.test:8080')):
            response = self.client.post(endpoint, json={})
        self.assertFalse(response.json()['ok'])
        self.assertNotIn('saved_auth_fixture', response.text)
        self.assertNotIn('saved:pass', response.text)
        self.assertEqual(self.store.setting('x_cookies'), {'auth_token': 'saved_auth_fixture'})

    def test_probe_requests_only_x_with_network_bounds_and_no_redirects(self):
        with patch('requests.Session') as sessions:
            session = sessions.return_value.__enter__.return_value
            reply = session.get.return_value.__enter__.return_value
            reply.status_code = 200
            reply.iter_content.return_value = [b'{"screen_name":"valid_user"}']
            self.assertEqual(_request_x_connection({'auth_token': 'fixture', 'ct0': 'csrf'}, 'http://proxy.test'),
                             (200, 'valid_user'))
        args, kwargs = session.get.call_args
        self.assertEqual(args, ('https://x.com/i/api/1.1/account/settings.json',))
        self.assertFalse(session.trust_env)
        self.assertFalse(kwargs['allow_redirects'])
        self.assertEqual(kwargs['headers']['x-csrf-token'], 'csrf')
        self.assertEqual(kwargs['proxies'], {'https': 'http://proxy.test'})
        self.assertLessEqual(sum(kwargs['timeout']), 10)

    def test_connection_probe_has_two_independent_slots(self):
        self.store.set_setting('x_cookies', {'auth_token': 'fixture'})
        endpoint = '/api/v1/settings/test-connection'
        ready, release = threading.Event(), threading.Event()
        enter = threading.Barrier(2, action=ready.set)

        def test_probe(*_):
            enter.wait(4)
            release.wait(4)
            return 200, 'valid_user'

        with patch('xarchive.engine.probe_x_connection', side_effect=test_probe), ThreadPoolExecutor(2) as pool:
            futures = [pool.submit(self.client.post, endpoint, json={}) for _ in range(2)]
            try:
                self.assertTrue(ready.wait(3))
                self.assertEqual(self.client.get('/health').status_code, 200)
                response = self.client.post(endpoint, json={})
                self.assertEqual(response.status_code, 429)
                self.assertIn('正在进行', response.json()['error'])
            finally:
                release.set()
            self.assertTrue(all(future.result(3).json()['authenticated'] for future in futures))
        with patch('xarchive.engine.probe_x_connection', return_value=(200, 'valid_user')):
            self.assertTrue(self.client.post(endpoint, json={}).json()['authenticated'])

    def test_slow_proxy_response_is_disconnected_at_the_total_deadline(self):
        started, disconnected, stop = (threading.Event() for _ in range(3))

        class DripProxy(socketserver.StreamRequestHandler):
            def handle(self):
                if not self.rfile.readline().startswith(b'CONNECT x.com:443 '):
                    return
                while self.rfile.readline() not in (b'\r\n', b''):
                    pass
                started.set()
                # Never finish even the status line, so per-read timeouts cannot stop this.
                try:
                    until = time.monotonic() + 3.5
                    self.request.sendall(b'HTTP/1.1 200')
                    while time.monotonic() < until and not stop.wait(.03):
                        self.request.sendall(b' ')
                except OSError:
                    disconnected.set()

        class Proxy(socketserver.ThreadingTCPServer):
            daemon_threads = True

        with Proxy(('127.0.0.1', 0), DripProxy) as server:
            server_thread = threading.Thread(target=server.serve_forever, daemon=True)
            server_thread.start()
            try:
                begin = time.monotonic()
                with patch('xarchive.engine.PROBE_TIMEOUT', 2, create=True):
                    response = self.client.post('/api/v1/settings/test-connection', json={
                        'cookies': 'auth_token=deadline_fixture',
                        'x_proxy': f'http://proxy_user:proxy_password@127.0.0.1:{server.server_address[1]}'})
                self.assertTrue(started.is_set())
                self.assertTrue(disconnected.wait(.75))
                self.assertLess(time.monotonic() - begin, 3.25)
                self.assertFalse(response.json()['ok'])
                self.assertIn('超时', response.json()['message'])
                self.assertNotIn('deadline_fixture', response.text)
                self.assertNotIn('proxy_password', response.text)
            finally:
                stop.set()
                server.shutdown()
                server_thread.join(2)


if __name__ == '__main__':
    unittest.main()
