import io
import json
import os
import struct
import subprocess
import tempfile
import time
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

from xarchive import media_maintenance as maintenance
from xarchive.accounts import AccountPool
from xarchive.store import Store
from xarchive.worker import Worker


def mp4_fixture(payload=b'data'):
    def box(tag, body):
        return struct.pack('>I4s', 8 + len(body), tag) + body

    ftyp = box(b'ftyp', b'isom\0\0\0\0isom')
    mdat = box(b'mdat', payload)
    stco = box(b'stco', struct.pack('>III', 0, 1, len(ftyp) + 8))
    mdia = box(b'mdia', box(b'hdlr', b'\0' * 8 + b'vide') + box(b'minf', box(b'stbl', stco)))
    return ftyp + mdat + box(b'moov', box(b'mvhd', b'\0' * 100) + box(b'trak', mdia))


def png_fixture():
    from PIL import Image
    stream = io.BytesIO()
    Image.new('RGB', (8, 8), 'blue').save(stream, format='PNG')
    return stream.getvalue()


class StoreStartupTests(unittest.TestCase):
    def test_allows_disjoint_old_library_with_relative_parent_component(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'archive'
            legacy = Path(tmp) / 'legacy'
            root.mkdir()
            legacy.mkdir()
            with patch.dict(os.environ, {'XARCHIVE_LEGACY_MEDIA': str(root / '..' / 'legacy')}):
                store = Store(root)
            self.assertEqual(store.legacy, legacy.resolve())
            self.assertTrue(store.path.is_file())
            self.assertEqual(list(legacy.iterdir()), [])

    def test_rejects_overlap_before_creating_either_writable_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            for index, relative in enumerate(('.', 'archive', 'archive/config', 'archive/downloads/legacy')):
                base = Path(tmp) / str(index)
                base.mkdir()
                root = base / 'archive'
                legacy = base / relative
                with self.subTest(legacy=legacy), patch.dict(os.environ, {'XARCHIVE_LEGACY_MEDIA': str(legacy)}):
                    with self.assertRaisesRegex(ValueError, '只读旧库'):
                        Store(root)
                    self.assertFalse(root.exists())

    def test_rejects_directory_link_into_old_library_without_initializing_db(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            legacy = base / 'legacy'
            legacy.mkdir()
            old = legacy / 'keep.txt'
            old.write_bytes(b'original')
            for name in ('config', 'downloads'):
                with self.subTest(name=name):
                    root = base / name
                    root.mkdir()
                    link = root / name
                    if os.name == 'nt':
                        subprocess.run(['cmd.exe', '/d', '/c', 'mklink', '/J', str(link), str(legacy)],
                                       check=True, capture_output=True, timeout=5)
                    else:
                        link.symlink_to(legacy, target_is_directory=True)
                    with patch.dict(os.environ, {'XARCHIVE_LEGACY_MEDIA': str(legacy)}):
                        with self.assertRaisesRegex(ValueError, '只读旧库'):
                            Store(root)
                    self.assertEqual(list(root.iterdir()), [link])
                    self.assertEqual(list(legacy.iterdir()), [old])
                    self.assertEqual(old.read_bytes(), b'original')

    def test_rejects_database_and_sidecar_links_into_old_library(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            legacy = base / 'legacy'
            legacy.mkdir()
            old = legacy / 'keep.txt'
            old.write_bytes(b'original')
            for suffix in ('', '-wal', '-shm', '-journal'):
                with self.subTest(suffix=suffix):
                    root = base / ('archive' + suffix)
                    config = root / 'config'
                    config.mkdir(parents=True)
                    link = config / ('archive.sqlite3' + suffix)
                    try:
                        link.symlink_to(old)
                    except OSError as exc:
                        if os.name != 'nt' or exc.winerror != 1314:
                            raise
                        os.link(old, link)
                    with patch.dict(os.environ, {'XARCHIVE_LEGACY_MEDIA': str(legacy)}):
                        with self.assertRaisesRegex(ValueError, '只读旧库'):
                            Store(root)
                    self.assertEqual(list(config.iterdir()), [link])
                    self.assertFalse((root / 'downloads').exists())
                    self.assertEqual(old.read_bytes(), b'original')


class RepairAndAccountsTests(unittest.TestCase):
    def setUp(self):
        self.store = Store(Path(self.enterContext(tempfile.TemporaryDirectory())))
        self.store.legacy = None
        self.service = maintenance.MaintenanceService(self.store)
        self.pool = AccountPool(self.store)

    def add(self, post, relative, data=None, *, kind='video', user='alice'):
        with self.store.connect() as db:
            db.execute('INSERT OR IGNORE INTO posts(id,user,url,added) VALUES (?,?,?,0)',
                       (post, user, f'https://x.com/{user}/status/{post}'))
            media = db.execute('INSERT INTO media(post_id,path,kind,size) VALUES (?,?,?,?)',
                               (post, relative, kind, len(data or b''))).lastrowid
        path = (self.store.legacy / relative.removeprefix('@legacy/') if relative.startswith('@legacy/')
                else self.store.downloads / relative)
        if data is not None:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        return media, path

    def scan(self, mode='quick'):
        report = self.service._scan(mode, lambda *args: None)
        job = 'f' * 32
        self.store.execute('DELETE FROM maintenance_jobs')
        self.store.execute('INSERT INTO maintenance_jobs(job_id,mode,status,started_at,heartbeat,report_json) '
                           "VALUES (?,?,'completed',1,1,?)",
                           (job, mode, json.dumps(report)))
        return job, report

    def configured_account(self):
        return self.pool.create_account('fixture', 'auth_token=token-fixture; ct0=csrf-fixture')

    def test_old_finish_does_not_record_auth_failure_or_success(self):
        account = self.configured_account()
        self.store.submit('https://x.com/alice/status/1')
        old = self.store.claim(pool=self.pool)
        self.store.recover()
        current = self.store.claim(pool=self.pool)
        before = self.pool.list_accounts()
        self.store.finish(old, pool=self.pool, error='auth', auth_reason='unauthorized')
        self.store.finish(old, pool=self.pool, result=(1, 1))
        self.assertEqual(self.pool.list_accounts(), before)
        self.assertEqual(self.pool.effective_cooldown_until(), 0)
        self.store.finish(current, pool=self.pool, error='auth', auth_reason='forbidden')
        self.assertEqual(self.pool.select_account(account['id']), (None, 'cooldown'))

    def test_stale_pooled_limit_is_revision_scoped_and_preserves_task_and_auth_state(self):
        cases = (('cancelled', 'account', False), ('deleted', 'shared', False),
                 ('rerun', 'shared', False), ('cancelled', 'shared', True),
                 ('cancelled', 'task', False))
        for index, (state, scope, rotated) in enumerate(cases, 1):
            with self.subTest(state=state, scope=scope, rotated=rotated):
                account = self.pool.create_account(f'fixture-{index}', 'auth_token=token-fixture', priority=100 - index)
                task, _ = self.store.submit(f'https://x.com/alice/status/{index}')
                old = self.store.claim(pool=self.pool)
                self.assertEqual(old['_credentials']['account_id'], account['id'])
                self.store.cancel(task['id'])
                if state == 'deleted':
                    self.store.delete_task(task['id'])
                elif state == 'rerun':
                    self.store.retry(task['id'])
                    new = self.store.claim(pool=self.pool)
                    self.assertGreater(new['generation'], old['generation'])
                if rotated:
                    self.pool.update_account(account['id'], cookies_raw='auth_token=new-fixture')
                else:
                    self.assertTrue(self.pool.record_auth_failure(account['id'], account['credential_revision'], 'forbidden'))
                before = self.store.query('SELECT * FROM tasks WHERE id=?', (task['id'],))
                self.store.finish(old, pool=self.pool, error='limit', retry_after=600, cooldown_scope=scope)
                self.assertEqual(self.store.query('SELECT * FROM tasks WHERE id=?', (task['id'],)), before)
                live = next(row for row in self.pool.list_accounts() if row['id'] == account['id'])
                self.assertEqual(live['auth_state'], 'ok' if rotated else 'invalid')
                self.assertEqual(live['last_error'], '' if rotated else 'forbidden')
                now = time.time()
                if rotated:
                    self.assertEqual(live['cooldown_until'], 0)
                elif scope == 'task':
                    # The independent auth/risk cooldown still applies; a task-scoped limit must not clear it.
                    self.assertGreater(live['cooldown_until'], now)
                else:
                    self.assertGreater(live['cooldown_until'], now + 590)
                if scope == 'shared' and not rotated:
                    self.assertGreater(self.store.setting('x_shared_rate_limit_until', 0), now + 590)
                    self.store.set_setting('x_shared_rate_limit_until', 0)
                else:
                    self.assertEqual(self.store.setting('x_shared_rate_limit_until', 0), 0)

    def test_other_lease_success_cannot_reset_401(self):
        account = self.configured_account()
        self.store.submit('https://x.com/alice/status/1')
        self.store.submit('https://x.com/bob/status/2')
        early, late = (self.store.claim(pool=self.pool) for _ in range(2))
        self.store.finish(early, pool=self.pool, error='auth', auth_reason='unauthorized')
        self.store.finish(late, pool=self.pool, result=(1, 1))
        self.assertEqual(self.pool.select_account(account['id']), (None, 'cooldown'))
        version = self.pool._probe_context(account['id'])[0]['auth_version']
        self.assertTrue(self.pool.record_success(account['id'], account['credential_revision'], 'alice',
                                                 auth_version=version))
        self.assertIsNotNone(self.pool.select_account(account['id'])[0])

    def test_deleted_post_is_not_resubmitted_after_initial_read(self):
        media, _ = self.add('1', 'alice/1_1.mp4')
        job, _ = self.scan()
        read = self.service._rows

        def delete_after_read(*args, **kwargs):
            rows = read(*args, **kwargs)
            with self.store.connect() as db:
                db.execute('BEGIN IMMEDIATE')
                db.execute('DELETE FROM media WHERE id=?', (media,))
                db.execute("DELETE FROM posts WHERE id='1'")
            return rows

        with patch.object(self.service, '_rows', side_effect=delete_after_read):
            outcome = self.service.repair(job, [media])
        self.assertEqual(outcome['queued_tasks'], [])
        self.assertEqual(outcome['skipped'], [{'media_id': media, 'reason': 'record_changed'}])
        self.assertEqual(self.store.query('SELECT * FROM tasks'), [])

    def test_running_ordinary_job_persists_followup_repair_and_verifies_old_path(self):
        media, old = self.add('1', 'alice/1_1.mp4', b'')
        task, _ = self.store.submit('https://x.com/alice/status/1')
        self.store.execute("UPDATE posts SET user='alice_new',url='https://x.com/alice_new/status/1' WHERE id='1'")
        ordinary = self.store.claim()
        job, _ = self.scan()
        outcome = self.service.repair(job, [media])
        self.assertEqual(outcome['queued_tasks'], [])
        self.assertEqual(outcome['existing_tasks'][0]['id'], task['id'])
        self.assertTrue(outcome['existing_tasks'][0]['pending_repair'])
        self.store.finish(ordinary, result=(0, 0))
        self.assertEqual(self.store.query('SELECT source,status FROM tasks'),
                         [{'source': 'maintenance_repair', 'status': 'queued'}])
        new_id, new = self.add('1', 'alice_new/1_1.mp4', mp4_fixture(), user='alice_new')
        legacy = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store.legacy = legacy
        (legacy / 'read-only.mp4').write_bytes(b'dont-touch')
        restarted = Store(self.store.root)
        restarted.legacy = legacy
        with patch.object(maintenance.shutil, 'which', return_value=None):
            self.assertTrue(Worker(restarted, lambda *_: (0, 0)).run_one())
        self.assertFalse(old.exists())
        self.assertTrue(new.is_file())
        self.assertEqual((legacy / 'read-only.mp4').read_bytes(), b'dont-touch')
        self.assertEqual(self.store.query('SELECT id FROM media'), [{'id': new_id}])
        row, = self.store.query('SELECT status,repair_result FROM tasks')
        self.assertEqual(row['status'], 'succeeded')
        self.assertIn('replaced', row['repair_result'])

    def test_queued_repair_without_valid_target_does_not_succeed(self):
        media, _ = self.add('1', 'alice/1_1.mp4')
        task, _ = self.store.submit('https://x.com/alice/status/1')
        job, _ = self.scan()
        self.assertEqual(self.service.repair(job, [media])['existing_tasks'][0]['id'], task['id'])
        self.assertTrue(Worker(self.store, lambda *_: (0, 0)).run_one())
        row, = self.store.query('SELECT source,status,error FROM tasks')
        self.assertEqual(row['source'], 'maintenance_repair')
        self.assertEqual(row['status'], 'failed')
        self.assertIn('未通过', row['error'])

    def test_healthy_legacy_sibling_does_not_block_target_attachment_repair(self):
        self.store.legacy = self.store.root / 'legacy'
        for post, bad in (('1', None), ('2', b'corrupt')):
            with self.subTest(post=post), patch.object(maintenance.shutil, 'which', return_value=None):
                first, legacy = self.add(post, f'@legacy/alice/{post}_1.mp4', mp4_fixture(b'first'))
                self.add(post, f'@legacy/alice/{post}_2.mp4')
                second, path = self.add(post, f'alice/{post}_2.mp4', bad)
                job, _ = self.scan()
                outcome = self.service.repair(job, [first, second])
                self.assertEqual(outcome['skipped'], [{'media_id': first, 'reason': 'legacy_readonly'}])
                self.assertEqual(outcome['queued_tasks'][0]['media_ids'], [second])

                def download(task, *_):
                    self.assertEqual(task['post_id'], post)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(mp4_fixture(b'second'))
                    return (0, 1)

                self.assertTrue(Worker(self.store, download).run_one())
                saved, = self.store.query('SELECT status,repair_result FROM tasks WHERE post_id=?', (post,))
                self.assertEqual(saved['status'], 'succeeded')
                self.assertEqual([(row['media_id'], row['status']) for row in json.loads(saved['repair_result'])],
                                 [(second, 'replaced')])
                self.assertEqual(legacy.read_bytes(), mp4_fixture(b'first'))
                self.assertEqual(path.read_bytes(), mp4_fixture(b'second'))

    def test_dedupe_exposes_external_write_warning_in_preview_and_execution(self):
        job, _ = self.scan('deep')
        for execute in (False, True):
            with self.subTest(execute=execute):
                result = self.service.dedupe(job, execute=execute)
                self.assertIn('外部程序', result.get('concurrency_warning', ''))

    def test_targets_added_during_repair_are_claimed_after_restart(self):
        one, file_one = self.add('1', 'alice/1_1.png', kind='image')
        two, file_two = self.add('1', 'alice/1_2.png', kind='image')
        job, _ = self.scan()
        outcome = self.service.repair(job, [one])
        self.assertEqual(len(outcome['queued_tasks']), 1)
        claimed = self.store.claim()
        self.assertTrue(self.service.repair(job, [two])['existing_tasks'][0]['pending_repair'])
        file_one.parent.mkdir()
        file_one.write_bytes(png_fixture())
        self.store.finish(claimed)
        self.assertEqual(self.store.query('SELECT status FROM tasks'), [{'status': 'queued'}])
        restarted = Store(self.store.root)
        file_two.write_bytes(png_fixture())
        self.assertTrue(Worker(restarted, lambda *_: (0, 0)).run_one())
        row, = restarted.query('SELECT status,repair_result FROM tasks')
        self.assertEqual(row['status'], 'succeeded')
        self.assertEqual([item['status'] for item in json.loads(row['repair_result'])], ['replaced', 'replaced'])

    def test_dedupe_rechecks_content_after_creating_temporary_link(self):
        with patch.object(maintenance.shutil, 'which', return_value=None):
            first, keeper = self.add('1', 'alice/1_1.mp4', mp4_fixture())
            second, replica = self.add('2', 'alice/2_1.mp4', mp4_fixture())
            job, _ = self.scan('deep')
        link = os.link
        for changed in (keeper, replica):
            with self.subTest(changed=changed.name):
                current = changed.stat()
                alternate = mp4_fixture(b'new!')

                def mutate_after_link(*args, **kwargs):
                    link(*args, **kwargs)
                    if os.name == 'nt':
                        external = changed.with_suffix('.external')
                        external.write_bytes(alternate)
                        # Windows denies writes through existing paths but still permits renames.
                        try:
                            maintenance._swap_link(external, changed)
                        finally:
                            external.unlink(missing_ok=True)
                    else:
                        changed.write_bytes(alternate)
                        os.utime(changed, ns=(current.st_atime_ns, current.st_mtime_ns))

                with patch.object(os, 'link', side_effect=mutate_after_link):
                    outcome = self.service.dedupe(job, execute=True)
                self.assertEqual(outcome['media_ids'], [])
                self.assertTrue(any(item.get('reason') == 'file_changed' for item in outcome['skipped']))
                self.assertFalse(replica.samefile(keeper))
                self.assertEqual(set(replica.parent.iterdir()), {keeper, replica})
                self.assertEqual(changed.read_bytes(), alternate)
                changed.write_bytes(mp4_fixture())

    def test_dedupe_skips_an_occupied_file(self):
        _, keeper = self.add('1', 'alice/1_1.mp4', mp4_fixture())
        _, replica = self.add('2', 'alice/2_1.mp4', mp4_fixture())
        with patch.object(maintenance.shutil, 'which', return_value=None):
            job, _ = self.scan('deep')
        with replica.open('r+b') as external:
            if os.name != 'nt':
                import fcntl
                fcntl.flock(external.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            outcome = self.service.dedupe(job, execute=True)
        self.assertEqual(outcome['media_ids'], [])
        self.assertEqual(outcome['skipped'][0]['reason'], 'file_changed')
        self.assertFalse(keeper.samefile(replica))

    def test_deep_reports_bad_pixel_decode_and_truncated_video_without_ffprobe(self):
        from PIL import Image

        png = png_fixture()
        good, _ = self.add('1', 'alice/1_1.png', png, kind='image')
        # Keep the PNG checksum valid, but break the IDAT payload so verify() alone passes.
        start = png.index(b'IDAT', 16)
        end = start + 4 + int.from_bytes(png[start - 4:start], 'big')
        payload = b'IDAT' + bytes(end - start - 4)
        broken = png[:start] + payload + struct.pack('>I', zlib.crc32(payload)) + png[end + 4:]
        with Image.open(io.BytesIO(broken)) as image:
            image.verify()
        bad, _ = self.add('2', 'alice/2_1.png', broken, kind='image')
        video, _ = self.add('3', 'alice/3_1.mp4', mp4_fixture()[:-2])
        with patch.object(maintenance.shutil, 'which', return_value=None):
            _, report = self.scan('deep')
        anomalies = {item['media_id']: item for item in report['anomalies']}
        self.assertNotIn(good, anomalies)
        self.assertEqual(anomalies[bad]['status'], 'corrupt')
        self.assertEqual(anomalies[video]['status'], 'corrupt')
        self.assertIn('image_decoded', report['validation']['downloads'])
        self.assertIn('video_structure_no_ffprobe', report['validation']['downloads'])

    def test_ffprobe_errors_are_not_counted_as_healthy(self):
        media, _ = self.add('1', 'alice/1_1.mp4', mp4_fixture())
        with (patch.object(maintenance.shutil, 'which', return_value='ffprobe'),
              patch.object(maintenance.subprocess, 'run',
                           return_value=maintenance.subprocess.CompletedProcess([], 0, b'{}', b'Invalid data')) as run):
            _, quick = self.scan('quick')
            run.assert_not_called()
            _, deep = self.scan('deep')
        self.assertEqual(quick['validation']['downloads'], {'quick_structure': 1})
        self.assertIn('-count_frames', run.call_args.args[0])
        self.assertEqual(deep['anomalies'][0]['media_id'], media)
        self.assertEqual(deep['anomalies'][0]['status'], 'corrupt')


if __name__ == '__main__':
    unittest.main()
