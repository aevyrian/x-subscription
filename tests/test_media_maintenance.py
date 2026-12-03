import errno
import hashlib
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient

from xarchive.store import Store
from tests.test_repair_and_accounts_fixes import mp4_fixture


class MediaFilterTests(unittest.TestCase):
    def setUp(self):
        from xarchive import media_maintenance
        self.build = media_maintenance.build_media_filter
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE posts(id INTEGER PRIMARY KEY);
            CREATE TABLE media(post_id, kind, size, orientation, duration);
            INSERT INTO posts VALUES (1), (2), (3), (4), (5), (6), (7);
            INSERT INTO media VALUES
                (1,'image',40,'landscape',NULL), (1,'video',60,'portrait',22),
                (2,'video',60,'landscape',22),
                (3,'video',60,NULL,22),
                (4,'video',60,'landscape',NULL),
                (5,'video',0,'landscape',22),
                (6,'image',60,'landscape',22);
        """)

    def filtered(self, **kwargs):
        clause, args = self.build(**kwargs)
        return [row[0] for row in self.db.execute(
            'SELECT id FROM posts' + (' WHERE ' + clause if clause else '') + ' ORDER BY id', args)]

    def test_matches_all_conditions_on_the_same_nonempty_video(self):
        self.assertEqual(self.filtered(orientation='landscape', min_duration=22,
                                       max_duration=22.0, min_size=60), [2])
        self.assertEqual(self.filtered(kind='image', orientation='landscape', min_size=50), [6])
        self.assertEqual(self.filtered(min_duration=0), [1, 2, 3])
        self.assertEqual(self.filtered(kind='video', min_duration=22, min_size=10**40), [])

    def test_existing_media_kind_semantics(self):
        self.assertEqual(self.build(), (None, []))
        self.assertEqual(self.filtered(kind='text'), [5, 7])
        self.assertEqual(self.filtered(kind='image'), [1, 6])
        self.assertEqual(self.filtered(kind='video'), [1, 2, 3, 4])

    def test_rejects_invalid_values_and_kind_combinations(self):
        for kwargs in (
            {'kind': 'bad'}, {'orientation': None}, {'orientation': "x' OR 1=1"},
            {'min_duration': float('nan')}, {'max_duration': float('inf')},
            {'max_duration': -1}, {'min_duration': True}, {'min_duration': '8'},
            {'min_duration': 10**400}, {'min_duration': 2, 'max_duration': 1},
            {'min_size': -1}, {'min_size': 0.0}, {'min_size': False},
        ):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                self.build(**kwargs)
        for kwargs in ({'orientation': 'square'}, {'min_duration': 0}, {'max_duration': 0}, {'min_size': 0}):
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(ValueError, '纯文字筛选不能与媒体条件同时使用'):
                self.build(kind='text', **kwargs)
        with self.assertRaisesRegex(ValueError, '时长筛选仅适用于视频'):
            self.build(kind='image', max_duration=0)


class MaintenanceTests(unittest.TestCase):
    def setUp(self):
        from xarchive import media_maintenance
        self.maintenance = media_maintenance
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.store = Store(self.root / 'archive')
        self.store.legacy = None
        self.service = media_maintenance.MaintenanceService(self.store)
        self.enterContext(patch.object(media_maintenance.shutil, 'which', return_value=None))

    def add(self, post, path, contents=None, *, user='alice', indexed_size=100):
        post = str(post)
        with self.store.connect() as db:
            db.execute('INSERT OR IGNORE INTO posts(id,user,url,added) VALUES (?,?,?,0)',
                       (post, user, f'https://x.com/{user}/status/{post}'))
            media_id = db.execute("INSERT INTO media(post_id,path,kind,size) VALUES (?,?,'video',?)",
                                  (post, path, indexed_size)).lastrowid
        if contents is not None:
            full = self.full_path(path)
            full.parent.mkdir(parents=True, exist_ok=True)
            full.write_bytes(mp4_fixture(contents) if contents else contents)
        return media_id

    def full_path(self, path):
        return self.store.legacy / path.removeprefix('@legacy/') if path.startswith('@legacy/') else self.store.downloads / path

    def wait_for_report(self, service=None, *, status='completed'):
        service = service or self.service
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            report = service.get_report()
            if report and report['status'] != 'running':
                self.assertEqual(report['status'], status, report)
                return report
            time.sleep(.01)
        self.fail('巡检线程未按时结束')

    def scan(self, mode='quick'):
        started = self.service.start_scan(mode)
        result = self.wait_for_report()
        self.assertEqual(started['job_id'], result['job_id'])
        return result

    def test_quick_classifies_without_changing_media_or_leaking_unsafe_paths(self):
        missing = self.add(1, 'alice/1_1.mp4')
        empty = self.add(2, 'alice/2_1.mp4', b'')
        self.add(3, 'alice/3_1.mp4', b'ok')
        unsafe = self.add(4, str(self.root / 'never-read.mp4'))
        before = self.store.query('SELECT * FROM media ORDER BY id')
        report = self.scan()
        self.assertEqual(report['summary']['downloads'],
                         {'total': 4, 'ok': 1, 'missing': 1, 'zero': 1, 'inaccessible': 1})
        self.assertEqual({row['media_id']: row['status'] for row in report['anomalies']},
                         {missing: 'missing', empty: 'zero', unsafe: 'inaccessible'})
        self.assertNotIn(str(self.root), json.dumps(report, ensure_ascii=False))
        self.assertEqual(self.store.query('SELECT * FROM media ORDER BY id'), before)
        self.assertEqual(self.maintenance.MaintenanceService(self.store).get_report(), report)

    def test_unconfigured_missing_or_empty_legacy_volume_is_one_warning(self):
        legacy = self.add(1, '@legacy/alice/1_1.mp4')
        self.add(2, '@legacy/bob/2_1.mp4')
        for root in (None, self.root / 'missing-volume', self.root / 'empty-volume'):
            with self.subTest(root=root):
                self.store.legacy = root
                if root and root.name == 'empty-volume':
                    root.mkdir()
                report = self.scan()
                self.assertTrue(report['legacy_warning'])
                self.assertEqual(report['summary']['legacy'], {'total': 2, 'unavailable': 2})
                self.assertEqual(report['anomalies'], [])
                self.assertEqual(self.store.query('SELECT size FROM media WHERE id=?', (legacy,))[0]['size'], 100)

    def test_mounted_legacy_volume_can_have_an_individual_missing_file(self):
        self.store.legacy = self.root / 'legacy'
        self.add(1, '@legacy/alice/1_1.mp4', b'alive')
        absent = self.add(2, '@legacy/alice/2_1.mp4')
        report = self.scan()
        self.assertFalse(report['legacy_warning'])
        self.assertEqual(report['summary']['legacy'], {'total': 2, 'ok': 1, 'missing': 1})
        self.assertEqual([item['media_id'] for item in report['anomalies']], [absent])

    def test_concurrent_starts_merge_and_file_io_does_not_hold_sqlite_write_lock(self):
        self.add(1, 'alice/1_1.mp4', b'ok')
        entered, release = threading.Event(), threading.Event()
        safe_file = self.maintenance.safe_file

        def blocking_safe_file(*args, **kwargs):
            entered.set()
            if not release.wait(5):
                raise RuntimeError('timed out')
            return safe_file(*args, **kwargs)

        other = self.maintenance.MaintenanceService(self.store)
        with patch.object(self.maintenance, 'safe_file', blocking_safe_file):
            try:
                first = self.service.start_scan()
                self.assertTrue(entered.wait(3))
                self.assertEqual(other.start_scan('deep'), first)
                self.store.set_setting('while_scan', True)
                self.assertEqual(other.get_report()['status'], 'running')
            finally:
                release.set()
            self.wait_for_report()

    def test_deep_exact_dedupe_preserves_paths_and_leaves_legacy_unchanged(self):
        self.store.legacy = self.root / 'legacy'
        a = self.add(1, 'alice/1_1.mp4', b'abc')
        b = self.add(2, 'bob/2_1.mp4', b'abc', user='bob')
        alias = self.add(3, 'alice/3_1.mp4')
        c = self.add(4, 'carol/4_1.mp4', b'xyz', user='carol')
        legacy = self.add(5, '@legacy/alice/5_1.mp4', b'abc')
        first, second = self.full_path('alice/1_1.mp4'), self.full_path('bob/2_1.mp4')
        os.link(first, self.full_path('alice/3_1.mp4'))
        old = self.full_path('@legacy/alice/5_1.mp4')
        old_inode = old.stat().st_ino
        report = self.scan('deep')
        group, = report['duplicate_groups']
        sample = mp4_fixture(b'abc')
        self.assertEqual(group['sha256'], hashlib.sha256(sample).hexdigest())
        self.assertEqual(group['size'], len(sample))
        self.assertEqual(group['logical_duplicate_bytes'], 3 * len(sample))
        self.assertEqual(group['reclaimable_bytes'], len(sample))
        self.assertEqual(group['keeper_media_id'], a)
        self.assertEqual({item['media_id']: item['role'] for item in group['members']},
                         {a: 'keeper', b: 'candidate', alias: 'skipped', legacy: 'skipped'})
        self.assertNotIn(c, {item['media_id'] for item in group['members']})
        dry_run = self.service.dedupe(report['job_id'], [group['sha256']])
        self.assertEqual(dry_run['reclaimable_bytes'], len(sample))
        self.assertEqual(dry_run['media_ids'], [b])
        self.assertFalse(second.samefile(first))
        done = self.service.dedupe(report['job_id'], execute=True)
        self.assertEqual(done['released_bytes'], len(sample))
        self.assertEqual(done['media_ids'], [b])
        self.assertTrue(second.samefile(first))
        self.assertEqual(first.read_bytes(), second.read_bytes())
        self.assertEqual(old.stat().st_ino, old_inode)
        self.assertEqual(old.read_bytes(), sample)
        self.assertEqual(self.store.query('SELECT id FROM media ORDER BY id'),
                         [{'id': i} for i in (a, b, alias, c, legacy)])
        self.assertEqual(self.service.dedupe(report['job_id'], execute=True)['released_bytes'], 0)

    def test_dedupe_counts_a_second_shared_inode_once(self):
        self.add(1, 'alice/1_1.mp4', b'abc')
        self.add(2, 'alice/2_1.mp4', b'abc')
        self.add(3, 'alice/3_1.mp4')
        os.link(self.full_path('alice/2_1.mp4'), self.full_path('alice/3_1.mp4'))
        report = self.scan('deep')
        size = len(mp4_fixture(b'abc'))
        self.assertEqual(report['duplicate_groups'][0]['reclaimable_bytes'], size)
        result = self.service.dedupe(report['job_id'], execute=True)
        self.assertEqual((len(result['media_ids']), result['released_bytes']), (2, size))
        self.assertTrue(self.full_path('alice/1_1.mp4').samefile(self.full_path('alice/3_1.mp4')))

    def test_changed_bytes_and_filesystems_without_links_do_not_remove_files(self):
        self.add(1, 'alice/1_1.mp4', b'abc')
        self.add(2, 'bob/2_1.mp4', b'abc', user='bob')
        b = self.full_path('bob/2_1.mp4')
        report_id = self.scan('deep')['job_id']
        b.write_bytes(mp4_fixture(b'xyz'))
        result = self.service.dedupe(report_id, execute=True)
        self.assertEqual(result['media_ids'], [])
        self.assertIn('file_changed', {item['reason'] for item in result['skipped']})
        self.assertEqual(b.read_bytes(), mp4_fixture(b'xyz'))
        b.write_bytes(mp4_fixture(b'abc'))
        with patch.object(os, 'link', side_effect=OSError(errno.EOPNOTSUPP, 'private absolute error')):
            result = self.service.dedupe(report_id, execute=True)
        self.assertIn('hardlink_unsupported', {item['reason'] for item in result['skipped']})
        self.assertNotIn('private absolute error', json.dumps(result))
        self.assertEqual(b.read_bytes(), mp4_fixture(b'abc'))
        self.assertEqual(list(b.parent.iterdir()), [b])

    def test_active_folder_is_protected_even_for_a_different_post(self):
        self.add(1, 'alice/1_1.mp4', b'abc')
        self.add(2, 'bob/2_1.mp4', b'abc', user='bob')
        report_id = self.scan('deep')['job_id']
        done = threading.Event()
        guard_calls = []

        @contextmanager
        def guard():
            guard_calls.append('enter')
            yield [({'user': 'bob', 'post_id': '999'}, done)]
            guard_calls.append('exit')

        guarded = self.maintenance.MaintenanceService(self.store, scope_guard=guard)
        result = guarded.dedupe(report_id, execute=True)
        self.assertEqual(result['media_ids'], [])
        self.assertIn('active_download', {item['reason'] for item in result['skipped']})
        self.assertEqual(guard_calls, ['enter', 'exit'])
        self.assertFalse(self.full_path('alice/1_1.mp4').samefile(self.full_path('bob/2_1.mp4')))

    def test_sqlite_running_task_protects_files_without_an_injected_guard(self):
        self.add(1, 'alice/1_1.mp4', b'abc')
        self.add(2, 'bob/2_1.mp4', b'abc', user='bob')
        report_id = self.scan('deep')['job_id']
        active, _ = self.store.submit('https://x.com/bob/status/999')
        self.store.execute("UPDATE tasks SET status='running' WHERE id=?", (active['id'],))
        for execute in (False, True):
            outcome = self.service.dedupe(report_id, execute=execute)
            self.assertEqual(outcome['media_ids'], [])
            self.assertIn('active_download', {item['reason'] for item in outcome['skipped']})

    def test_replace_failure_keeps_both_paths_and_cleans_temporary_link(self):
        self.add(1, 'alice/1_1.mp4', b'abc')
        self.add(2, 'bob/2_1.mp4', b'abc', user='bob')
        report_id = self.scan('deep')['job_id']
        first, second = self.full_path('alice/1_1.mp4'), self.full_path('bob/2_1.mp4')
        with patch.object(self.maintenance, '_swap_link', side_effect=PermissionError(errno.EACCES, 'private error')):
            result = self.service.dedupe(report_id, execute=True)
        self.assertIn('replace_failed', {item['reason'] for item in result['skipped']})
        self.assertFalse(first.samefile(second))
        self.assertEqual(first.read_bytes(), second.read_bytes())
        self.assertEqual(list(second.parent.iterdir()), [second])

    def test_new_path_sharing_legacy_inode_is_never_a_hardlink_source_or_target(self):
        self.store.legacy = self.root / 'legacy'
        self.add(1, 'alice/1_1.mp4')
        self.add(2, 'alice/2_1.mp4', b'data')
        self.add(3, '@legacy/alice/3_1.mp4', b'data')
        old = self.full_path('@legacy/alice/3_1.mp4')
        first, second = self.full_path('alice/1_1.mp4'), self.full_path('alice/2_1.mp4')
        os.link(old, first)
        report = self.scan('deep')
        self.assertEqual(report['duplicate_groups'][0]['reclaimable_bytes'], 0)
        self.assertEqual(self.service.dedupe(report['job_id'], execute=True)['media_ids'], [])
        self.assertTrue(first.samefile(old))
        self.assertFalse(second.samefile(old))
        self.assertEqual(old.stat().st_nlink, 2)

    def test_report_bounds_findings_and_does_not_publish_unsafe_post_identifiers(self):
        self.add(1, 'alice/1_1.mp4')
        self.add(2, 'alice/2_1.mp4')
        private = '/outside/private-identifier'
        with self.store.connect() as db:
            db.execute("INSERT INTO posts(id,user,url,added) VALUES (?,'alice','',0)", (private,))
            db.execute("UPDATE media SET post_id=? WHERE post_id='1'", (private,))
        with patch.object(self.maintenance, 'MAX_FINDINGS', 1):
            report = self.scan()
        self.assertEqual(report['anomaly_total'], 2)
        self.assertEqual(len(report['anomalies']), 1)
        self.assertTrue(report['anomalies_truncated'])
        self.assertNotIn(private, json.dumps(report))

    def test_repair_rechecks_health_deduplicates_posts_and_preserves_old_files(self):
        self.store.legacy = self.root / 'legacy'
        missing = self.add(1, 'alice/1_1.mp4')
        empty = self.add(1, 'alice/1_2.mp4', b'')
        legacy = self.add(2, '@legacy/alice/2_1.mp4', b'good')
        protected = self.add(2, 'alice/2_1.mp4')
        fixed = self.add(3, 'alice/3_1.mp4')
        damaged = self.add(4, 'alice/4_1.mp4', b'bad')
        with self.store.connect() as db:
            if all(row[1] != 'health' for row in db.execute('PRAGMA table_info(media)')):
                db.execute("ALTER TABLE media ADD COLUMN health TEXT DEFAULT 'unknown'")
            db.execute("UPDATE media SET health='corrupt' WHERE id=?", (damaged,))
        report = self.scan()
        self.full_path('alice/3_1.mp4').write_bytes(mp4_fixture(b'recovered'))
        result = self.service.repair(report['job_id'], [missing, empty, legacy, protected, fixed, damaged])
        self.assertEqual({t['post_id'] for t in result['queued_tasks']}, {'1', '4'})
        self.assertEqual(result['existing_tasks'], [])
        self.assertEqual({item['media_id']: item['reason'] for item in result['skipped']},
                         {legacy: 'legacy_readonly', protected: 'healthy_legacy_copy', fixed: 'already_healthy'})
        self.assertEqual(self.store.query('SELECT post_id,source FROM tasks ORDER BY post_id'),
                         [{'post_id': '1', 'source': 'maintenance_repair'}, {'post_id': '4', 'source': 'maintenance_repair'}])
        second = self.service.repair(report['job_id'], [missing, empty])
        self.assertEqual(second['queued_tasks'], [])
        self.assertEqual(second['existing_tasks'][0]['post_id'], '1')
        self.assertEqual(self.full_path('@legacy/alice/2_1.mp4').read_bytes(), mp4_fixture(b'good'))

    def test_repair_ignores_corruption_marker_for_a_replaced_file(self):
        from xarchive.media_assets import file_signature, init_schema

        media_id = self.add(1, 'alice/1_1.mp4', b'bad')
        path = self.full_path('alice/1_1.mp4')
        with self.store.connect() as db:
            init_schema(db)
            db.execute("UPDATE media SET health='corrupt',file_sig=? WHERE id=?",
                       (file_signature(path), media_id))
        report = self.scan()
        self.assertEqual(report['anomalies'][0]['status'], 'corrupt')
        replacement = path.with_suffix('.part')
        replacement.write_bytes(mp4_fixture(b'new'))
        replacement.replace(path)
        result = self.service.repair(report['job_id'], [media_id])
        self.assertEqual(result['queued_tasks'], [])
        self.assertEqual(result['skipped'], [{'media_id': media_id, 'reason': 'already_healthy'}])

    def test_routes_require_admin_and_reject_coercion_extra_fields_and_invalid_ids(self):
        app = FastAPI()

        def admin(authorization: str | None = Header(default=None)):
            if not authorization:
                raise HTTPException(401)
            if authorization != 'admin':
                raise HTTPException(403)

        self.maintenance.register_maintenance_routes(app, self.service, admin)
        with TestClient(app) as client:
            prefix = '/api/v1/maintenance'
            for access, expected in (({}, 401), ({'Authorization': 'client'}, 403)):
                for method, route, data in (
                    ('POST', 'scan', {'mode': 'deep'}), ('GET', 'report', None),
                    ('POST', 'dedupe', {'report_id': 'a' * 32}), ('POST', 'repair', {'report_id': 'a' * 32}),
                ):
                    with self.subTest(route=route, access=access):
                        self.assertEqual(client.request(method, f'{prefix}/{route}', headers=access, json=data).status_code,
                                         expected)
            admin_headers = {'Authorization': 'admin'}
            for route, invalid in (
                ('scan', {'mode': 'bogus'}), ('scan', {'extra': True}),
                ('dedupe', {'report_id': 'a' * 32, 'execute': 'true'}),
                ('dedupe', {'report_id': 'a' * 32, 'group_hashes': ['not-a-sha256']}),
                ('repair', {'report_id': 'bad'}),
                ('repair', {'report_id': 'a' * 32, 'media_ids': ['1']}),
                ('repair', {'report_id': 'a' * 32, 'media_ids': [True]}),
            ):
                with self.subTest(route=route, invalid=invalid):
                    self.assertEqual(client.post(f'{prefix}/{route}', headers=admin_headers, json=invalid).status_code, 422)
            self.assertIsNone(self.service.get_report())
            started = client.post(f'{prefix}/scan', headers=admin_headers, json={})
            self.assertEqual(started.status_code, 200)
            report = self.wait_for_report()
            self.assertEqual(client.get(f'{prefix}/report', headers=admin_headers).json(), report)
            self.assertEqual(client.post(f'{prefix}/repair', headers=admin_headers,
                                         json={'report_id': report['job_id']}).json(),
                             {'queued_tasks': [], 'existing_tasks': [], 'skipped': []})
