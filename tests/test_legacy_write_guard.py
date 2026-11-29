import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from xarchive.engine import Engine
from xarchive.store import Store
from xarchive.worker import DownloadError


class LegacyWriteGuardTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.store = Store(self.root / 'data')
        self.store.set_setting('x_cookies', {'auth_token': 'test-only'})
        self.legacy = self.root / 'old'
        self.store.legacy = self.legacy
        self.old_folder = self.legacy / 'example'
        self.old_folder.mkdir(parents=True)
        (self.old_folder / '123.json').write_bytes(b'{"tweet_id":123,"content":"old metadata"}')
        (self.old_folder / '123_1.jpg').write_bytes(b'old media')
        self.requests = []
        requests = self.requests

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                self.send_response(200)
                self.send_header('Content-Type', 'image/jpeg')
                self.end_headers()
                self.wfile.write(b'local media fixture')

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.task, _ = self.store.submit('https://x.com/example/status/123', source='maintenance_repair')
        self.task['url'] = f'http://127.0.0.1:{server.server_port}/sample.jpg'
        self.engine = Engine(self.store)

    def settings(self, *, repair=True):
        settings = self.engine.config(self.task)
        settings['extractor'].update(keywords={'tweet_id': 123, 'num': 1, 'content': 'new metadata'},
                                     **{'xarchive-repair': repair})
        return settings

    def run_child(self, settings):
        config_file = self.root / 'job.json'
        config_file.write_text(json.dumps(settings), encoding='utf-8')
        args = ['--smart', str(config_file)] if '_xarchive' in settings else [
            '--config-ignore', '-c', str(config_file), '--no-input', '--no-colors', '--windows-filenames', self.task['url'],
        ]
        return subprocess.run(
            [sys.executable, '-m', 'xarchive.gallery_runner', *args],
            env={**os.environ, 'XARCHIVE_LEGACY_MEDIA': str(self.store.legacy)},
            capture_output=True, text=True, encoding='utf-8', timeout=10,
        )

    def old_snapshot(self):
        return {path.relative_to(self.legacy).as_posix(): (path.read_bytes(), path.stat().st_mtime_ns)
                for path in self.legacy.rglob('*') if path.is_file()}

    def assert_child_blocked(self, settings, *, before=None):
        if before is None:
            before = self.old_snapshot()
        result = self.run_child(settings)
        self.assertEqual(self.old_snapshot(), before)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('"type": "unsafe_path"', result.stdout)
        self.assertEqual(self.requests, [])

    def directory_link(self, link, target):
        if os.name == 'nt':
            result = subprocess.run(['cmd.exe', '/d', '/c', 'mklink', '/J', str(link), str(target)],
                                    capture_output=True, timeout=5)
            if result.returncode:
                self.skipTest('无法创建测试目录联接')
        else:
            link.symlink_to(target, target_is_directory=True)

    def test_engine_rejects_each_root_overlap_before_creating_job_snapshot(self):
        for legacy in (self.store.downloads, self.store.downloads.parent, self.store.downloads / 'old'):
            with self.subTest(legacy=legacy):
                self.store.legacy = legacy
                with patch('xarchive.engine.tempfile.mkstemp') as snapshot, \
                        patch('xarchive.engine.subprocess.Popen') as spawn:
                    with self.assertRaisesRegex(DownloadError, '旧库'):
                        self.engine(self.task, lambda: False, lambda _: None)
                snapshot.assert_not_called()
                spawn.assert_not_called()

    def test_child_blocks_post_hook_and_media_when_roots_overlap(self):
        self.store.downloads = self.legacy
        self.assert_child_blocked(self.settings())

    def test_child_blocks_post_hook_and_media_through_account_directory_link(self):
        self.directory_link(self.store.downloads / 'example', self.old_folder)
        self.assert_child_blocked(self.settings())

    def test_smart_child_blocks_account_directory_link(self):
        self.directory_link(self.store.downloads / 'example', self.old_folder)
        self.store.execute("UPDATE tasks SET status='running',task_kind='incremental' WHERE id=?", (self.task['id'],))
        settings = self.settings()
        settings['_xarchive'] = {'root': str(self.store.root), 'task_id': self.task['id'],
                                 'generation': self.task['generation']}
        self.assert_child_blocked(settings)

    def test_child_blocks_download_root_link_to_old_library(self):
        self.store.downloads.rmdir()
        self.directory_link(self.store.downloads, self.legacy)
        self.assert_child_blocked(self.settings())

    def test_child_blocks_dot_dot_and_link_escape_outside_downloads(self):
        outside = self.store.root / 'outside'
        outside.mkdir()
        settings = self.settings(repair=False)
        settings['extractor']['directory'] = ['..', 'outside']
        self.assert_child_blocked(settings)
        self.directory_link(self.store.downloads / 'example', outside)
        self.assert_child_blocked(self.settings(repair=False))
        self.assertEqual(list(outside.iterdir()), [])

    def test_post_hook_does_not_open_partial_file_linked_to_old_metadata(self):
        folder = self.store.downloads / 'example'
        folder.mkdir()
        pending = folder / '123.json.part'
        os.link(self.old_folder / '123.json', pending)
        self.assert_child_blocked(self.settings())
        self.assertTrue(pending.exists())
        self.assertFalse((folder / '123.json').exists())

    def test_engine_reports_post_hook_guard_error_without_writing_into_old_library(self):
        settings = self.settings()
        settings['extractor']['postprocessors'][0]['directory'] = str(self.old_folder)
        before = self.old_snapshot()
        with patch.object(self.engine, 'config', return_value=settings):
            with self.assertRaisesRegex(DownloadError, '旧库'):
                self.engine(self.task, lambda: False, lambda _: None)
        self.assertEqual(self.old_snapshot(), before)
        self.assertFalse((self.store.downloads / 'example').exists())

    def test_media_writer_does_not_open_partial_file_linked_to_old_media(self):
        folder = self.store.downloads / 'example'
        folder.mkdir()
        pending = folder / '123_1.jpg.part'
        os.link(self.old_folder / '123_1.jpg', pending)
        self.assert_child_blocked(self.settings(repair=False))
        self.assertTrue(pending.exists())
        self.assertFalse((folder / '123_1.jpg').exists())

    def test_safe_repair_writes_metadata_and_media_only_under_downloads(self):
        before = self.old_snapshot()
        with patch.object(self.engine, 'config', return_value=self.settings()):
            self.engine(self.task, lambda: False, lambda _: None)
        folder = self.store.downloads / 'example'
        self.assertEqual(json.loads((folder / '123.json').read_text(encoding='utf-8'))['content'], 'new metadata')
        self.assertEqual((folder / '123_1.jpg').read_bytes(), b'local media fixture')
        self.assertEqual({path.name for path in folder.iterdir()}, {'123.json', '123_1.jpg'})
        self.assertEqual(self.old_snapshot(), before)


if __name__ == '__main__':
    unittest.main()
