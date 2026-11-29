"""Versioned, disposable media previews and best-effort metadata probing."""

import hashlib
import json
import logging
import math
import os
import re
import shutil
import sqlite3
import stat
import struct
import subprocess
import tempfile
import threading
import time
from concurrent.futures import Future
from functools import lru_cache
from pathlib import Path

try:
    from PIL import Image, ImageOps, UnidentifiedImageError, features
except ImportError:
    Image = ImageOps = features = None


_LOG = logging.getLogger(__name__)
_COLUMNS = {
    'width': 'INTEGER', 'height': 'INTEGER', 'duration': 'REAL', 'orientation': 'TEXT',
    'file_sig': 'TEXT', 'sha256': 'TEXT', 'health': "TEXT NOT NULL DEFAULT 'unknown'",
    'checked_at': 'REAL', 'probe_error': 'TEXT', 'retry_after': 'REAL',
}
_INTERNAL = _COLUMNS.keys() - {'width', 'height', 'duration', 'orientation'}
_SELECT = 'id,path,kind,size,file_sig,health,retry_after'
_THUMB_NAME = re.compile(r'([0-9]{1,19})-([a-f0-9]{16})\.webp')
_IMAGE_FORMATS = {
    '.jpg': 'jpg', '.jpeg': 'jpg', '.png': 'zlib', '.webp': 'webp', '.avif': 'avif',
    '.gif': None, '.bmp': None,
}
_VIDEO_FORMATS = {'.mp4': 'mov', '.mov': 'mov', '.webm': 'matroska'}
_PREVIEW_FORMATS = {'image': _IMAGE_FORMATS, 'video': _VIDEO_FORMATS}
_BATCH = 32
_WINDOWS_EPOCH_TICKS = 116444736000000000
_WINDOWS_CHANGE_SETTLE_NS = 250_000_000


class ThumbBusyError(RuntimeError):
    def __init__(self, retry_after=2):
        super().__init__('Thumbnail service is busy')
        self.retry_after = retry_after


class _Unavailable(Exception):
    pass


class _BadImage(Exception):
    pass


def init_schema(db):
    """Extend the existing media table in the caller's migration transaction."""
    columns = {row[1] for row in db.execute('PRAGMA table_info(media)')}
    for name, spec in _COLUMNS.items():
        if name not in columns:
            db.execute(f'ALTER TABLE media ADD COLUMN {name} {spec}')
    db.execute('CREATE INDEX IF NOT EXISTS media_size_valid ON media(size) WHERE size>0')
    db.execute('CREATE INDEX IF NOT EXISTS media_dedupe_hash ON media(size,sha256) WHERE sha256 IS NOT NULL')


@lru_cache(maxsize=1)
def _windows_file_api():
    try:
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL('kernel32')
        open_file = kernel.CreateFileW
        query = kernel.GetFileInformationByHandleEx
        ioctl = kernel.DeviceIoControl
        close_file = kernel.CloseHandle
    except (ImportError, AttributeError, OSError):
        return None

    class FileBasicInfo(ctypes.Structure):
        _fields_ = [('creation_time', ctypes.c_int64), ('last_access_time', ctypes.c_int64),
                    ('last_write_time', ctypes.c_int64), ('change_time', ctypes.c_int64),
                    ('attributes', wintypes.DWORD)]

    open_file.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                          wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    open_file.restype = wintypes.HANDLE
    query.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.POINTER(FileBasicInfo), wintypes.DWORD)
    query.restype = wintypes.BOOL
    ioctl.argtypes = (wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
                      ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p)
    ioctl.restype = wintypes.BOOL
    close_file.argtypes = (wintypes.HANDLE,)
    close_file.restype = wintypes.BOOL
    invalid_handle = wintypes.HANDLE(-1).value
    versions = (wintypes.WORD * 2)(2, 3)
    usn_offsets = {2: 24, 3: 40}

    def change_token(path):
        # FILE_READ_ATTRIBUTES, share read/write/delete, OPEN_EXISTING.
        handle = open_file(os.fsdecode(path), 0x80, 0x7, None, 3, 0, None)
        if handle in (None, invalid_handle):
            return None
        try:
            info = FileBasicInfo()
            if not query(handle, 0, ctypes.byref(info), ctypes.sizeof(info)) or info.change_time <= 0:
                return None
            # ChangeTime can repeat within the same clock tick. Read the file's journal USN as well.
            record = ctypes.create_string_buffer(1024)
            length = wintypes.DWORD()
            if not ioctl(handle, 0x900EB, versions, ctypes.sizeof(versions), record, len(record),
                         ctypes.byref(length), None) or length.value < 8:  # FSCTL_READ_FILE_USN_DATA
                return None
            major, = struct.unpack_from('<H', record, 4)
            offset = usn_offsets.get(major)
            if offset is not None and length.value >= offset + 8:
                usn, = struct.unpack_from('<q', record, offset)
                if usn > 0:
                    return info.change_time, usn
        finally:
            close_file(handle)

    return change_token


