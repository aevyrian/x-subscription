import io
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from PIL import Image, features

from xarchive import media_assets as assets
from xarchive.store import Store


class MediaAssetTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        with patch.dict(os.environ, {'XARCHIVE_LEGACY_MEDIA': ''}):
            self.store = Store(self.root / 'data')
        with self.store.connect() as db:
            assets.init_schema(db)
            db.execute("INSERT INTO posts(id,user,url,added) VALUES ('1','test','https://x.com/test/status/1',0)")
        self.service = assets.MediaAssetService(self.store)
        self.addCleanup(self.service.stop)

    def source(self, name, kind='image', *, legacy=False, data=None, size=(18, 12)):
        if legacy and self.store.legacy is None:
            self.store.legacy = self.root / 'legacy'
        root = self.store.legacy if legacy else self.store.downloads
        root.mkdir(exist_ok=True)
        path = root / name
        if data is None:
            Image.new('RGB', size, (240, 10, 5)).save(path)
        else:
            path.write_bytes(data)
        prefix = '@legacy/' if legacy else ''
        with self.store.connect() as db:
            identifier = db.execute("INSERT INTO media(post_id,path,kind,size) VALUES ('1',?,?,?)",
                                    (prefix + name, kind, path.stat().st_size)).lastrowid
        return identifier, path

    def row(self, identifier):
        return self.store.query('SELECT * FROM media WHERE id=?', (identifier,))[0]

    def wait_for(self, condition, timeout=5):
        until = time.monotonic() + timeout
        while not condition():
            if time.monotonic() >= until:
                self.fail('Condition did not become true')
            time.sleep(0.02)

    def test_schema_migrates_twice_preserving_rows_and_partial_indexes(self):
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE media(id INTEGER PRIMARY KEY, size INTEGER NOT NULL)')
            db.execute('INSERT INTO media VALUES (1,42)')
            assets.init_schema(db)
            db.execute("UPDATE media SET width=8, health='ok' WHERE id=1")
            db.execute('INSERT INTO media(id,size) VALUES (2,0)')
            assets.init_schema(db)
            self.assertEqual(db.execute('SELECT id,size,width,health FROM media ORDER BY id').fetchall(),
                             [(1, 42, 8, 'ok'), (2, 0, None, 'unknown')])
            columns = {r[1]: r[2] for r in db.execute('PRAGMA table_info(media)')}
            self.assertEqual(columns, {'id': 'INTEGER', 'size': 'INTEGER', 'width': 'INTEGER', 'height': 'INTEGER',
                                       'duration': 'REAL', 'orientation': 'TEXT', 'file_sig': 'TEXT', 'sha256': 'TEXT',
                                       'health': 'TEXT', 'checked_at': 'REAL', 'probe_error': 'TEXT', 'retry_after': 'REAL'})
            indexes = {r[1]: r[4] for r in db.execute('PRAGMA index_list(media)')}
            self.assertEqual(indexes, {'media_size_valid': 1, 'media_dedupe_hash': 1})

    def test_exif_rotates_thumb_and_records_display_dimensions(self):
        jpeg = io.BytesIO()
        picture = Image.new('RGB', (900, 600), 'red')
        exif = picture.getexif()
        exif[274] = 6
        picture.save(jpeg, format='JPEG', exif=exif)
        identifier, path = self.source('rotated.jpg', data=jpeg.getvalue())
        thumb = self.service.get_thumbnail(identifier)
        with Image.open(thumb) as result:
            self.assertEqual((result.format, result.size), ('WEBP', (600, 900)))
        row = self.row(identifier)
        self.assertEqual((row['width'], row['height'], row['orientation'], row['health']), (600, 900, 'portrait', 'ok'))
        self.assertEqual(row['file_sig'], assets.file_signature(path))
        self.assertGreater(row['checked_at'], 0)

    def test_png_preserves_transparency_without_upscaling(self):
        png = io.BytesIO()
        picture = Image.new('RGBA', (19, 19), (13, 40, 200, 0))
        picture.putpixel((4, 4), (13, 40, 200, 173))
        picture.save(png, format='PNG')
        identifier, _ = self.source('alpha.png', data=png.getvalue())
        with Image.open(self.service.get_thumbnail(identifier)) as result:
            self.assertEqual((result.format, result.size, result.mode), ('WEBP', (19, 19), 'RGBA'))
            self.assertEqual((result.getpixel((0, 0))[3], result.getpixel((4, 4))[3]), (0, 173))
        self.assertEqual(self.row(identifier)['orientation'], 'square')

    def test_wide_image_respects_640_pixel_limit(self):
        identifier, _ = self.source('wide.png', size=(1280, 640))
        with Image.open(self.service.get_thumbnail(identifier)) as result:
            self.assertEqual(result.size, (640, 320))
        row = self.row(identifier)
        self.assertEqual((row['width'], row['height'], row['orientation']), (1280, 640, 'landscape'))

    def test_animated_gif_uses_first_frame(self):
        gif = io.BytesIO()
        Image.new('RGB', (20, 12), 'red').save(gif, format='GIF', save_all=True,
                                               append_images=[Image.new('RGB', (20, 12), 'blue')], duration=70, loop=0)
        identifier, _ = self.source('animated.gif', data=gif.getvalue())
        with Image.open(self.service.get_thumbnail(identifier)) as result:
            self.assertEqual(result.n_frames, 1)
            red, _, blue = result.getpixel((5, 5))
            self.assertGreater(red, 200)
            self.assertLess(blue, 35)

    def test_equal_size_and_mtime_replacement_invalidates_identity_cache_and_hash(self):
        identifier, path = self.source('photo.bmp')
        first = self.service.get_thumbnail(identifier)
        previous = path.stat()
        old_sig = assets.file_signature(path)
        self.store.execute("UPDATE media SET sha256='obsolete' WHERE id=?", (identifier,))
        replacement = path.with_name('replacement.bmp')
        Image.new('RGB', (18, 12), 'blue').save(replacement)
        os.utime(replacement, ns=(previous.st_atime_ns, previous.st_mtime_ns))
        os.replace(replacement, path)
        self.assertEqual((path.stat().st_size, path.stat().st_mtime_ns), (previous.st_size, previous.st_mtime_ns))
        self.assertNotEqual(assets.file_signature(path), old_sig)
        second = self.service.get_thumbnail(identifier)
        self.assertNotEqual(second, first)
        self.assertNotEqual(self.service.decorate_media_item(self.row(identifier))['thumb_url'],
                            assets.decorate_media_item(
                                {'id': identifier, 'kind': 'image', 'path': path.name, 'file_sig': old_sig})['thumb_url'])
        with Image.open(second) as result:
            self.assertGreater(result.getpixel((5, 5))[2], 200)
        self.assertIsNone(self.row(identifier)['sha256'])

    @unittest.skipUnless(os.name == 'nt', 'Requires Windows file timestamps')
    def test_windows_in_place_overwrite_with_preserved_mtime_regenerates_thumb(self):
        identifier, path = self.source('in-place.bmp')
        first = self.service.get_thumbnail(identifier)
        previous = path.stat()
        old_sig = assets.file_signature(path)
        with Image.open(first) as result:
            self.assertGreater(result.getpixel((5, 5))[0], 200)

        with path.open('r+b') as stream:
            Image.new('RGB', (18, 12), 'blue').save(stream, format='BMP')
        os.utime(path, ns=(previous.st_atime_ns, previous.st_mtime_ns))
        current = path.stat()
        self.assertEqual((current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns),
                         (previous.st_dev, previous.st_ino, previous.st_size, previous.st_mtime_ns))
        self.assertNotEqual(assets.file_signature(path), old_sig)
        second = self.service.get_thumbnail(identifier)
        self.assertNotEqual(second, first)
        with Image.open(second) as result:
            self.assertGreater(result.getpixel((5, 5))[2], 200)

    @unittest.skipUnless(os.name == 'nt', 'Requires Windows file timestamps')
    def test_windows_signature_detects_rapid_overwrites_while_another_handle_is_open(self):
        path = self.root / 'rapid.bin'
        path.write_bytes(bytes(4))
        previous = path.stat()
        with path.open('rb'):
            signature = assets.file_signature(path)
            for revision in range(1, 129):
                with path.open('r+b') as stream:
                    stream.write(revision.to_bytes(4, 'little'))
                os.utime(path, ns=(previous.st_atime_ns, previous.st_mtime_ns))
                updated = assets.file_signature(path)
                self.assertNotEqual(updated, signature, f'Overwrite {revision} reused the previous signature')
                signature = updated

    @unittest.skipUnless(os.name == 'nt', 'Requires Windows file timestamps')
    def test_windows_signature_stays_stable_in_a_fresh_process_after_change_settles(self):
        path = self.root / 'settled.bin'
        path.write_bytes(b'unchanged')
        now = time.time_ns()
        with patch.object(assets.time, 'time_ns', return_value=now):
            recent = assets.file_signature(path)
        script = ('import sys\nfrom unittest.mock import patch\nfrom xarchive import media_assets as assets\n'
                  'with patch.object(assets.time, "time_ns", return_value=int(sys.argv[2])):\n'
                  '    print(assets.file_signature(sys.argv[1]))')
        result = subprocess.check_output([sys.executable, '-B', '-c', script, str(path),
                                          str(now + 1_000_000_000)], text=True, timeout=30)
        self.assertEqual(result.strip(), recent)

    @unittest.skipUnless(os.name == 'nt', 'Requires Windows signature fallback')
    def test_windows_signature_without_change_token_detects_middle_block_overwrite(self):
        path = self.root / 'middle.bin'
        with path.open('wb') as stream:
            stream.truncate(4 * 1024 ** 2)
        previous = path.stat()
        with patch.object(assets, '_windows_change_token', return_value=None):
            old_sig = assets.file_signature(path)
            with path.open('r+b') as stream:
                stream.seek(previous.st_size // 2)
                stream.write(b'changed')
            os.utime(path, ns=(previous.st_atime_ns, previous.st_mtime_ns))
            current = path.stat()
            self.assertEqual((current.st_size, current.st_mtime_ns), (previous.st_size, previous.st_mtime_ns))
            new_sig = assets.file_signature(path)
            self.assertNotEqual(new_sig, old_sig)
            self.assertEqual(assets.file_signature(path), new_sig)

    def test_same_signature_is_single_flight(self):
        identifier, _ = self.source('shared.png')
        real_open = Image.open
        entered, release = threading.Event(), threading.Event()
        barrier = threading.Barrier(6)

        def slow_open(*args, **kwargs):
            entered.set()
            if not release.wait(3):
                raise TimeoutError('test did not release decoder')
            return real_open(*args, **kwargs)

        def request():
            barrier.wait(3)
            return self.service.get_thumbnail(identifier)

        with ThreadPoolExecutor(6) as pool, patch.object(Image, 'open', side_effect=slow_open) as decode:
            pending = [pool.submit(request) for _ in range(6)]
            try:
                self.assertTrue(entered.wait(2))
            finally:
                release.set()
            results = [future.result(timeout=4) for future in pending]
            self.assertEqual(decode.call_count, 1)
        self.assertTrue(results[0].is_file())
        self.assertEqual(results, [results[0]] * 6)

    def test_foreground_slot_timeout_has_retry_after_and_background_yields(self):
        first, _ = self.source('foreground.png')
        second, _ = self.source('waiting.png')
        service = assets.MediaAssetService(self.store, slots=1, slot_timeout=0.04)
        self.addCleanup(service.stop)
        real_open = Image.open
        entered, release = threading.Event(), threading.Event()

        def slow_open(*args, **kwargs):
            entered.set()
            if not release.wait(3):
                raise TimeoutError('test did not release decoder')
            return real_open(*args, **kwargs)

        with ThreadPoolExecutor(1) as pool, patch.object(Image, 'open', side_effect=slow_open) as decoder:
            pending = pool.submit(service.get_thumbnail, first)
            try:
                self.assertTrue(entered.wait(2))
                service.start()
                with self.assertRaises(assets.ThumbBusyError) as error:
                    service.get_thumbnail(second)
                self.assertEqual(error.exception.retry_after, 2)
                self.assertEqual(decoder.call_count, 1)
                service.stop()
                self.assertEqual(self.row(second)['health'], 'unknown')
            finally:
                release.set()
            self.assertTrue(pending.result(timeout=4).is_file())

    def test_corrupt_negative_cache_recovers_immediately_after_replacement(self):
        identifier, path = self.source('broken.png', data=b'Not an image')
        with patch.object(Image, 'open', wraps=Image.open) as decode:
            self.assertIsNone(self.service.get_thumbnail(identifier))
            self.assertIsNone(self.service.get_thumbnail(identifier))
            self.assertEqual(decode.call_count, 1)
            row = self.row(identifier)
            self.assertEqual(row['health'], 'corrupt')
            self.assertGreater(row['retry_after'], time.time())
            Image.new('RGB', (15, 20), 'blue').save(path)
            self.assertTrue(self.service.get_thumbnail(identifier).is_file())
            self.assertEqual(decode.call_count, 2)
        self.assertEqual(self.row(identifier)['health'], 'ok')
        self.assertIsNone(self.row(identifier)['retry_after'])

    def test_database_contention_does_not_leave_partial_preview(self):
        identifier, _ = self.source('broken-when-busy.png', data=b'Not an image')
        with self.store.connect() as writer:
            writer.execute('BEGIN IMMEDIATE')
            with self.assertRaises(assets.ThumbBusyError):
                self.service.get_thumbnail(identifier)
        self.assertEqual(list((self.store.config / 'thumbs').rglob('*.part')), [])
        self.assertEqual(self.row(identifier)['health'], 'unknown')

    def test_purge_after_deleting_a_media_in_flight_leaves_no_preview(self):
        identifier, _ = self.source('deleted-while-decoding.png')
        real_open = Image.open
        entered, release = threading.Event(), threading.Event()

        def slow_open(*args, **kwargs):
            entered.set()
            if not release.wait(3):
                raise TimeoutError('test did not release decoder')
            return real_open(*args, **kwargs)

        with ThreadPoolExecutor(1) as pool, patch.object(Image, 'open', side_effect=slow_open):
            pending = pool.submit(self.service.get_thumbnail, identifier)
            try:
                self.assertTrue(entered.wait(2))
                self.store.execute('DELETE FROM media WHERE id=?', (identifier,))
                self.service.purge_media_thumbs([identifier])
            finally:
                release.set()
            self.assertIsNone(pending.result(timeout=4))
        self.assertEqual(list((self.store.config / 'thumbs').rglob('*.*')), [])

    def test_missing_video_tools_and_webp_do_not_mark_corrupt(self):
        video, _ = self.source('film.mp4', 'video', data=b'mock for missing executables')
        picture, _ = self.source('available.png')
        with patch.object(assets.shutil, 'which', return_value=None), patch.object(features, 'check', return_value=False):
            self.assertEqual(assets.capabilities(), {'webp': False, 'ffprobe': False, 'ffmpeg': False})
            self.assertNotIn('poster_url', assets.decorate_media_item(self.row(video)))
            self.assertNotIn('thumb_url', assets.decorate_media_item(self.row(picture)))
            self.assertIsNone(self.service.get_thumbnail(video))
            self.assertIsNone(self.service.get_thumbnail(picture))
        self.assertEqual(self.row(video)['health'], 'unknown')
        self.assertNotEqual(self.row(picture)['health'], 'corrupt')

    def test_image_preview_requires_supported_suffix_and_decoder(self):
        def check(name):
            return name in ('webp', 'zlib')

        with patch.object(features, 'check', side_effect=check):
            for suffix in ('avif', 'jpg', 'unknown'):
                with self.subTest(suffix=suffix):
                    identifier, _ = self.source(f'picture.{suffix}', data=b'not a decodable image')
                    self.assertNotIn('thumb_url', assets.decorate_media_item(self.row(identifier)))
                    self.assertIsNone(self.service.get_thumbnail(identifier))
            self.assertIn('thumb_url', assets.decorate_media_item(
                {'id': 4, 'kind': 'image', 'path': 'picture.PNG'}))
        with patch.object(assets, 'Image', None):
            self.assertNotIn('thumb_url', assets.decorate_media_item(
                {'id': 4, 'kind': 'image', 'path': 'picture.PNG'}))

    def test_verified_cached_image_is_offered_without_webp_but_not_after_source_or_cache_changes(self):
        identifier, source = self.source('cached.png')
        thumb = self.service.get_thumbnail(identifier)
        with patch.object(features, 'check', return_value=False):
            self.assertIn('thumb_url', self.service.decorate_media_item(self.row(identifier)))
            self.assertEqual(self.service.get_thumbnail(identifier), thumb)
            old_bytes = source.read_bytes()
            source.write_bytes(old_bytes + b'changed')
            self.assertNotIn('thumb_url', self.service.decorate_media_item(self.row(identifier)))
        thumb.unlink()
        with patch.object(features, 'check', return_value=False):
            self.assertNotIn('thumb_url', self.service.decorate_media_item(self.row(identifier)))

    def test_uncached_video_requires_ffprobe_and_webp_encoder(self):
        item = {'id': 1, 'kind': 'video', 'path': 'movie.mp4'}
        for tools, encoders, expected in (
            ({'ffmpeg': 'ffmpeg'}, b' V....D libwebp', False),
            ({'ffmpeg': 'ffmpeg', 'ffprobe': 'ffprobe'}, b' V....D libx264', False),
            ({'ffmpeg': 'ffmpeg', 'ffprobe': 'ffprobe'}, b' V....D libwebp', True),
        ):
            with self.subTest(tools=tools, encoders=encoders), \
                    patch.dict(os.environ, {'PATH': str((tools, encoders))}), \
                    patch.object(assets.shutil, 'which', side_effect=tools.get), \
                    patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, stdout=encoders)):
                self.assertEqual('poster_url' in assets.decorate_media_item(item), expected)
                self.assertNotIn('poster_url', assets.decorate_media_item({**item, 'path': 'movie.avi'}))

    @staticmethod
    def fake_probe():
        return {'streams': [{'index': 0, 'width': 20, 'height': 20, 'disposition': {'default': 0}},
                            {'index': 2, 'width': 320, 'height': 240, 'sample_aspect_ratio': '2:1',
                             'duration': 'NaN', 'disposition': {'default': 1}, 'side_data_list': [{'rotation': -90}]}],
                'format': {'duration': '6.25'}}

    def test_video_probe_honors_display_rotation_main_stream_and_finite_duration(self):
        identifier, source = self.source('rotated.mp4', 'video', data=b'mock video')

        def run(command, **options):
            self.assertIn(str(source), command)
            self.assertEqual(command[command.index('-protocol_whitelist') + 1], 'file')
            self.assertLessEqual(options['timeout'], 12)
            if command[0] == 'ffprobe':
                return subprocess.CompletedProcess(command, 0, stdout=json.dumps(self.fake_probe()).encode())
            self.assertEqual(command[command.index('-map') + 1], '0:2')
            self.assertEqual(command[command.index('-frames:v') + 1], '1')
            Image.new('RGB', (240, 640), 'green').save(command[-1], format='WEBP')
            return subprocess.CompletedProcess(command, 0)

        with patch.object(assets.shutil, 'which', side_effect=lambda command: command), patch.object(subprocess, 'run', side_effect=run):
            with Image.open(self.service.get_thumbnail(identifier)) as result:
                self.assertEqual((result.format, result.size), ('WEBP', (240, 640)))
        row = self.row(identifier)
        self.assertEqual((row['width'], row['height'], row['orientation'], row['duration'], row['health']),
                         (240, 640, 'portrait', 6.25, 'ok'))
        self.assertRegex(self.service.decorate_media_item(row)['poster_url'], rf'^/api/v1/media/{identifier}/thumb\?v=[0-9a-f]+$')

    def test_ffprobe_without_ffmpeg_still_records_video_metadata(self):
        identifier, _ = self.source('probe.mp4', 'video', data=b'mock video')
        with patch.object(assets.shutil, 'which', side_effect=lambda command: 'ffprobe' if command == 'ffprobe' else None), \
                patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess(
                    ['ffprobe'], 0, stdout=json.dumps(self.fake_probe()).encode())) as run:
            self.assertIsNone(self.service.get_thumbnail(identifier))
        self.assertEqual(run.call_count, 1)
        self.assertEqual((self.row(identifier)['duration'], self.row(identifier)['health']), (6.25, 'ok'))

    def test_foreground_preview_does_not_wait_for_a_running_background_probe(self):
        video, _ = self.source('slow-probe.mp4', 'video', data=b'mock video')
        picture, _ = self.source('front.png')
        service = assets.MediaAssetService(self.store, slots=1, slot_timeout=0.04)
        self.addCleanup(service.stop)
        entered, release = threading.Event(), threading.Event()

        def probe(command, **options):
            entered.set()
            if not release.wait(3):
                raise AssertionError('test did not release ffprobe')
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps(self.fake_probe()).encode())

        with patch.object(assets.shutil, 'which', return_value='ffprobe'), patch.object(subprocess, 'run', side_effect=probe):
            service.start()
            try:
                self.assertTrue(entered.wait(2))
                self.assertTrue(service.get_thumbnail(picture).is_file())
            finally:
                release.set()
                self.assertTrue(service.stop())
        self.assertFalse(any(service.cache.rglob(f'{video}-*.webp')))

    def test_purge_only_removes_matching_media_and_prune_applies_budget_and_versions(self):
        first, source = self.source('first.png')
        other, _ = self.source('other.png')
        old = self.service.get_thumbnail(first)
        keep = self.service.get_thumbnail(other)
        Image.new('RGB', (30, 20), 'blue').save(source)
        new = self.service.get_thumbnail(first)
        os.utime(old, (time.time() + 60, time.time() + 60))
        self.assertEqual(self.service.prune_cache(), 1)
        self.assertFalse(old.exists())
        self.assertTrue(new.is_file())
        self.store.execute('DELETE FROM media WHERE id=?', (first,))
        self.assertEqual(self.service.purge_media_thumbs([first]), 1)
        self.assertFalse(new.exists())
        self.assertTrue(keep.is_file())
        self.assertEqual(self.service.prune_cache(max_bytes=0), 1)
        self.assertFalse(keep.exists())

    def test_cache_hit_updates_lru_without_touching_mtime(self):
        first, _ = self.source('older.png')
        second, _ = self.source('newer.png')
        older = self.service.get_thumbnail(first)
        now = time.time_ns()
        old = now - 125_000_000_000
        os.utime(older, ns=(old, old))
        newer = self.service.get_thumbnail(second)
        self.assertGreater(newer.stat().st_mtime_ns, older.stat().st_mtime_ns)
        for _ in range(2):
            self.assertEqual(self.service.get_thumbnail(first), older)
            self.assertEqual(older.stat().st_mtime_ns, old)
        self.assertEqual(self.service.prune_cache(max_bytes=older.stat().st_size), 1)
        self.assertTrue(older.is_file())
        self.assertFalse(newer.exists())

    def test_legacy_media_are_read_only_and_never_a_cache_location(self):
        identifier, source = self.source('legacy.png', legacy=True)
        original = source.read_bytes()
        source.chmod(stat.S_IREAD)
        self.addCleanup(source.chmod, stat.S_IREAD | stat.S_IWRITE)
        thumb = self.service.get_thumbnail(identifier)
        self.assertTrue(thumb.is_relative_to(self.store.config / 'thumbs' / 'v1'))
        self.assertEqual(list(self.store.legacy.iterdir()), [source])
        self.assertEqual(source.read_bytes(), original)
        self.assertNotEqual(assets.file_signature(source, legacy=True), assets.file_signature(source))
        self.store.legacy = self.store.config
        fresh, _ = self.source('cache-blocked.png')
        self.assertIsNone(self.service.get_thumbnail(fresh))
        self.assertEqual(self.service.prune_cache(max_bytes=0), 0)
        self.assertTrue(thumb.is_file())

    def test_backfill_uses_multiple_batches_without_creating_thumbs_and_stops(self):
        ids = [self.source(f'pending-{i}.png', size=(19, 24))[0] for i in range(34)]
        self.service.start()
        self.service.start()
        self.wait_for(lambda: self.row(ids[-1])['health'] == 'ok')
        self.service.stop()
        row = self.row(ids[0])
        self.assertEqual((row['width'], row['height'], row['orientation']), (19, 24, 'portrait'))
        self.assertFalse((self.store.config / 'thumbs').exists())
        self.assertFalse(any(t.is_alive() and t.name == 'xarchive-media-backfill' for t in threading.enumerate()))

    def test_decoration_does_not_expose_internal_fields(self):
        item = {'id': 49, 'kind': 'image', 'path': 'photo.png', 'url': '/api/v1/media/49',
                'file_sig': 'identifying', 'size': 15,
                'width': 25, 'height': 0, 'duration': float('inf'), 'orientation': 'invalid',
                'sha256': 'hash', 'probe_error': 'details', 'health': 'corrupt', 'checked_at': 1, 'retry_after': 9}
        result = assets.decorate_media_item(item)
        self.assertRegex(result.pop('thumb_url'), r'^/api/v1/media/49/thumb\?v=[0-9a-f]+$')
        self.assertEqual(result, {'id': 49, 'kind': 'image', 'path': 'photo.png', 'url': '/api/v1/media/49', 'size': 15,
                                  'width': 25, 'height': None, 'duration': None, 'orientation': None})
        self.assertIn('sha256', item)
        self.assertIsNone(assets.compute_orientation(0, 42))


if __name__ == '__main__':
    unittest.main()
