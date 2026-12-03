import builtins
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

from xarchive.app import create_app, digest, password_hash
from xarchive import library_health as health
from xarchive.store import Store


API = '/api/v1/maintenance/library-health'


def fixture_media(store, number, relative, payload=None):
    identifier = str(number)
    with store.connect() as db:
        db.execute('INSERT OR IGNORE INTO posts(id,user,url,added) VALUES(?,?,?,0)',
                   (identifier, 'alice', f'https://x.com/alice/status/{identifier}'))
        db.execute('INSERT INTO media(id,post_id,path,kind,size) VALUES(?,?,?,?,?)',
                   (number, identifier, relative, 'video', 100))
    if payload is not None:
        base = store.legacy if relative.startswith('@legacy/') else store.downloads
        disk_file(base, relative.removeprefix('@legacy/'), payload)


def disk_file(root, relative, payload=b'not decoded'):
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
    return path


def snapshot(root):
    return {p.relative_to(root).as_posix():
            (p.stat().st_mtime_ns, p.stat().st_size, hashlib.sha256(p.read_bytes()).hexdigest())
            if p.is_file() else None for p in root.rglob('*')}


def wait_job(service, timeout=5):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        result = service.status()
        if result['status'] != 'running':
            return result
        time.sleep(.01)
    raise AssertionError('job did not release the running state')


class InventoryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        with patch.dict(os.environ, {'XARCHIVE_LEGACY_MEDIA': ''}):
            self.store = Store(self.root / 'live')

    def scan(self, **options):
        # The pre-existing directory fixtures exercise the off-Linux compatibility path.
        with patch.object(health, 'sys', SimpleNamespace(platform='win32')):
            return health.scan_library(self.store, **options)

    def test_exact_categories_both_volumes_no_media_reads_or_writes(self):
        self.store.legacy = self.root / 'archive'
        fixture_media(self.store, 1, 'alice/1_1.mp4', b'undecodable')
        fixture_media(self.store, 2, 'alice/2_1.mp4')
        fixture_media(self.store, 3, 'alice/3_1.mp4', b'')
        fixture_media(self.store, 4, '@legacy/alice/4_1.mp4', b'old')
        fixture_media(self.store, 5, '@legacy/alice/5_1.mp4')
        fixture_media(self.store, 6, 'alice/secret-token\0.mp4')
        disk_file(self.store.downloads, 'alice/1_2.mp4')
        disk_file(self.store.legacy, 'alice/5_1.jpg', b'')
        for name in ('alice/9_1.mp4.part', 'alice/9.json', 'alice/9_1.txt',
                     '.cache/8_1.mp4', 'alice/nested/8_1.mp4', 'alice/not-xarchive.mp4'):
            disk_file(self.store.downloads, name)
        disk_file(self.store.config, 'alice/4_1.mp4')
        before = snapshot(self.root)
        dump_before = self.database_dump()
        original_connect = sqlite3.connect
        sql = []

        def traced_connect(*args, **kwargs):
            db = original_connect(*args, **kwargs)
            db.set_trace_callback(sql.append)
            return db

        real_open = Path.open

        def mount_metadata_only(path, *args, **kwargs):
            if path.as_posix() == '/proc/self/mountinfo':
                return real_open(path, *args, **kwargs)
            raise AssertionError('no media open')

        with (patch.object(health.sqlite3, 'connect', traced_connect),
              patch.object(Path, 'open', mount_metadata_only),
              patch.object(builtins, 'open', side_effect=AssertionError('no media open'))):
            report = self.scan()
        after = snapshot(self.root)
        # Read-only WAL can create its coordination files. All preexisting business files must match.
        sidecars = {self.store.path.relative_to(self.root).as_posix() + suffix for suffix in ('-wal', '-shm')}
        self.assertEqual({key: value for key, value in before.items() if key not in sidecars},
                         {key: value for key, value in after.items() if key not in sidecars})
        self.assertEqual(dump_before, self.database_dump())
        self.assertTrue(sql)
        self.assertTrue(any('SELECT' in line.upper() for line in sql))
        self.assertFalse(any(line.upper().lstrip().startswith(('INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER',
                                                              'DROP', 'REPLACE', 'VACUUM')) for line in sql), sql)
        self.assertEqual(report['roots']['downloads']['counts'], {'missing': 1, 'zero': 1, 'orphan': 1, 'invalid': 1})
        self.assertEqual(report['roots']['legacy']['counts'], {'missing': 1, 'zero': 1, 'orphan': 1, 'invalid': 0})
        self.assertEqual(report['roots']['legacy']['coverage'], 'complete')
        self.assertEqual(report['references_checked'], 6)
        self.assertEqual(report['files_checked'], 5)
        self.assertFalse(report['truncated'])
        self.assertNotIn('secret-token', str(report))
        self.assertNotIn(str(self.root), str(report))

    def database_dump(self):
        with self.store.connect() as db:
            return tuple(db.iterdump())

    def test_query_only_denies_writes_and_sees_uncheckpointed_wal(self):
        with self.store.connect() as writer:
            writer.execute("SELECT 1 FROM media").fetchall()
            fixture_media(self.store, 1, 'alice/1_1.mp4')
            before = snapshot(self.root)
            with health._read_snapshot(self.store.path) as reader:
                self.assertEqual(reader.execute('SELECT path FROM media').fetchone()[0], 'alice/1_1.mp4')
                for sql in ('DELETE FROM media', "UPDATE media SET size=0", 'CREATE TABLE unexpected(id)'):
                    with self.assertRaises(sqlite3.DatabaseError):
                        reader.execute(sql)
            after = snapshot(self.root)
            self.assertEqual(set(after), set(before))
            # SQLite updates the ordinary transient WAL-index reader state, not the WAL or main database.
            self.assertEqual({k:v for k,v in after.items() if not k.endswith('-shm')},
                             {k:v for k,v in before.items() if not k.endswith('-shm')})
            self.assertEqual(self.scan()['roots']['downloads']['counts']['missing'], 1)
            self.assertEqual(writer.execute('SELECT size FROM media').fetchone()[0], 100)

    def test_abandoned_wal_last_reader_preserves_database_and_wal_bytes(self):
        fixture = self.root / 'abandoned'
        fixture.mkdir()
        path = fixture / 'proof.sqlite3'
        seed = '''
import os
import sqlite3
import sys
db = sqlite3.connect(sys.argv[1])
assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
db.execute("PRAGMA wal_autocheckpoint=0")
db.execute("CREATE TABLE proof(value TEXT)")
db.execute("INSERT INTO proof VALUES ('journalled-value')")
db.commit()
os._exit(0)
'''
        subprocess.run([sys.executable, '-X', 'utf8', '-B', '-c', seed, str(path)], check=True, timeout=20)
        before = {f.name: f.read_bytes() for f in fixture.iterdir()}
        wal, shm = path.name + '-wal', path.name + '-shm'
        self.assertEqual(set(before), {path.name, wal, shm})
        self.assertIn(b'journalled-value', before[wal])
        self.assertNotIn(b'journalled-value', before[path.name])
        with health._read_snapshot(path) as reader:
            self.assertEqual(reader.execute('SELECT value FROM proof').fetchone(), ('journalled-value',))
            for sql in ("INSERT INTO proof VALUES ('forbidden')", 'UPDATE proof SET value=NULL',
                        'DELETE FROM proof', 'CREATE TABLE unexpected(id)', 'PRAGMA wal_checkpoint'):
                with self.subTest(sql=sql), self.assertRaises(sqlite3.DatabaseError):
                    reader.execute(sql)
            reader.execute('ROLLBACK')
        after = {f.name: f.read_bytes() for f in fixture.iterdir()}
        self.assertTrue(before[path.name] == after.get(path.name), 'last-reader close changed raw main database bytes')
        self.assertTrue(before[wal] == after.get(wal), 'last-reader close changed or removed raw WAL bytes')
        self.assertEqual(set(before), set(after), 'last-reader close changed the directory listing')

    def test_idle_wal_read_only_native_open_and_coordination_files(self):
        fixture = self.root / 'idle'
        fixture.mkdir()
        path = fixture / 'proof.sqlite3'
        with closing(sqlite3.connect(path)) as writer:
            self.assertEqual(writer.execute('PRAGMA journal_mode=WAL').fetchone(), ('wal',))
            writer.execute('CREATE TABLE proof(value INTEGER)')
            writer.execute('INSERT INTO proof VALUES (5)')
            writer.commit()
        main_before = path.read_bytes()
        self.assertEqual({p.name for p in fixture.iterdir()}, {path.name})
        with health._read_snapshot(path) as reader:
            self.assertEqual(reader.execute('SELECT value FROM proof').fetchone(), (5,))
            # Test the VFS open itself, independently of the production SQL defenses.
            reader.set_authorizer(None)
            reader.execute('PRAGMA query_only=OFF')
            with self.assertRaises(sqlite3.OperationalError) as error:
                reader.execute('INSERT INTO proof VALUES (6)')
            self.assertEqual(error.exception.sqlite_errorcode, sqlite3.SQLITE_READONLY)
            reader.execute('ROLLBACK')
        self.assertTrue(path.read_bytes() == main_before, 'idle read changed raw main database bytes')
        sidecars = {p.name: p.stat().st_size for p in fixture.iterdir() if p != path}
        self.assertLessEqual(set(sidecars), {path.name + '-wal', path.name + '-shm'})
        self.assertEqual(sidecars.get(path.name + '-wal', 0), 0, 'idle read wrote journal frames')

    def test_legacy_absent_or_unverified_does_not_report_missing_or_orphan(self):
        fixture_media(self.store, 1, '@legacy/alice/1_1.mp4')
        for root in (None, self.root / 'not-present', self.root / 'empty', self.root / 'wrong-volume'):
            self.store.legacy = root
            if root is not None and root.name == 'empty':
                root.mkdir()
            if root is not None and root.name == 'wrong-volume':
                disk_file(root, 'alice/2_1.mp4')
            with self.subTest(root=root):
                report = self.scan()
                legacy = report['roots']['legacy']
                self.assertEqual(legacy['coverage'], 'skipped')
                self.assertIsNone(legacy['counts']['missing'])
                self.assertIsNone(legacy['counts']['orphan'])
                self.assertFalse(any(row['source']=='legacy' for row in report['issues']))
        self.store.legacy = self.root / 'actual-volume'
        fixture_media(self.store, 3, '@legacy/alice/3_1.mp4', b'old')
        self.assertEqual(self.scan()['roots']['legacy']['counts']['missing'], 1)
        old_volume = health._volume
        with patch.object(health, '_volume', side_effect=[old_volume(self.store.legacy), None]):
            legacy = self.scan()['roots']['legacy']
            self.assertIsNone(legacy['counts']['missing'])
            self.assertIsNone(legacy['counts']['orphan'])
            self.assertEqual(legacy['coverage'], 'skipped')

    def test_linux_legacy_requires_visible_exact_mount_identity(self):
        self.store.legacy = self.root / 'archive'
        fixture_media(self.store, 1, '@legacy/alice/1_1.mp4', b'present')
        fixture_media(self.store, 2, '@legacy/alice/2_1.mp4')
        disk_file(self.store.legacy, 'alice/3_1.mp4')
        disk_file(self.store.downloads, 'bob/4_1.mp4')
        root = self.store.legacy
        outer = {root.parents[-1]: (10, 0, 7, 1, '/')}
        mounted = {**outer, root: (41, 0, 7, 10, '/archive-data')}
        different = {**outer, root: (42, 0, 7, 10, '/archive-data')}
        different_device = {**outer, root: (41, 0, 8, 10, '/archive-data')}
        ancestor = {**outer, root.parent: (21, 0, 7, 10, '/outer-mount')}
        stacked = {**outer, root: None}
        stacked_ancestor = {**mounted, root.parent: None}
        stacked_child = {**mounted, root / 'alice': None}

        def scan(start, end, descriptor=(41, 0, 7)):
            with (patch.object(health, 'sys', SimpleNamespace(platform='linux')),
                  patch.object(health, '_mount_paths', side_effect=[start, end]),
                  patch.object(health, '_descriptor_mount', return_value=descriptor, create=True)):
                return health.scan_library(self.store)

        for name, before, after, descriptor in (
                ('residual witness in ordinary directory', outer, outer, (41, 0, 7)),
                ('parent is not the configured mount', ancestor, ancestor, (41, 0, 7)),
                ('changed mount ID on same device', mounted, different, (41, 0, 7)),
                ('same mount ID with changed device', mounted, different_device, (41, 0, 7)),
                ('disappeared during scan', mounted, outer, (41, 0, 7)),
                ('unreadable at start', None, None, (41, 0, 7)),
                ('unreadable at end', mounted, None, (41, 0, 7)),
                ('ambiguous stack', stacked, stacked, (41, 0, 7)),
                ('stacked ancestor', stacked_ancestor, stacked_ancestor, (41, 0, 7)),
                ('new ambiguous nested mount', mounted, stacked_child, (41, 0, 7)),
                ('pinned descriptor does not match', mounted, mounted, (40, 0, 7)),
                ('pinned descriptor unavailable', mounted, mounted, None)):
            with self.subTest(case=name):
                report = scan(before, after, descriptor)
                legacy = report['roots']['legacy']
                self.assertEqual(legacy['coverage'], 'skipped')
                self.assertTrue(legacy['reasons'])
                self.assertTrue(all(value is None for value in legacy['counts'].values()))
                self.assertIsNone(legacy['references_checked'])
                self.assertIsNone(legacy['files_checked'])
                self.assertFalse(any(row['source'] == 'legacy' for row in report['issues']))
        report = scan(mounted, mounted)
        legacy = report['roots']['legacy']
        self.assertEqual(legacy['coverage'], 'complete')
        self.assertEqual(legacy['counts'], {'missing': 1, 'orphan': 1, 'zero': 0, 'invalid': 0})
        self.assertEqual(legacy['references_checked'], 2)
        self.assertEqual(legacy['files_checked'], 2)
        self.assertEqual(report['roots']['downloads']['counts']['orphan'], 1)
        nested = {**mounted, root / 'alice': (43, 0, 7, 41, '/hidden-data')}
        real_reference = health._reference

        def reject_nested(directory, parts):
            self.assertFalse(directory.path == root and parts[0] == 'alice', 'nested mount was probed')
            return real_reference(directory, parts)

        with patch.object(health, '_reference', reject_nested):
            self.assertEqual(scan(nested, nested)['roots']['legacy']['coverage'], 'skipped')

    def test_linux_mountinfo_parses_identity_and_refuses_ambiguous_or_malformed_rows(self):
        line = b'41 10 0:7 /real /archive\\040copy ro shared:7 - ext4 /dev/test ro'
        base = b'10 1 0:7 / / rw - overlay overlay rw'
        nested = b'42 41 0:7 /real /archive\\040copy/alice ro - ext4 /dev/test ro'
        table = health._parse_mountinfo(base + b'\n' + line + b'\n' + nested + b'\n')
        self.assertEqual(table[Path('/archive copy')], (41, 0, 7, 10, '/real'))
        self.assertIn(Path('/archive copy/alice'), table)
        stack = b'50 41 0:7 /over /archive\\040copy ro - ext4 /other ro'
        self.assertIsNone(health._parse_mountinfo(b'\n'.join((base, line, stack)))[Path('/archive copy')])
        for bad in (b'', b'broken', line, base + b'\n' + line.replace(b'0:7', b'bad'),
                    base + b'\n' + line.replace(b'/archive', b'archive'),
                    base + b'\n' + line.replace(b'040', b'999'),
                    b'\n'.join((base, line, line))):
            with self.subTest(raw=bad):
                self.assertIsNone(health._parse_mountinfo(bad))

    def test_linux_descriptor_mount_verifies_fdinfo_and_device_fields(self):
        root = SimpleNamespace(fd=9, identity=(555, 9))
        system = SimpleNamespace(major=lambda dev: dev // 100, minor=lambda dev: dev % 100)
        with (patch.object(health, 'os', system),
              patch.object(Path, 'read_bytes', return_value=b'pos: 0\nmnt_id:\t41\n') as probe):
            self.assertEqual(health._descriptor_mount(root), (41, 5, 55))
            probe.assert_called_once_with()
        for value in (b'mnt_id: malformed\n', b'mnt_id: 41\nmnt_id: 42\n'):
            with patch.object(Path, 'read_bytes', return_value=value):
                self.assertIsNone(health._descriptor_mount(root))
        with patch.object(Path, 'read_bytes', side_effect=PermissionError):
            self.assertIsNone(health._descriptor_mount(root))

    @unittest.skipUnless(os.name == 'nt', 'case-insensitive fixture uses Windows')
    def test_case_aliases_and_hardlinks_are_not_orphan_or_double_count(self):
        original = disk_file(self.store.downloads, 'Alice/1_1.mp4', b'')
        fixture_media(self.store, 1, 'ALICE/1_1.MP4')
        fixture_media(self.store, 2, 'alice/1_1.mp4')
        os.link(original, original.with_name('1_2.mp4'))
        fixture_media(self.store, 3, 'Alice/2_1.mp4')
        fixture_media(self.store, 4, 'ALICE/2_1.MP4')
        result = self.scan()['roots']['downloads']
        self.assertEqual(result['counts'], {'missing': 1, 'zero': 1, 'orphan': 0, 'invalid': 0})

    def test_outside_link_never_enumerated_and_uncertain_alias_cannot_cause_orphan(self):
        outside = self.root / 'outside'
        disk_file(outside, 'outside/7_1.mp4')
        alias = self.store.downloads / 'alias'
        try:
            alias.symlink_to(outside, target_is_directory=True)
        except OSError as error:
            if os.name != 'nt':
                self.skipTest(f'symlink unavailable: {error.errno}')
            result = subprocess.run(['cmd.exe', '/c', 'mklink', '/J', str(alias), str(outside)],
                                    capture_output=True, check=False)
            if result.returncode:
                self.skipTest(f'junction unavailable: {result.returncode}')
        fixture_media(self.store, 1, 'alias/7_1.mp4')
        fixture_media(self.store, 3, '../outside/outside/7_1.mp4')
        fixture_media(self.store, 4, (outside / 'outside/7_1.mp4').as_posix())
        disk_file(self.store.downloads, 'alice/2_1.mp4')
        report = self.scan()
        self.assertEqual(report['roots']['downloads']['counts']['invalid'], 3)
        self.assertIsNone(report['roots']['downloads']['counts']['orphan'])
        self.assertNotIn(str(outside), str(report))
        self.assertEqual(report['files_checked'], 1)

    def test_incomplete_volume_and_concurrent_index_are_not_reported_as_zero_orphans(self):
        disk_file(self.store.downloads, 'alice/7_1.mp4')
        original = health._Directory.entries

        def unavailable(folder):
            if folder.path.name == 'alice':
                raise PermissionError('private directory')
            return original(folder)

        with patch.object(health._Directory, 'entries', unavailable):
            report = self.scan()
        native = report['roots']['downloads']
        self.assertIn('inventory_unavailable', native['reasons'])
        self.assertIsNone(native['counts']['orphan'])
        self.assertNotIn('private directory', str(report))

        check_refs = health._check_refs

        def concurrent(db, *args):
            fixture_media(self.store, 7, 'alice/7_1.mp4')
            return check_refs(db, *args)

        with patch.object(health, '_check_refs', concurrent):
            report = self.scan()
        native = report['roots']['downloads']
        self.assertIn('index_changed', native['reasons'])
        self.assertIsNone(native['counts']['orphan'])
        self.assertFalse(any(row['kind']=='orphan' for row in report['issues']))
        self.assertEqual(self.scan()['roots']['downloads']['counts']['orphan'], 0)

    def test_budgets_keep_sample_caps_separate_from_unknown_totals(self):
        fixture_media(self.store, 1, 'alice/1_1.mp4')
        fixture_media(self.store, 2, 'alice/2_1.mp4')
        disk_file(self.store.downloads, 'alice/3_1.mp4')
        exact = self.scan(max_issues=1)
        self.assertTrue(exact['samples_omitted'])
        self.assertEqual(exact['roots']['downloads']['counts']['missing'], 2)
        self.assertFalse(exact['truncated'])
        sample = self.scan(max_refs=1)
        self.assertTrue(sample['truncated'])
        self.assertEqual(sample['roots']['downloads']['coverage'], 'partial')
        self.assertIsNone(sample['roots']['downloads']['counts']['orphan'])
        self.assertEqual(sample['roots']['downloads']['counts']['missing'], 1)
        files = self.scan(max_entries=1)
        self.assertTrue(files['truncated'])
        self.assertIsNone(files['roots']['downloads']['counts']['orphan'])
        time_limit = self.scan(seconds=0)
        self.assertTrue(time_limit['truncated'])
        self.assertIsNone(time_limit['roots']['downloads']['counts']['orphan'])

    def test_active_author_does_not_show_pending_file_as_orphan(self):
        self.store.submit('https://x.com/alice/status/7')
        with self.store.connect() as db:
            db.execute("UPDATE tasks SET status='running'")
        disk_file(self.store.downloads, 'alice/7_1.mp4')
        disk_file(self.store.downloads, 'bob/8_1.mp4')
        result = self.scan()
        new = result['roots']['downloads']
        self.assertEqual(new['coverage'], 'partial')
        self.assertEqual(new['counts']['orphan'], 1)
        self.assertEqual([row['path'] for row in result['issues'] if row['kind']=='orphan'], ['bob/8_1.mp4'])


class JobAndApiTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        with patch.dict(os.environ, {'XARCHIVE_LEGACY_MEDIA': '', 'XARCHIVE_SHARE_ORIGIN': 'https://share.test'}):
            self.app = create_app(temp.name, run_worker=False)

    def test_single_flight_error_reset_start_failure_and_no_error_details(self):
        started, release = threading.Event(), threading.Event()

        def slow():
            started.set()
            if not release.wait(5):
                raise TimeoutError()
            raise RuntimeError(r'C:\private\some-cookie traceback')

        job = health.LibraryHealthService(self.app.state.store, scan=slow)
        with patch.object(health.threading.Thread, 'start', side_effect=RuntimeError('private path')):
            self.assertEqual(job.start()['status'], 'failed')
        try:
            first = job.start()
            self.assertTrue(started.wait(3))
            with ThreadPoolExecutor(6) as pool:
                again = list(pool.map(lambda _: job.start(), range(12)))
            self.assertTrue(all(item == first for item in again))
        finally:
            release.set()
        failed = wait_job(job)
        self.assertEqual(failed['status'], 'failed')
        self.assertNotIn('private', str(failed))
        job.scan = lambda: {'synthetic': True}
        retried = job.start()
        self.assertNotEqual(retried['job_id'], first['job_id'])
        self.assertEqual(wait_job(job)['report'], {'synthetic': True})

    def http_abandoned_wal(self, method):
        store = self.app.state.store
        valid = 'synthetic-website-session'
        salt = 'a2' * 16
        password = 'synthetic-wal-password'
        credential = json.dumps({'salt': salt, 'hash': password_hash(password, salt)})
        seed = '''
import os
import sqlite3
import sys
import time
db = sqlite3.connect(sys.argv[1])
assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
db.execute("PRAGMA wal_autocheckpoint=0")
db.execute("INSERT INTO sessions VALUES (?,?)", (sys.argv[2], time.time() + 1000))
db.execute("INSERT INTO clients VALUES ('wal-client','synthetic',?,0)", (sys.argv[3],))
db.execute("INSERT INTO settings VALUES ('connection_password',?)", (sys.argv[4],))
db.execute("INSERT INTO posts(id,user,content,url,added) VALUES('734','alice','wal-only-media-proof','https://x.com/alice/status/734',0)")
db.execute("INSERT INTO media(id,post_id,path,kind,size) VALUES(734,'734','alice/734_1.mp4','video',10)")
db.commit()
os._exit(0)
'''
        names = [store.path, store.path.with_name(store.path.name+'-wal'), store.path.with_name(store.path.name+'-shm')]

        def capture():
            return {p.name: ((st.st_dev, st.st_ino), p.read_bytes())
                    for p in names if p.exists() and (st := p.stat())}

        def verify(before, after):
            for path in names[:2]:
                with self.subTest(database_file=path.name):
                    original = before[path.name]
                    current = after.get(path.name)
                    self.assertEqual(None if current is None else current[0], original[0], 'file identity')
                    self.assertEqual(None if current is None else hashlib.sha256(current[1]).hexdigest(),
                                     hashlib.sha256(original[1]).hexdigest(), 'file SHA-256')
                    self.assertTrue(current is not None and current[1] == original[1], 'raw file changed')
            self.assertEqual(set(before), set(after), 'database filenames changed')
            self.assertEqual(before[names[2].name][0], after[names[2].name][0], 'SHM was replaced')

        # The app and its lifespan start before the abandoned WAL exists.
        with TestClient(self.app) as client:
            bearer = 'synthetic-wal-client'
            subprocess.run([sys.executable, '-X', 'utf8', '-B', '-c', seed, str(store.path),
                            digest(valid), digest(bearer), credential], check=True, timeout=20)
            before = capture()
            entries = {p.name for p in store.path.parent.iterdir()}
            self.assertEqual(set(before), {p.name for p in names})
            for value in (digest(valid).encode(), digest(bearer).encode(), credential.encode(),
                          b'wal-only-media-proof', b'alice/734_1.mp4'):
                self.assertIn(value, before[names[1].name][1])
                self.assertNotIn(value, before[store.path.name][1])
            client.cookies.set('session', valid)
            response = client.request(method, API)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers['Cache-Control'], 'no-store')
            service = self.app.state.library_health
            if method == 'GET':
                self.assertEqual(response.json(), {'status': 'idle'})
                verify(before, capture())
                service.start()  # Confirm the same WAL-backed scan without another HTTP auth request.
            else:
                self.assertEqual(response.json()['status'], 'running')
            done = wait_job(service)
            self.assertEqual(done['status'], 'completed')
            self.assertEqual(done['report']['references_checked'], 1)
            self.assertEqual(done['report']['roots']['downloads']['counts']['missing'], 1)
            verify(before, capture())
            if method == 'GET':
                self.assertEqual(client.get(API).json(), done)
                verify(before, capture())
            for token, want in ((bearer, 403), (password, 403), ('unrecognized-wal-bearer', 401)):
                with self.subTest(method=method, expected=want):
                    blocked = client.request(method, API, headers={'Authorization': 'Bearer ' + token})
                    self.assertEqual(blocked.status_code, want)
                    self.assertEqual(service.status(), done)
                    verify(before, capture())
            self.assertEqual(entries, {p.name for p in store.path.parent.iterdir()})

    def test_api_get_session_and_data_from_abandoned_wal_preserves_live_files(self):
        self.http_abandoned_wal('GET')

    def test_api_post_session_and_data_from_abandoned_wal_preserves_live_files(self):
        self.http_abandoned_wal('POST')

    def test_api_auth_precedence_expiry_and_unavailable_database(self):
        store = self.app.state.store
        salt = 'a1' * 16
        store.set_setting('connection_password', {'salt': salt, 'hash': password_hash('synthetic-password', salt)})
        store.execute('INSERT INTO sessions VALUES (?,?)', (digest('expired-session'), time.time() - 10))
        store.execute('INSERT INTO sessions VALUES (?,?)', (digest('valid-session'), time.time() + 1000))
        store.execute('INSERT INTO clients VALUES(?,?,?,?)', ('native', 'synthetic', digest('valid-bearer'), 0))
        with TestClient(self.app) as client:
            for method in ('GET', 'POST'):
                client.cookies.clear()
                self.assertEqual(client.request(method, API).status_code, 401)
                client.cookies.set('session', 'expired-session')
                self.assertEqual(client.request(method, API).status_code, 401)
                client.cookies.set('session', 'valid-session')
                for bearer, expected in (('bad-explicit', 401), ('xarchive.@@', 401),
                                         ('valid-bearer', 403), ('synthetic-password', 403)):
                    response = client.request(method, API, headers={'Authorization': 'Bearer ' + bearer})
                    self.assertEqual(response.status_code, expected, (method, bearer))
                self.assertEqual(client.request(method, API, headers={'Host': 'share.test'}).status_code, 404)
            self.assertEqual(client.post(API, headers={'Origin': 'https://outside.test'}).status_code, 403)
            missing = store.path.with_name('unavailable-private.sqlite3')
            with patch.object(store, 'path', missing):
                self.assertEqual(client.get(API).status_code, 503)
                response = client.post(API)
                self.assertEqual(response.status_code, 503)
                self.assertNotIn('unavailable-private', response.text)
                self.assertFalse(missing.exists())
                self.assertEqual(self.app.state.library_health.status(), {'status': 'idle'})
                client.cookies.clear()
                self.assertEqual(client.get(API).status_code, 401)

    def test_api_admin_no_sharing_off_thread_while_browse_download_work(self):
        started, release = threading.Event(), threading.Event()
        store = self.app.state.store
        fixture_media(store, 1, 'alice/1_1.mp4', b'synthetic')
        store.execute('INSERT INTO clients VALUES(?,?,?,?)', ('fixture', 'synthetic', digest('fixture-bearer'), 0))
        real_scan = health.scan_library

        def slow_scan():
            started.set()
            if not release.wait(5):
                raise TimeoutError()
            return real_scan(store)

        self.app.state.library_health.scan = slow_scan
        with TestClient(self.app) as client:
            for method in ('GET', 'POST'):
                self.assertEqual(client.request(method, API).status_code, 401)
                self.assertEqual(client.request(method, API, headers={'Host': 'share.test'}).status_code, 404)
                self.assertEqual(client.request(method, API, headers={'Authorization': 'Bearer fixture-bearer'}).status_code, 403)
            self.assertEqual(client.post('/api/v1/auth/setup', json={'password': 'test-admin-only'}).status_code, 200)
            self.assertEqual(client.post(API, headers={'Origin': 'https://other.test'}).status_code, 403)
            self.assertEqual(client.get(API).json(), {'status': 'idle'})
            self.assertEqual(client.post(API, json={'path': 'ignored'}).status_code, 422)
            try:
                response = client.post(API)
                self.assertEqual(response.headers['Cache-Control'], 'no-store')
                self.assertTrue(started.wait(2))
                self.assertEqual(response.json()['status'], 'running')
                self.assertEqual(client.post(API).json(), response.json())
                self.assertEqual(client.get('/api/v1/posts').json()['total'], 1)
                self.assertEqual(client.get('/api/v1/media/1?download=true').content, b'synthetic')
                self.assertEqual(client.get(API).json()['status'], 'running')
                self.assertEqual(client.get(API, headers={'Host': 'share.test'}).status_code, 404)
                self.assertEqual(client.delete(API).status_code, 405)
                self.assertEqual(client.get(API + '/share').status_code, 404)
            finally:
                release.set()
            self.assertEqual(wait_job(self.app.state.library_health)['status'], 'completed')


if __name__ == '__main__':
    unittest.main()