def _windows_change_token(path):
    query = _windows_file_api()
    return query(path) if query is not None else None


def _digest_file(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _windows_change_is_recent(change_time):
    return time.time_ns() - (change_time - _WINDOWS_EPOCH_TICKS) * 100 < _WINDOWS_CHANGE_SETTLE_NS


@lru_cache(maxsize=256)
def _stable_windows_digest(path, _signature, _change_token):
    return _digest_file(path)


def file_signature(path, legacy=False):
    info = os.stat(path)
    source = 'legacy' if legacy else 'native'
    signature = f'{source}:{info.st_dev}:{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}'
    if os.name != 'nt' or not stat.S_ISREG(info.st_mode):
        return signature
    token = _windows_change_token(path)
    if token is not None and not _windows_change_is_recent(token[0]):
        digest = _stable_windows_digest(os.fspath(path), signature, token)
    else:
        # An open handle can coalesce USNs within one tick. Sampling can miss edits in the middle.
        digest = _digest_file(path)
    return f'{signature}:win-sha256:{digest}'


def _dimension(value):
    return value if type(value) is int and value > 0 else None


def _positive(value):
    if type(value) is bool:
        return None
    try:
        value = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return value if math.isfinite(value) and value > 0 else None


def compute_orientation(width, height):
    if _dimension(width) is None or _dimension(height) is None:
        return None
    return 'landscape' if width > height else 'portrait' if height > width else 'square'


def _webp():
    return Image is not None and ImageOps is not None and bool(features and features.check('webp'))


def capabilities():
    return {'webp': _webp(), 'ffprobe': bool(shutil.which('ffprobe')), 'ffmpeg': bool(shutil.which('ffmpeg'))}


def _image_decoder_available(suffix):
    feature = _IMAGE_FORMATS.get(suffix)
    return Image is not None and suffix in _IMAGE_FORMATS and (feature is None or features.check(feature))


@lru_cache(maxsize=8)
def _video_preview_available(_path, _pathext, _interval):
    # Cache executable lookup and the encoder check across all rows on a feed page.
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg or not shutil.which('ffprobe'):
        return False
    try:
        result = subprocess.run([ffmpeg, '-hide_banner', '-encoders'], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2, check=True)
    except (OSError, subprocess.SubprocessError):
        return False
    return any(line.split()[1:2] == [b'libwebp'] for line in result.stdout.splitlines())


def _version(value):
    return hashlib.sha256(str(value).encode()).hexdigest()[:16]


def decorate_media_item(item, *, has_cached_thumb=None):
    """Add previews without touching media storage unless a cache lookup is supplied."""
    result = dict(item)
    sig = result.get('file_sig')
    for key in _INTERNAL:
        result.pop(key, None)
    result['width'] = _dimension(result.get('width'))
    result['height'] = _dimension(result.get('height'))
    result['duration'] = _positive(result.get('duration'))
    result['orientation'] = compute_orientation(result['width'], result['height'])
    identifier, kind = result.get('id'), result.get('kind')
    suffix = Path(result.get('path') or '').suffix.lower()
    if type(identifier) is int and 0 < identifier < 2 ** 63 and suffix in _PREVIEW_FORMATS.get(kind, ()):
        if kind == 'video':
            available = _video_preview_available(os.environ.get('PATH'), os.environ.get('PATHEXT'),
                                                 int(time.monotonic() // 30))
        else:
            available = _webp() and _image_decoder_available(suffix)
        if available or (sig and has_cached_thumb is not None and has_cached_thumb(item)):
            key = 'poster_url' if kind == 'video' else 'thumb_url'
            result[key] = f'/api/v1/media/{identifier}/thumb' + (f'?v={_version(sig)}' if sig else '')
    return result


def _image_metadata(path, output):
    if not _image_decoder_available(path.suffix.lower()):
        raise _Unavailable
    with path.open('rb') as stream:
        try:
            with Image.open(stream) as source:
                if output is None:
                    width, height = source.size
                    if source.getexif().get(274) in (5, 6, 7, 8):
                        width, height = height, width
                    return width, height, None, None
                image = ImageOps.exif_transpose(source)
        except (UnidentifiedImageError, SyntaxError, EOFError) as exc:
            raise _BadImage from exc
        except OSError as exc:
            if exc.errno is None:  # Pillow's decoder errors have no OS errno.
                raise _BadImage from exc
            raise
        except Image.DecompressionBombError as exc:
            raise _Unavailable from exc
    width, height = image.size
    mode = 'RGBA' if 'A' in image.getbands() or 'transparency' in image.info else 'RGB'
    image = image.convert(mode)
    image.thumbnail((640, 1280), Image.Resampling.LANCZOS)
    image.save(output, 'WEBP', quality=78)
    if output.stat().st_size > 160 * 1024:
        image.save(output, 'WEBP', quality=58)
        if output.stat().st_size > 160 * 1024:
            image.thumbnail((480, 960), Image.Resampling.LANCZOS)
            image.save(output, 'WEBP', quality=58)
    return width, height, None, None


def _video_input(path):
    demuxer = _VIDEO_FORMATS.get(path.suffix.lower())
    if not demuxer:
        raise _Unavailable
    # A filename with a video suffix must not be interpreted as a playlist or a URL.
    return ['-protocol_whitelist', 'file', '-f', demuxer, '-threads', '1', '-i', str(path)]


def _video_metadata(path):
    ffprobe = shutil.which('ffprobe')
    if not ffprobe:
        raise _Unavailable
    command = [ffprobe, '-v', 'error', *_video_input(path), '-select_streams', 'V', '-show_entries',
               'stream=index,width,height,sample_aspect_ratio,duration:stream_disposition=default:'
               'stream_tags=rotate:stream_side_data=rotation:format=duration', '-of', 'json']
    result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=5, check=True)
    try:
        data = json.loads(result.stdout)
        streams = data['streams']
        stream = next((s for s in streams if s.get('disposition', {}).get('default') == 1), streams[0])
        width, height, index = _dimension(stream['width']), _dimension(stream['height']), stream['index']
        if width is None or height is None or type(index) is not int or index < 0:
            raise ValueError
    except (TypeError, ValueError, KeyError, IndexError, AttributeError) as exc:
        raise _Unavailable from exc
    sar = stream.get('sample_aspect_ratio')
    if isinstance(sar, str):
        left, _, right = sar.partition(':')
        left, right = _positive(left), _positive(right)
        if left and right and 0.001 <= left / right <= 1000:
            width = max(1, round(width * left / right))
    rotation = next((side['rotation'] for side in stream.get('side_data_list', []) if 'rotation' in side),
                    stream.get('tags', {}).get('rotate'))
    try:
        if round(float(rotation)) % 180 == 90:
            width, height = height, width
    except (TypeError, ValueError, OverflowError):
        pass
    duration = _positive(stream.get('duration')) or _positive(data.get('format', {}).get('duration'))
    return width, height, duration, index


def _video_poster(ffmpeg, path, output, metadata):
    width, height, _, index = metadata
    scale = min(1, 640 / width, 1280 / height)
    dimensions = f'{max(1, round(width * scale))}:{max(1, round(height * scale))}'
    command = [ffmpeg, '-v', 'error', '-nostdin', '-y', '-filter_threads', '1', *_video_input(path),
               '-map', f'0:{index}', '-frames:v', '1', '-vf', f'scale={dimensions},setsar=1',
               '-threads', '1', '-c:v', 'libwebp', '-quality', '78', '-f', 'webp', str(output)]
    subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   timeout=12, check=True)
    return output.stat().st_size > 0


def _db_busy(exc):
    return getattr(exc, 'sqlite_errorcode', 0) & 0xff in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)


class MediaAssetService:
    def __init__(self, store, *, slots=2, slot_timeout=2):
        self.store = store
        self.cache = Path(store.config) / 'thumbs' / 'v1'
        self._slots = threading.BoundedSemaphore(slots)
        self._slot_timeout = slot_timeout
        self._state = threading.Lock()
        self._cache_lock = threading.Lock()
        self._access = {}
        self._flights = {}
        self._foreground = 0
        self._stop = threading.Event()
        self._thread = None

    def _safe_cache(self, path):
        try:
            resolved = path.resolve()
            legacy = self.store.legacy
            return resolved == path and (legacy is None or not resolved.is_relative_to(legacy))
        except (OSError, RuntimeError):
            return False

    def _bucket(self, identifier):
        return self.cache / _version(identifier)[:2]

    def _thumb_path(self, identifier, sig):
        return self._bucket(identifier) / f'{identifier}-{_version(sig)}.webp'

    def decorate_media_item(self, item):
        return decorate_media_item(item, has_cached_thumb=self._has_cached_thumb)

    def _has_cached_thumb(self, item):
        thumb = self._thumb_path(item['id'], item['file_sig'])
        return (self._safe_cache(thumb.parent) and self._cached(thumb, track_access=False)
                and self._source(item)[1] == item['file_sig'])

    def _row(self, identifier):
        rows = self.store.query(f'SELECT {_SELECT} FROM media WHERE id=? AND size>0', (identifier,))
        return rows[0] if rows else None

    def _source(self, row):
        # Import lazily so library.py can use the list decorator from this module.
        from .library import safe_file

        try:
            path = safe_file(self.store, row['path'])
            return path, file_signature(path, legacy=row['path'].startswith('@legacy/'))
        except (OSError, ValueError, RuntimeError):
            return None, None

    def _cached(self, thumb, *, track_access=True):
        with self._cache_lock:
            try:
                info = thumb.lstat()
            except OSError:
                self._access.pop(thumb, None)
                return False
            if not stat.S_ISREG(info.st_mode) or info.st_size == 0:
                return False
            if track_access:
                self._access[thumb] = time.time_ns()
            return True

    def get_thumbnail(self, media_id):
        """Return a cached WebP Path or None if no preview can be produced."""
        if type(media_id) is not int or not 0 < media_id < 2 ** 63:
            return None
        row = self._row(media_id)
        if row is None or row['kind'] not in ('image', 'video'):
            return None
        path, sig = self._source(row)
        if path is None or path.suffix.lower() not in _PREVIEW_FORMATS[row['kind']]:
            return None
        thumb = self._thumb_path(media_id, sig)
        with self._cache_lock:
            if not self._safe_cache(thumb.parent):
                return None
        if self._cached(thumb):
            return thumb
        key = (media_id, sig)
        with self._state:
            future = self._flights.get(key)
            leader = future is None
            if leader:
                future = self._flights[key] = Future()
                self._foreground += 1
        if not leader:
            return future.result()
        try:
            if not self._slots.acquire(timeout=self._slot_timeout):
                raise ThumbBusyError()
            try:
                result = self._generate(row, path, sig, thumb)
            finally:
                self._slots.release()
            future.set_result(result)
            return result
        except BaseException as exc:
            if isinstance(exc, sqlite3.OperationalError) and _db_busy(exc):
                error = ThumbBusyError()
                future.set_exception(error)
                raise error from exc
            future.set_exception(exc)
            raise
        finally:
            with self._state:
                del self._flights[key]
                self._foreground -= 1

    def _generate(self, row, path, sig, thumb):
        if self._cached(thumb):
            return thumb
        latest = self._row(row['id'])
        if latest is None or (latest['path'], latest['kind']) != (row['path'], row['kind']):
            return None
        row = latest
        if row['file_sig'] == sig and row['health'] == 'corrupt' and (row['retry_after'] or 0) > time.time():
            return None
        video = row['kind'] == 'video'
        if not video and (not _webp() or not _image_decoder_available(path.suffix.lower())):
            return None
        temp = metadata = None
        rendered = False
        try:
            try:
                ffmpeg = None
                if video:
                    metadata = _video_metadata(path)
                    ffmpeg = shutil.which('ffmpeg')
                if not video or ffmpeg:
                    with self._cache_lock:
                        if not self._safe_cache(thumb.parent):
                            return None
                        thumb.parent.mkdir(parents=True, exist_ok=True)
                        fd, name = tempfile.mkstemp(prefix='.', suffix='.part', dir=thumb.parent)
                        temp = Path(name)
                        os.close(fd)
                    if video:
                        rendered = _video_poster(ffmpeg, path, temp, metadata)
                    else:
                        metadata = _image_metadata(path, temp)
                        rendered = True
            except _BadImage:
                if self._source(row) == (path, sig):
                    self._record(row, sig, None, 'corrupt', 'image_decode', 900)
            except (_Unavailable, OSError, subprocess.SubprocessError):
                pass  # Missing binaries, timeouts and cache write failures are not corruption.
            if metadata is None:
                return None
            with self._cache_lock:
                if self._source(row) != (path, sig) or not self._record(row, sig, metadata, 'ok'):
                    return None
                if not rendered or not self._safe_cache(thumb.parent):
                    return None
                try:
                    os.replace(temp, thumb)
                except OSError:
                    return None
                return thumb
        finally:
            if temp is not None:
                with self._cache_lock:
                    if self._safe_cache(temp.parent):
                        self._unlink(temp)

    def _record(self, row, sig, metadata, health, error=None, delay=None, *, background=False):
        width, height, duration, _ = metadata if metadata else (None, None, None, None)
        now = time.time()
        with self.store.connect() as db:
            db.execute('PRAGMA busy_timeout=' + ('0' if background else '200'))
            eligible = " AND health='unknown' AND width IS NULL" if background else ''
            return db.execute('''UPDATE media SET width=?,height=?,duration=?,orientation=?,health=?,checked_at=?,
                            probe_error=?,retry_after=?,sha256=CASE WHEN file_sig IS ? THEN sha256 ELSE NULL END,file_sig=?
                            WHERE id=? AND path=? AND kind=? AND size=? AND (file_sig IS ? OR file_sig=?)''' + eligible,
                              (width, height, duration, compute_orientation(width, height), health, now, error,
                               now + delay if delay else None, sig, sig, row['id'], row['path'], row['kind'],
                               row['size'], row['file_sig'], sig)).rowcount > 0

    def purge_media_thumbs(self, media_ids):
        """Remove every preview version for IDs deleted in a committed transaction."""
        removed = 0
        for identifier in set(media_ids):
            if type(identifier) is not int or identifier <= 0:
                continue
            bucket = self._bucket(identifier)
            with self._cache_lock:
                if self._safe_cache(bucket):
                    for path in bucket.glob(f'{identifier}-*.webp'):
                        removed += self._unlink(path)
        return removed

    def _unlink(self, path, snapshot=None):
        try:
            info = path.lstat()
            if stat.S_ISREG(info.st_mode) and (snapshot is None or
                    (info.st_dev, info.st_ino, info.st_mtime_ns) ==
                    (snapshot.st_dev, snapshot.st_ino, snapshot.st_mtime_ns)):
                path.unlink()
                self._access.pop(path, None)
                return True
        except FileNotFoundError:
            self._access.pop(path, None)
        except OSError:
            pass
        return False

    def prune_cache(self, max_bytes=2 * 1024 ** 3):
        """Remove superseded versions, then trim least recently used previews to budget."""
        if not self._safe_cache(self.cache):
            return 0
        groups = {}
        for bucket in self.cache.glob('[0-9a-f][0-9a-f]'):
            if not self._safe_cache(bucket):
                continue
            for path in bucket.glob('*.webp'):
                match = _THUMB_NAME.fullmatch(path.name)
                if match and 0 < int(match[1]) < 2 ** 63:
                    try:
                        info = path.lstat()
                    except OSError:
                        continue
                    if stat.S_ISREG(info.st_mode):
                        groups.setdefault(int(match[1]), []).append((path, info, match[2]))

        versions = {}
        ids = [identifier for identifier, entries in groups.items() if len(entries) > 1]
        for start in range(0, len(ids), 256):
            batch = ids[start:start + 256]
            rows = self.store.query('SELECT id,file_sig FROM media WHERE id IN (' + ','.join('?' * len(batch)) + ')', batch)
            versions.update((r['id'], _version(r['file_sig'])) for r in rows if r['file_sig'])

        def discard(path, info, last_access=None):
            with self._cache_lock:
                if last_access is not None and self._access.get(path, 0) > last_access:
                    return False
                return self._safe_cache(path.parent) and self._unlink(path, info)

        retained = []
        removed = 0
        for identifier, entries in groups.items():
            current = versions.get(identifier)
            keep = max(entries, key=lambda entry: (entry[2] == current, entry[1].st_mtime_ns))
            for entry in entries:
                if entry is not keep and discard(*entry[:2]):
                    removed += 1
                else:
                    retained.append(entry)
        total = sum(info.st_size for _, info, _ in retained)
        with self._cache_lock:
            ranked = [(max(info.st_atime_ns, info.st_mtime_ns, self._access.get(path, 0)), path, info)
                      for path, info, _ in retained]
        for last_access, path, info in sorted(ranked):
            if total <= max_bytes:
                break
            if discard(path, info, last_access):
                total -= info.st_size
                removed += 1
        return removed

    def start(self):
        with self._state:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._backfill, name='xarchive-media-backfill', daemon=True)
            self._thread.start()

    def stop(self, timeout=6):
        with self._state:
            self._stop.set()
            thread = self._thread
        if thread is None:
            return True
        thread.join(timeout)
        return not thread.is_alive()

    def _backfill(self):
        cursor = 0
        while not self._stop.is_set():
            try:
                if self._foreground:
                    self._stop.wait(0.1)
                    continue
                kinds = (['image'] if Image is not None else []) + (['video'] if shutil.which('ffprobe') else [])
                if not kinds:
                    self._stop.wait(20)
                    continue
                with self.store.connect() as db:
                    db.execute('PRAGMA busy_timeout=0')
                    rows = db.execute(f'''SELECT {_SELECT} FROM media WHERE id>? AND size>0 AND width IS NULL
                                         AND health='unknown' AND (retry_after IS NULL OR retry_after<=?)
                                         AND kind IN ({','.join('?' * len(kinds))}) ORDER BY id LIMIT ?''',
                                      (cursor, time.time(), *kinds, _BATCH)).fetchall()
                for row in rows:
                    if not self._backfill_one(row):
                        break
                    cursor = row['id']
                else:
                    if len(rows) < _BATCH:
                        cursor = 0
                        self._stop.wait(20)
                        continue
                self._stop.wait(0.1)
            except sqlite3.OperationalError as exc:
                if not _db_busy(exc):
                    _LOG.warning('Media metadata backfill paused', exc_info=True)
                self._stop.wait(0.25)

    def _backfill_one(self, row):
        # Probes never borrow preview slots. An in-flight probe cannot delay a foreground preview.
        if self._stop.is_set() or self._foreground:
            return False
        path, sig = self._source(row)
        metadata, health, error, delay = None, 'unknown', 'unavailable', 300
        if path is not None:
            try:
                metadata = _image_metadata(path, None) if row['kind'] == 'image' else _video_metadata(path)
                health, error, delay = 'ok', None, None
            except _BadImage:
                health, error, delay = 'corrupt', 'image_decode', 900
            except (_Unavailable, OSError, subprocess.SubprocessError):
                pass
        if self._stop.is_set() or self._foreground:
            return False
        if self._source(row) == (path, sig):
            self._record(row, sig, metadata, health, error, delay, background=True)
        return True
