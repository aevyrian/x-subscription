"""Read-only media audits and explicit, report-scoped maintenance actions."""

import errno
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import threading
import time
import uuid
import warnings
from collections import Counter, defaultdict
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal

from fastapi import Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .library import MEDIA_NAME, TWEET_ID, safe_file
from .removal import download_path, path_key, reparse
from .store import target

SQLITE_MAX = 2**63 - 1
BATCH = 128
MAX_FINDINGS = 1000
MAX_GROUPS = 250
MAX_MEMBERS = 128
JOB_LEASE = 1800
BAD = ('missing', 'zero', 'corrupt')
LEGACY = '@legacy/'
DIR_FD = hasattr(os, 'O_NOFOLLOW') and {os.open, os.link, os.rename, os.stat, os.unlink} <= os.supports_dir_fd
JOB_ID_PATTERN = r'^[0-9a-f]{32}$'
HASH_PATTERN = r'^[0-9a-f]{64}$'


def build_media_filter(kind='', orientation='', min_duration=None, max_duration=None, min_size=None):
    if kind not in ('', 'image', 'video', 'text'):
        raise ValueError('无效的媒体类型')
    if orientation not in ('', 'landscape', 'portrait', 'square'):
        raise ValueError('无效的媒体方向')
    has_duration = min_duration is not None or max_duration is not None
    if kind == 'text' and (orientation or has_duration or min_size is not None):
        raise ValueError('纯文字筛选不能与媒体条件同时使用')
    if kind == 'image' and has_duration:
        raise ValueError('时长筛选仅适用于视频')
    for value in (min_duration, max_duration):
        if value is not None:
            try:
                if type(value) in (int, float) and value >= 0 and math.isfinite(value):
                    continue
            except OverflowError:
                pass
            raise ValueError('媒体时长需要有效的非负秒数')
    if min_duration is not None and max_duration is not None and min_duration > max_duration:
        raise ValueError('最短时长不能大于最长时长')
    if min_size is not None and (type(min_size) is not int or min_size < 0):
        raise ValueError('媒体大小需要非负整数')

    base = 'EXISTS (SELECT 1 FROM media m WHERE m.post_id=posts.id AND m.size>0'
    if kind == 'text':
        return 'NOT ' + base + ')', []
    clauses, args = [], []
    if has_duration:
        clauses.extend(("m.kind='video'", 'm.duration IS NOT NULL'))
    elif kind:
        clauses.append('m.kind=?')
        args.append(kind)
    if orientation:
        clauses.append('m.orientation=?')
        args.append(orientation)
    for op, value in (('>=', min_duration), ('<=', max_duration)):
        if value is not None:
            clauses.append('m.duration' + op + '?')
            args.append(float(value))
    if min_size is not None:
        if min_size > SQLITE_MAX:
            clauses.append('0')
        else:
            clauses.append('m.size>=?')
            args.append(min_size)
    return (base + ' AND ' + ' AND '.join(clauses) + ')', args) if clauses else (None, [])


def init_schema(db):
    """M1 owns media columns. Audits also support a database not yet migrated by M1."""
    db.execute("""CREATE TABLE IF NOT EXISTS maintenance_jobs (
        job_id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('quick','deep')),
        status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
        scanned INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
        started_at REAL NOT NULL, finished_at REAL, heartbeat REAL NOT NULL, report_json TEXT
    )""")
    db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS maintenance_one_running
                  ON maintenance_jobs(status) WHERE status='running'""")
    db.execute("""CREATE TABLE IF NOT EXISTS task_repair_targets (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        media_id INTEGER NOT NULL, post_id TEXT NOT NULL, path TEXT NOT NULL,
        first_generation INTEGER NOT NULL, outcome TEXT,
        PRIMARY KEY(task_id,media_id,path))""")


def _health_sql(db):
    columns = {row[1] for row in db.execute('PRAGMA table_info(media)')}
    return ','.join('m.' + key if key in columns else 'NULL AS ' + key for key in ('health', 'file_sig'))


def _media_rows(db, identifiers):
    rows, identifiers = {}, list(identifiers)
    health = _health_sql(db)
    for start in range(0, len(identifiers), BATCH):
        batch = identifiers[start:start + BATCH]
        placeholders = ','.join('?' for _ in batch)
        rows.update((row['id'], row) for row in db.execute(f"""SELECT m.id,m.post_id,m.path,m.kind,m.size,p.url,p.user,
            {health} FROM media m JOIN posts p ON p.id=m.post_id WHERE m.id IN ({placeholders})""", batch))
    return rows


def _parts(relative):
    name = relative.removeprefix(LEGACY)
    parts = name.split('/')
    if (len(name) > 4096 or '\\' in name or ':' in name or any(ord(c) < 32 or ord(c) == 127 for c in name)
            or any(p in ('', '.', '..') or p.endswith(('.', ' ')) for p in parts)):
        return None
    return parts


def _public(row):
    relative, post_id = row['path'], row['post_id']
    return {'media_id': row['id'], 'post_id': post_id if TWEET_ID.fullmatch(post_id) else None,
            'path': relative if _parts(relative) else None,
            'source': 'legacy' if relative.startswith(LEGACY) else 'downloads'}


def _volume(root, scan=None):
    if root is not None:
        try:
            info = root.lstat()
            if not reparse(info) and stat.S_ISDIR(info.st_mode):
                with (scan() if scan else os.scandir(root)) as entries:
                    if next(entries, None) is not None:
                        return root, info.st_dev, info.st_ino
        except OSError:
            pass
    return None


def _direct_path(store, relative, *, allow_missing=False):
    """Reject aliases, reparse points and overlap with the configured read-only tree."""
    path = download_path(store, relative)
    if not _parts(relative) or path is None:
        return None
    try:
        if store.legacy and path.resolve().is_relative_to(store.legacy.resolve()):
            return None
        for parent in (*reversed(path.parents[:len(relative.split('/'))]), path):
            try:
                info = parent.lstat()
            except FileNotFoundError:
                return path if allow_missing else None
            if reparse(info):
                return None
    except (OSError, RuntimeError, ValueError):
        return None
    return path


def _stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


@dataclass
class _MediaFile:
    row: sqlite3.Row
    path: Path
    info: os.stat_result
    controlled: bool

    @property
    def inode(self):
        return self.info.st_dev, self.info.st_ino


def _inspect(store, row, *, respect_marker=True):
    relative = row['path']
    legacy = relative.startswith(LEGACY)
    root = store.legacy if legacy else store.downloads
    parts = _parts(relative)
    if root is None or not parts:
        return 'inaccessible', None
    try:
        resolved = root.joinpath(*parts).resolve()
        if not resolved.is_relative_to(root):
            return 'inaccessible', None
        info = resolved.stat()
        if not stat.S_ISREG(info.st_mode) or safe_file(store, relative, allow_empty=True) != resolved:
            return 'inaccessible', None
        with resolved.open('rb') as stream:
            opened = os.fstat(stream.fileno())
            if _stamp(opened) != _stamp(info):
                return 'inaccessible', None
        # Windows path stat can lag handle ctime; compare handle snapshots during SHA-256.
        info = opened
        if not info.st_size:
            return 'zero', None
        if respect_marker and row['health'] == 'corrupt':
            if not row['file_sig']:
                return 'corrupt', None
            from .media_assets import file_signature
            if row['file_sig'] == file_signature(resolved, legacy=legacy):
                return 'corrupt', None
        controlled = not legacy and _direct_path(store, relative) is not None
        return 'ok', _MediaFile(row, resolved, info, controlled)
    except (FileNotFoundError, NotADirectoryError):
        return 'missing', None
    except (OSError, RuntimeError, ValueError):
        return 'inaccessible', None


def _magic(head):
    if (head.startswith((b'\xff\xd8\xff', b'\x89PNG\r\n\x1a\n', b'GIF87a', b'GIF89a'))
            or head[:4] == b'RIFF' and head[8:12] == b'WEBP'):
        return 'image'
    if head[4:8] == b'ftyp' and any(head[i:i+4] in (b'avif', b'avis') for i in (8, *range(16, len(head), 4))):
        return 'avif'
    if head[4:8] in (b'ftyp', b'moov', b'mdat', b'wide', b'free', b'skip'):
        return 'mp4'
    if head.startswith(b'\x1aE\xdf\xa3'):
        return 'webm'
    return None


def _image_format(head, magic):
    if magic == 'avif':
        return 'AVIF'
    return {0xff: 'JPEG', 0x89: 'PNG', ord('G'): 'GIF', ord('R'): 'WEBP'}[head[0]]


def _mp4_boxes(stream, start, end):
    for _ in range(65536):
        if start == end:
            return
        stream.seek(start)
        head = stream.read(min(end - start, 8))
        if len(head) != 8:
            raise ValueError()
        length, tag = int.from_bytes(head[:4], 'big'), head[4:]
        offset = start + 8
        if length == 1:
            extended = stream.read(min(end - offset, 8))
            if len(extended) != 8:
                raise ValueError()
            length = int.from_bytes(extended, 'big')
            offset += 8
        stop = start + length if length else end
        if not offset <= stop <= end:
            raise ValueError()
        yield tag, offset, stop, bool(length)
        start = stop
    raise ValueError()


def _mp4_structure(stream, size):
    movie = video = False
    finite_payload = True
    payloads = []
    chunk_ranges = []
    for tag, start, end, finite in _mp4_boxes(stream, 0, size):
        if tag == b'ftyp' and end - start < 8:
            return False
        if tag == b'moov':
            for child, a, b, _ in _mp4_boxes(stream, start, end):
                movie |= child == b'mvhd' and b - a >= 100
                if child != b'trak':
                    continue
                for node, x, y, _ in _mp4_boxes(stream, a, b):
                    if node != b'mdia':
                        continue
                    parts = {key: (i, j) for key, i, j, _ in _mp4_boxes(stream, x, y)}
                    header = parts.get(b'hdlr')
                    if not header or header[1] - header[0] < 12:
                        continue
                    stream.seek(header[0] + 8)
                    if stream.read(4) != b'vide':
                        continue
                    video = True
                    if b'minf' not in parts:
                        continue
                    for table, i, j, _ in _mp4_boxes(stream, *parts[b'minf']):
                        if table != b'stbl':
                            continue
                        for kind, first, last, _ in _mp4_boxes(stream, i, j):
                            if kind not in (b'stco', b'co64') or last - first < 8:
                                continue
                            width = 4 if kind == b'stco' else 8
                            stream.seek(first + 4)
                            count = int.from_bytes(stream.read(4), 'big')
                            if width * count != last - first - 8:
                                return False
                            if count:
                                start_chunk = int.from_bytes(stream.read(width), 'big')
                                stream.seek(last - width)
                                chunk_ranges.append((start_chunk, int.from_bytes(stream.read(width), 'big')))
        if tag == b'mdat' and end > start:
            finite_payload &= finite
            payloads.append((start, end))
    if not movie or not video or not payloads:
        return False
    if any(not any(a <= offset < b for a, b in payloads) for pair in chunk_ranges for offset in pair):
        return False
    # Open-ended mdat and fragmented indexes cannot certify sample boundaries without a demuxer.
    return True if finite_payload and chunk_ranges else None


def _ebml_number(stream, *, identifier=False):
    raw = stream.read(1)
    width = 9 - raw[0].bit_length() if raw else 0
    if not 1 <= width <= (4 if identifier else 8):
        raise ValueError()
    tail = stream.read(width - 1)
    if len(tail) != width - 1:
        raise ValueError()
    if identifier:
        return raw + tail
    value = int.from_bytes(raw + tail, 'big') ^ (1 << (7 * width))
    return None if value == (1 << (7 * width)) - 1 else value


def _webm_structure(stream, size):
    stream.seek(4)  # EBML header ID already checked.
    header = _ebml_number(stream)
    if not header or stream.tell() + header >= size:
        return False
    stream.seek(header, os.SEEK_CUR)
    if _ebml_number(stream, identifier=True) != b'\x18S\x80g':
        return False
    length = _ebml_number(stream)
    end = size if length is None else stream.tell() + length
    if end > size:
        return False
    tracks = cluster = False
    for _ in range(65536):
        if stream.tell() == end:
            return tracks and cluster
        tag = _ebml_number(stream, identifier=True)
        length = _ebml_number(stream)
        if length is None:
            # An open-ended Cluster needs a real demuxer to prove packet boundaries.
            return None if tag == b'\x1fC\xb6u' and tracks else False
        if stream.tell() + length > end:
            return False
        tracks |= tag == b'\x16T\xaek' and length > 0
        cluster |= tag == b'\x1fC\xb6u' and length > 0
        stream.seek(length, os.SEEK_CUR)
    return False


def _probe_video(path, ffprobe):
    try:
        probe = subprocess.run(
            [ffprobe, '-v', 'error', '-protocol_whitelist', 'file,pipe', '-count_frames',
             '-show_entries', 'stream=codec_type,codec_name,width,height,nb_read_frames:format=duration',
             '-of', 'json', str(path)],
            capture_output=True, timeout=45, check=False)
    except (subprocess.TimeoutExpired, OSError):
        return None
    if probe.returncode or probe.stderr.strip():
        return False
    try:
        info = json.loads(probe.stdout)
        duration = info.get('format', {}).get('duration', 'N/A')
        if duration != 'N/A' and (not math.isfinite(float(duration)) or float(duration) <= 0):
            return False
        return any(s.get('codec_type') == 'video' and s.get('codec_name')
                   and s.get('width', 0) > 0 and s.get('height', 0) > 0
                   and int(s.get('nb_read_frames', 0)) > 0 for s in info.get('streams', ()))
    except (ValueError, TypeError, AttributeError):
        return False


def _verify_file(media, mode, ffprobe):
    """Return availability, actual validation depth and a safe diagnostic."""
    kind = media.row['kind']
    try:
        with media.path.open('rb') as stream:
            if _stamp(os.fstat(stream.fileno())) != _stamp(media.info):
                return 'inaccessible', 'not_checked', '校验时文件已变化或被占用'
            head = stream.read(64)
            magic = _magic(head)
            supported = ('image', 'avif') if kind == 'image' else ('mp4', 'webm')
            if magic not in supported:
                return 'corrupt', 'quick_structure', '文件头缺失或与媒体类型不符'
            # Obvious truncation is worth checking even in a quick scan.
            short = (media.info.st_size < 32
                     or head[:4] == b'RIFF' and int.from_bytes(head[4:8], 'little') + 8 > media.info.st_size
                     or magic in ('mp4', 'avif') and int.from_bytes(head[:4], 'big') > media.info.st_size)
            if mode == 'quick' and not short:
                return 'ok', 'quick_structure', None
            if kind == 'image':
                try:
                    from PIL import Image, ImageSequence
                except ImportError:
                    return 'ok', 'image_header_no_pillow', None
                Image.init()
                if _image_format(head, magic) not in Image.OPEN:
                    return 'ok', 'image_header_unsupported', None
                try:
                    with warnings.catch_warnings():
                        warnings.simplefilter('error', Image.DecompressionBombWarning)
                        stream.seek(0)
                        with Image.open(stream) as picture:
                            picture.verify()
                        stream.seek(0)
                        with Image.open(stream) as picture:
                            for frame in ImageSequence.Iterator(picture):
                                frame.load()
                except (Image.DecompressionBombWarning, Image.DecompressionBombError):
                    return 'corrupt', 'image_decoded', '图片像素超过安全解码上限'
                except (OSError, ValueError, SyntaxError, EOFError, OverflowError):
                    return 'corrupt', 'image_decoded', '图片无法完整解码'
                depth = 'image_decoded'
            else:
                try:
                    structure = (_mp4_structure if magic == 'mp4' else _webm_structure)(stream, media.info.st_size)
                except ValueError:
                    structure = False
                depth = 'video_container_check' if ffprobe else 'video_structure_no_ffprobe'
                if structure is False:
                    return 'corrupt', depth, '视频容器缺损或被截断'
                decoded = _probe_video(media.path, ffprobe) if ffprobe else None
                if decoded is False:
                    return 'corrupt', 'video_decoded', 'ffprobe 无法读取完整视频流或有效帧'
                if decoded is True:
                    depth = 'video_decoded'
                elif not structure:
                    return 'inaccessible', depth, '容器边界无法完整核验'
                elif ffprobe:
                    depth = 'video_structure_probe_incomplete'
            if (_stamp(os.fstat(stream.fileno())) != _stamp(media.info)
                    or _stamp(media.path.stat()) != _stamp(media.info)):
                return 'inaccessible', 'not_checked', '校验时文件已变化或被占用'
            return 'ok', depth, None
    except OSError:
        return 'inaccessible', 'not_checked', '无法读取媒体文件'


def _hash_file(media, heartbeat=lambda: None):
    try:
        digest = hashlib.sha256()
        with media.path.open('rb') as stream:
            stamp = _stamp(media.info), media.info.st_ctime_ns
            before = os.fstat(stream.fileno())
            if (_stamp(before), before.st_ctime_ns) != stamp:
                return None
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
                heartbeat()
            after = os.fstat(stream.fileno())
            if (_stamp(after), after.st_ctime_ns) == stamp:
                return digest.hexdigest()
    except OSError:
        pass
    return None


def _inode_paths(files):
    paths = defaultdict(set)
    readonly = set()
    for item in files:
        if item.row['path'].startswith(LEGACY):
            readonly.add(item.inode)
        if item.controlled:
            paths[item.inode].add(path_key(item.path))
    return paths, readonly


def _plan(files, keeper=None, allowed=None):
    paths, readonly = _inode_paths(files)

    def eligible(item):
        return (item.controlled and item.inode not in readonly
                and len(paths[item.inode]) == item.info.st_nlink)

    if keeper is None:
        keeper = next((item for item in files if eligible(item)), files[0])
    members, inodes = [], defaultdict(list)
    seen_paths = {path_key(keeper.path)}
    for item in files:
        decision = _public(item.row)
        reason = None
        key = path_key(item.path)
        if item.row['id'] == keeper.row['id']:
            decision['role'] = 'keeper'
        elif decision['source'] == 'legacy':
            reason = 'legacy_readonly'
        elif not item.controlled:
            reason = 'uncontrolled_path'
        elif key in seen_paths or item.inode == keeper.inode:
            reason = 'already_linked'
        elif not eligible(keeper):
            reason = 'no_writable_keeper'
        elif item.info.st_dev != keeper.info.st_dev:
            reason = 'cross_device'
        elif item.inode in readonly:
            reason = 'legacy_shared'
        elif not eligible(item):
            reason = 'untracked_links'
        elif allowed is not None and item.row['id'] not in allowed:
            reason = 'not_in_plan'
        else:
            inodes[item.inode].append((item, decision))
            seen_paths.add(key)
        if reason:
            decision.update(role='skipped', reason=reason)
        members.append(decision)
    reclaimable = 0
    for siblings in inodes.values():
        item = siblings[0][0]
        if len(siblings) == item.info.st_nlink:
            reclaimable += item.info.st_size
            for _, decision in siblings:
                decision['role'] = 'candidate'
        else:
            for _, decision in siblings:
                decision.update(role='skipped', reason='untracked_links')
    return keeper, members, reclaimable


@contextmanager
def _parent_fd(root, relative):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parts = relative.split('/')
    fd = os.open(root, flags)
    try:
        for part in parts[:-1]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd, parts[-1]
    finally:
        os.close(fd)


def _windows_handle(name, access, *, share=0x1 | 0x4, flags=0x00200000):
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    create.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    # Deny writers. Share deletion so the guarded entries can be atomically renamed.
    name = os.path.abspath(name)
    if not name.startswith('\\\\?\\'):
        name = '\\\\?\\UNC\\' + name[2:] if name.startswith('\\\\') else '\\\\?\\' + name
    handle = create(name, access, share, None, 3, flags, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    return kernel, handle


@contextmanager
def _locked_read(name, **kwargs):
    if os.name == 'nt':
        import msvcrt

        kernel, handle = _windows_handle(name, 0x80000000)
        try:
            fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
        except OSError:
            kernel.CloseHandle(handle)
            raise
        with os.fdopen(fd, 'rb') as stream:
            yield stream
        return
    fd = os.open(name, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | os.O_NONBLOCK, **kwargs)
    with os.fdopen(fd, 'rb') as stream:
        import fcntl
        fcntl.flock(stream.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
        yield stream


def _swap_link(source, destination, **kwargs):
    if os.name != 'nt':
        os.replace(source, destination, **kwargs)
        return
    import ctypes
    from ctypes import wintypes

    class RenameInfo(ctypes.Structure):
        _fields_ = [('flags', wintypes.DWORD), ('root', wintypes.HANDLE),
                    ('length', wintypes.DWORD), ('name', wintypes.WCHAR * 1)]

    name = os.fspath(destination).encode('utf-16-le')
    data = ctypes.create_string_buffer(RenameInfo.name.offset + len(name) + 2)
    info = RenameInfo.from_buffer(data)
    info.flags, info.length = 0x1 | 0x2, len(name)  # Replace existing, including a share-delete reader.
    ctypes.memmove(ctypes.addressof(data) + RenameInfo.name.offset, name, len(name))
    kernel, handle = _windows_handle(source, 0x10000)  # DELETE
    try:
        rename = kernel.SetFileInformationByHandle
        rename.argtypes = (wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD)
        rename.restype = wintypes.BOOL
        if not rename(handle, 22, data, len(data)):  # FileRenameInfoEx
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel.CloseHandle(handle)


def _stream_matches(stream, expected, digest):
    before = os.fstat(stream.fileno())
    if _stamp(before) != _stamp(expected) or reparse(before) or not stat.S_ISREG(before.st_mode):
        return False
    stream.seek(0)
    hashed = hashlib.file_digest(stream, 'sha256').hexdigest()
    after = os.fstat(stream.fileno())
    return hashed == digest and _stamp(after) == _stamp(before) and after.st_ctime_ns == before.st_ctime_ns


def _replace_link(store, keeper, replica, digest):
    """Atomically swap a replica path only after successfully creating a verified hard link."""
    source, dest = keeper.row['path'], replica.row['path']
    if _direct_path(store, source) != keeper.path or _direct_path(store, dest) != replica.path:
        return 'uncontrolled_path', 0
    temp = '.xarchive-link-' + uuid.uuid4().hex
    phase = 'check'
    try:
        with ExitStack() as stack:
            if DIR_FD:
                sfd, sname = stack.enter_context(_parent_fd(store.downloads, source))
                dfd, dname = stack.enter_context(_parent_fd(store.downloads, dest))
                sargs, dargs = {'dir_fd': sfd}, {'dir_fd': dfd}
                rename_args = {'src_dir_fd': dfd, 'dst_dir_fd': dfd}
                link_args = {'src_dir_fd': sfd, 'dst_dir_fd': dfd, 'follow_symlinks': False}
            else:
                sname, dname = keeper.path, replica.path
                temp = dname.with_name(temp)
                sargs = dargs = rename_args = link_args = {}

            def checked(name, expected, kwargs):
                info = os.stat(name, follow_symlinks=False, **kwargs)
                if reparse(info) or not stat.S_ISREG(info.st_mode) or _stamp(info) != _stamp(expected.info):
                    raise ValueError('file_changed')
                return info

            src = stack.enter_context(_locked_read(sname, **sargs))
            dst = stack.enter_context(_locked_read(dname, **dargs))

            def same_contents():
                src_before, dst_before = os.fstat(src.fileno()), os.fstat(dst.fileno())
                if not (_stream_matches(src, keeper.info, digest) and _stream_matches(dst, replica.info, digest)
                        and _same_open_file(src, src_before) and _same_open_file(dst, dst_before)):
                    raise ValueError('file_changed')
                checked(sname, keeper, sargs)
                checked(dname, replica, dargs)
                return src_before, dst_before

            same_contents()
            try:
                phase = 'link'
                os.link(sname, temp, **link_args)
                phase = 'check'
                src_before, dst_before = same_contents()
                if (_direct_path(store, source) != keeper.path or _direct_path(store, dest) != replica.path):
                    return 'uncontrolled_path', 0
                checked(temp, keeper, dargs)
                checked(keeper.path, keeper, {})
                current = checked(replica.path, replica, {})
                if not _same_open_file(src, src_before) or not _same_open_file(dst, dst_before):
                    raise ValueError('file_changed')
                phase = 'replace'
                _swap_link(temp, dname, **rename_args)
            finally:
                try:
                    os.unlink(temp, **dargs)
                except FileNotFoundError:
                    pass
            return None, current.st_size if current.st_nlink == 1 else 0
    except (FileNotFoundError, ValueError):
        return 'file_changed', 0
    except OSError as exc:
        if getattr(exc, 'winerror', None) in (32, 33):
            return 'file_changed', 0
        if phase == 'link':
            if exc.errno in (errno.EXDEV, errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EMLINK) or getattr(exc, 'winerror', None) in (1, 17, 50):
                return 'hardlink_unsupported', 0
            return 'hardlink_failed', 0
        return 'replace_failed' if phase == 'replace' else 'file_changed', 0


def prepare_repair(store, task):
    """Decode outside the SQLite write transaction, then recheck identity before publishing."""
    with store.connect() as db:
        targets = db.execute("""SELECT r.media_id,r.path,r.post_id FROM task_repair_targets r JOIN tasks t ON t.id=r.task_id
            WHERE t.id=? AND t.status='running' AND t.generation=? AND r.first_generation<=t.generation
            AND r.outcome IS NULL""", (task['id'], task['generation'])).fetchall()
        rows = _media_rows(db, (r['media_id'] for r in targets))
        candidates = db.execute(f"""SELECT m.id,m.path,m.post_id,m.kind,m.size,{_health_sql(db)} FROM media m
            WHERE m.post_id=? AND m.size>0 AND m.path NOT GLOB '@legacy/*'""", (task['post_id'],)).fetchall() if targets else ()
    if not targets:
        return ()
    ffprobe = shutil.which('ffprobe')
    checked = {}

    def good(row):
        if row['id'] not in checked:
            _, media = _inspect(store, row)
            verdict = _verify_file(media, 'deep', ffprobe)[0] if media and media.controlled else None
            checked[row['id']] = (media, verdict)
        media, verdict = checked[row['id']]
        return media if verdict == 'ok' else None

    results = []
    for target_row in targets:
        old, healthy, before = rows.get(target_row['media_id']), None, None
        if old and (old['path'], old['post_id']) == (target_row['path'], target_row['post_id']):
            healthy = good(old)
            if not healthy:
                name = Path(old['path']).name
                if MEDIA_NAME.fullmatch(name) and name.split('_', 1)[0] == old['post_id']:
                    status, before = _inspect(store, old, respect_marker=False)
                    if status == 'zero':
                        # Empty files have an identity too, even though they cannot be hashed as media.
                        path = _direct_path(store, old['path'])
                        try:
                            info = path.lstat() if path else None
                            if info and not info.st_size and stat.S_ISREG(info.st_mode):
                                before = _MediaFile(old, path, info, True)
                            else:
                                status = 'inaccessible'
                        except OSError:
                            status = 'inaccessible'
                    # Do not remove a file whose stability or decoded health is uncertain.
                    # A current explicit corruption marker is also authoritative when decoding
                    # is unavailable. A newly changed file must be checked on its own merits.
                    initial, verdict = checked[old['id']]
                    if before and before.controlled and initial is None:
                        verdict = _inspect(store, old)[0]
                    bad = status in ('missing', 'zero') or (before and before.controlled
                          and verdict == 'corrupt' and (initial is None or
                                (_stamp(initial.info), initial.info.st_ctime_ns) ==
                                (_stamp(before.info), before.info.st_ctime_ns)))
                    if bad:
                        alternatives = [candidate for candidate in candidates if candidate['id'] != old['id']
                                        and candidate['kind'] == old['kind']
                                        and Path(candidate['path']).stem == Path(name).stem]
                        exact = [candidate for candidate in alternatives if Path(candidate['path']).name == name]
                        matches = [item for candidate in exact or alternatives if (item := good(candidate))]
                        healthy = matches[0] if len(matches) == 1 else None
        results.append((target_row, healthy, before))
    return results


def _same_open_file(stream, info):
    current = os.fstat(stream.fileno())
    return _stamp(current) == _stamp(info) and current.st_ctime_ns == info.st_ctime_ns


def _matches_file(name, info, **kwargs):
    current = os.stat(name, follow_symlinks=False, **kwargs)
    return (not reparse(current) and stat.S_ISREG(current.st_mode)
            and _stamp(current) == _stamp(info)
            and (os.name == 'nt' or current.st_ctime_ns == info.st_ctime_ns))


def _retire_replaced(store, old, before):
    path = _direct_path(store, old['path'], allow_missing=True)
    if path is None:
        return False
    if before is None:
        try:
            path.lstat()
        except FileNotFoundError:
            return True
        return False
    if before.info.st_nlink != 1:
        return False
    with ExitStack() as stack:
        if DIR_FD:
            parent, name = stack.enter_context(_parent_fd(store.downloads, old['path']))
            kwargs = {'dir_fd': parent}
        else:
            name, kwargs = path, {}
        stream = stack.enter_context(_locked_read(name, **kwargs))
        if not _same_open_file(stream, before.info) or not _matches_file(name, before.info, **kwargs):
            return False
        os.unlink(name, **kwargs)
        return True


def complete_repair(store, db, task, verified):
    for target_row, good, before in verified:
        key = (task['id'], target_row['media_id'], target_row['path'])
        rows = _media_rows(db, [target_row['media_id'], good.row['id']] if good else [target_row['media_id']])
        old = rows.get(target_row['media_id'])
        status = 'not_repaired'
        if old is None or (old['path'], old['post_id']) != (target_row['path'], target_row['post_id']):
            status = 'record_changed'
        elif good:
            fresh = rows.get(good.row['id'])
            if fresh and (fresh['post_id'], fresh['path']) == (old['post_id'], good.row['path']):
                path = _direct_path(store, fresh['path'])
                try:
                    with (_locked_read(path) if path == good.path else nullcontext()) as stream:
                        if stream and _same_open_file(stream, good.info) and _matches_file(path, good.info):
                            same = old['id'] == fresh['id']
                            if same or _retire_replaced(store, old, before):
                                if not same:
                                    db.execute('DELETE FROM media WHERE id=?', (old['id'],))
                                db.execute("""UPDATE media SET size=?,health='unknown',file_sig=NULL,
                                    width=NULL,height=NULL,duration=NULL,orientation=NULL,
                                    sha256=NULL,checked_at=NULL,probe_error=NULL,retry_after=NULL
                                    WHERE id=? AND (size<>? OR health='corrupt')""",
                                           (good.info.st_size, fresh['id'], good.info.st_size))
                                status = 'replaced'
                except (OSError, ValueError):
                    status = 'file_changed'
        db.execute('UPDATE task_repair_targets SET outcome=? WHERE task_id=? AND media_id=? AND path=?',
                   (status, *key))
    return [dict(row) for row in db.execute("""SELECT media_id,post_id,path,outcome AS status FROM task_repair_targets
                                              WHERE task_id=? ORDER BY media_id,path""", (task['id'],))]


class _ReportUnavailable(ValueError):
    def __init__(self, message, status):
        super().__init__(message)
        self.status = status


class MaintenanceService:
    """scope_guard can be Worker.hold_download_claims, yielding (task, finished_event) pairs."""

    def __init__(self, store, *, submit_repair=None, scope_guard=None, scoped=False):
        self.store = store
        # Legacy app callback opens its own connection. Use Store.submit on the current transaction instead.
        self.scope_guard = scope_guard
        self.scoped = scoped
        with store.connect() as db:
            init_schema(db)

    def start_scan(self, mode='quick'):
        if mode not in ('quick', 'deep'):
            raise ValueError('巡检模式需要 quick 或 deep')
        now = time.time()
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute("""UPDATE maintenance_jobs SET status='failed',finished_at=?,report_json=?
                          WHERE status='running' AND heartbeat<?""",
                       (now, '{"error":"上次巡检中断"}', now - JOB_LEASE))
            running = db.execute("SELECT job_id,mode,status FROM maintenance_jobs WHERE status='running'").fetchone()
            if running:
                return dict(running)
            job_id = uuid.uuid4().hex
            db.execute("""INSERT INTO maintenance_jobs(job_id,mode,status,started_at,heartbeat)
                          VALUES (?,?,'running',?,?)""", (job_id, mode, now, now))
            db.execute("""DELETE FROM maintenance_jobs WHERE status<>'running' AND job_id NOT IN
                          (SELECT job_id FROM maintenance_jobs ORDER BY started_at DESC,rowid DESC LIMIT 5)""")
        try:
            threading.Thread(target=self._run_scan, args=(job_id, mode), daemon=True, name='xarchive-maintenance').start()
        except RuntimeError:
            self._finish(job_id, 'failed', {'error': '无法启动后台巡检'})
            return {'job_id': job_id, 'mode': mode, 'status': 'failed'}
        return {'job_id': job_id, 'mode': mode, 'status': 'running'}

    def _report(self, report_id=None):
        sql = 'SELECT job_id,mode,status,scanned,total,started_at,finished_at,report_json FROM maintenance_jobs'
        with self.store.connect() as db:
            if report_id is None:
                row = db.execute(sql + ' ORDER BY started_at DESC,rowid DESC LIMIT 1').fetchone()
            else:
                row = db.execute(sql + ' WHERE job_id=?', (report_id,)).fetchone()
        if row is None:
            return None
        result = dict(row)
        payload = result.pop('report_json')
        return {**result, **json.loads(payload or '{}')}

    def get_report(self):
        return self._report()

    def _completed(self, report_id, mode=None):
        if not isinstance(report_id, str) or not re.fullmatch(JOB_ID_PATTERN, report_id):
            raise _ReportUnavailable('找不到指定巡检报告', 404)
        report = self._report(report_id)
        if not report:
            raise _ReportUnavailable('找不到指定巡检报告', 404)
        if report['status'] != 'completed' or (mode and report['mode'] != mode):
            raise _ReportUnavailable('需要已完成且模式匹配的巡检报告', 409)
        return report

    def _finish(self, job_id, status, report):
        with self.store.connect() as db:
            db.execute("""UPDATE maintenance_jobs SET status=?,finished_at=?,report_json=?
                          WHERE job_id=? AND status='running'""",
                       (status, time.time(), json.dumps(report, ensure_ascii=False), job_id))

    def _run_scan(self, job_id, mode):
        last_heartbeat = 0

        def progress(scanned=None, total=None):
            nonlocal last_heartbeat
            now = time.time()
            if scanned is not None or now - last_heartbeat >= 10:
                with self.store.connect() as db:
                    updated = db.execute("""UPDATE maintenance_jobs SET heartbeat=?,scanned=COALESCE(?,scanned),
                               total=COALESCE(?,total) WHERE job_id=? AND status='running'""",
                                         (now, scanned, total, job_id)).rowcount
                if not updated:
                    raise RuntimeError('scan lease lost')
                last_heartbeat = now

        try:
            self._finish(job_id, 'completed', self._scan(mode, progress))
        except Exception:
            self._finish(job_id, 'failed', {'error': '巡检未完成，请检查归档和数据库后重试'})

    def _scan(self, mode, progress):
        with self.store.connect() as db:
            total, last_id, legacy_count = db.execute(
                "SELECT count(*),max(id),count(CASE WHEN path GLOB '@legacy/*' THEN 1 END) FROM media").fetchone()
            health = _health_sql(db)
        progress(0, total)
        summary = {'downloads': Counter(total=0), 'legacy': Counter(total=0)}
        validation = {'downloads': Counter(), 'legacy': Counter()}
        anomalies = {'downloads': [], 'legacy': []}
        ffprobe = shutil.which('ffprobe')
        sizes = defaultdict(list)
        legacy_root = _volume(self.store.legacy) if legacy_count else None
        legacy_seen = False
        cursor = None
        scanned = 0
        while last_id is not None:
            with self.store.connect() as db:
                rows = db.execute(f"""SELECT m.id,m.post_id,m.path,m.kind,{health} FROM media m
                                      WHERE m.id<=? {"AND m.id>?" if cursor is not None else ""}
                                      ORDER BY m.id LIMIT ?""",
                                  (last_id, BATCH) if cursor is None else (last_id, cursor, BATCH)).fetchall()
            if not rows:
                break
            for row in rows:
                old = row['path'].startswith(LEGACY)
                source = 'legacy' if old else 'downloads'
                status, media = _inspect(self.store, row) if not old or legacy_root else ('unavailable', None)
                depth, reason = 'not_checked', '此前已确认媒体损坏' if status == 'corrupt' else None
                if media:
                    status, depth, reason = _verify_file(media, mode, ffprobe)
                validation[source][depth] += 1
                legacy_seen |= old and status in ('ok', 'zero', 'corrupt')
                summary[source]['total'] += 1
                summary[source][status] += 1
                if status not in ('ok', 'unavailable') and len(anomalies[source]) < MAX_FINDINGS:
                    anomalies[source].append({**_public(row), 'status': status, 'validation': depth,
                                              **({'reason': reason} if reason else {})})
                if mode == 'deep' and media and status == 'ok':
                    sizes[media.info.st_size].append(media)
            cursor = rows[-1]['id']
            scanned += len(rows)
            progress(scanned)

        legacy_ok = bool(legacy_root and legacy_seen and _volume(self.store.legacy) == legacy_root)
        exact = defaultdict(list)
        for size, files in sizes.items():
            candidates = [item for item in files if legacy_ok or not item.row['path'].startswith(LEGACY)]
            if len(candidates) < 2:
                continue
            hashes = {}
            for item in candidates:
                key = item.inode, item.info.st_mtime_ns, item.info.st_ctime_ns
                if key not in hashes:
                    hashes[key] = _hash_file(item, progress)
                if digest := hashes[key]:
                    exact[(size, digest)].append(item)
                progress()

        legacy_ok = legacy_ok and _volume(self.store.legacy) == legacy_root
        legacy_warning = None
        if summary['legacy']['total'] and not legacy_ok:
            legacy_warning = '旧归档只读卷未配置、不可访问或疑似脱挂，已跳过旧媒体单文件判定'
            count = summary['legacy']['total']
            summary['legacy'] = {'total': count, 'unavailable': count}
            validation['legacy'] = {'not_checked': count}
            anomalies['legacy'] = []
        groups, group_count, logical_bytes, reclaimable_bytes = [], 0, 0, 0
        for (size, digest), files in exact.items():
            if not legacy_ok:
                files = [item for item in files if not item.row['path'].startswith(LEGACY)]
            if len(files) < 2:
                continue
            group_count += 1
            logical = size * (len(files) - 1)
            logical_bytes += logical
            if len(files) > MAX_MEMBERS or len(groups) >= MAX_GROUPS:
                continue
            keeper, members, reclaimable = _plan(files)
            reclaimable_bytes += reclaimable
            groups.append({'sha256': digest, 'size': size, 'logical_duplicate_bytes': logical,
                           'reclaimable_bytes': reclaimable, 'keeper_media_id': keeper.row['id'], 'members': members})
        findings = anomalies['downloads'] + anomalies['legacy']
        anomaly_total = sum(sum(counts.get(key, 0) for key in (*BAD, 'inaccessible')) for counts in summary.values())
        return {'legacy_warning': legacy_warning, 'summary': summary, 'validation': validation,
                'anomalies': findings[:MAX_FINDINGS],
                'anomaly_total': anomaly_total, 'anomalies_truncated': anomaly_total > MAX_FINDINGS,
                'duplicate_groups': groups, 'duplicate_group_total': group_count,
                'duplicate_groups_truncated': group_count > len(groups),
                'logical_duplicate_bytes': logical_bytes, 'reclaimable_bytes': reclaimable_bytes}

    def _rows(self, identifiers):
        with self.store.connect() as db:
            return _media_rows(db, identifiers)

    @staticmethod
    def _same_record(row, item):
        return row is not None and row['path'] == item['path'] and row['post_id'] == item['post_id']

    @staticmethod
    def _busy(db, keeper, replica, guarded=()):
        files = (keeper.row, replica.row)
        handles = {r['user'].casefold() for r in files} | {r['path'].split('/')[0].casefold() for r in files}
        posts = {r['post_id'] for r in files}

        def matches(task):
            return task['user'].casefold() in handles or task['post_id'] in posts

        return (any(not done.is_set() and matches(task) for task, done in guarded)
                or any(matches(task) for task in db.execute("SELECT user,post_id FROM tasks WHERE status='running'")))

    def dedupe(self, report_id, group_hashes=None, execute=False):
        if type(execute) is not bool:
            raise ValueError('必须明确指定是否执行去重')
        report = self._completed(report_id, 'deep')
        groups = {group['sha256']: group for group in report['duplicate_groups']}
        selected = list(groups) if group_hashes is None else _selection(
            group_hashes, MAX_GROUPS, lambda item: isinstance(item, str) and re.fullmatch(HASH_PATTERN, item))
        result = {'report_id': report_id, 'execute': execute, 'media_ids': [], 'plan': [],
                  'skipped': [], 'reclaimable_bytes': 0, 'released_bytes': 0,
                  'concurrency_warning': '去重使用应用内锁并在替换前复核，仍无法阻止外部程序在短窗口写入。'
                                         '去重期间请避免外部程序同时写入下载目录。'}
        for digest in selected:
            if digest not in groups:
                result['skipped'].append({'sha256': digest, 'reason': 'not_in_report'})
                continue
            self._dedupe_group(groups[digest], execute, result)
        return result

    def _dedupe_group(self, group, execute, result):
        digest = group['sha256']
        entries = {item['media_id']: item for item in group['members']}
        rows = self._rows(entries)
        allowed = {i for i, item in entries.items() if item['role'] == 'candidate'}
        files, hashes = {}, {}

        def skip(media_id, reason):
            result['skipped'].append({'media_id': media_id, 'sha256': digest, 'reason': reason,
                **({'detail': '文件已被外部进程修改或占用，已跳过'} if reason in ('file_changed', 'keeper_changed') else {})})

        for media_id, item in entries.items():
            if item['role'] == 'skipped':
                skip(media_id, item['reason'])
            row = rows.get(media_id)
            if not self._same_record(row, item):
                if media_id in allowed:
                    skip(media_id, 'record_changed')
                continue
            _, file = _inspect(self.store, row)
            if file is not None and file.info.st_size == group['size']:
                key = file.inode, file.info.st_mtime_ns, file.info.st_ctime_ns
                if key not in hashes:
                    hashes[key] = _hash_file(file)
                if hashes[key] == digest:
                    files[media_id] = file
                    continue
            if media_id in allowed:
                skip(media_id, 'file_changed')
        keeper = files.get(group['keeper_media_id'])
        if keeper is None:
            for media_id in allowed & files.keys():
                skip(media_id, 'keeper_changed')
            return
        _, plan, _ = _plan(list(files.values()), keeper, allowed)
        candidates = []
        for item in plan:
            if item['role'] == 'candidate':
                candidates.append((files[item['media_id']], item))
            elif item['media_id'] in allowed:
                skip(item['media_id'], item['reason'])
        if not candidates:
            return

        previewed = defaultdict(list)
        manager = nullcontext(())
        if execute and self.scope_guard:
            if self.scoped:
                files_in_scope = (keeper, *(replica for replica, _ in candidates))
                users = {name.casefold() for file in files_in_scope
                         for name in (file.row['user'], file.row['path'].split('/')[0])}
                manager = self.scope_guard(users)
            else:
                manager = self.scope_guard()
        with manager as guarded:
            for replica, item in candidates:
                media_id = item['media_id']
                with self.store.connect() as db:
                    if execute:
                        # Prevent a new SQLite download claim during the final filesystem swap.
                        db.execute('BEGIN IMMEDIATE')
                    present = db.execute('SELECT id,post_id,path FROM media WHERE id IN (?,?)',
                                         (keeper.row['id'], media_id))
                    if {tuple(row) for row in present} != {
                            (file.row['id'], file.row['post_id'], file.row['path']) for file in (keeper, replica)}:
                        skip(media_id, 'record_changed')
                        continue
                    if self._busy(db, keeper, replica, guarded or ()):
                        skip(media_id, 'active_download')
                        continue
                    if execute:
                        reason, released = _replace_link(self.store, keeper, replica, digest)
                        if reason:
                            skip(media_id, reason)
                            continue
                        result['released_bytes'] += released
                    else:
                        previewed[replica.inode].append(replica.info)
                result['media_ids'].append(media_id)
                result['plan'].append({**item, 'sha256': digest, 'keeper_media_id': keeper.row['id']})
        if execute:
            result['reclaimable_bytes'] = result['released_bytes']
        else:
            result['reclaimable_bytes'] += sum(items[0].st_size for items in previewed.values()
                                               if len(items) == items[0].st_nlink)

    def _healthy_legacy_copy(self, target_row, ffprobe=None):
        if self.store.legacy is None:
            return False
        relative = target_row['path']
        post_id = target_row['post_id']
        name = Path(relative).name
        stem = Path(name).stem if MEDIA_NAME.fullmatch(name) and name.split('_', 1)[0] == post_id else None
        with self.store.connect() as db:
            health = _health_sql(db)
            old = db.execute(f"""SELECT m.path,m.kind,{health} FROM media m
                                 WHERE m.post_id=? AND m.kind=? AND m.path GLOB '@legacy/*'""",
                             (post_id, target_row['kind'])).fetchall()
        return any((row['path'] == LEGACY + relative or stem and Path(row['path']).stem == stem)
                   and (media := _inspect(self.store, row)[1]) and _verify_file(media, 'deep', ffprobe)[0] == 'ok'
                   for row in old)

    def repair(self, report_id, media_ids=None):
        report = self._completed(report_id)
        findings = {item['media_id']: item for item in report['anomalies']}
        identifiers = (_selection(media_ids, MAX_FINDINGS, lambda item: type(item) is int and 0 < item <= SQLITE_MAX)
                       if media_ids is not None
                       else [i for i, item in findings.items() if item['status'] in BAD])
        rows = self._rows(identifiers)
        result = {'queued_tasks': [], 'existing_tasks': [], 'skipped': []}
        posts, corrupt = defaultdict(list), {}
        ffprobe = shutil.which('ffprobe')

        def skip(media_id, reason):
            result['skipped'].append({'media_id': media_id, 'reason': reason})

        for media_id in identifiers:
            row, item = rows.get(media_id), findings.get(media_id)
            if row and row['path'].startswith(LEGACY):
                skip(media_id, 'legacy_readonly')
            elif not item:
                skip(media_id, 'not_in_report')
            elif not self._same_record(row, item):
                skip(media_id, 'record_changed')
            elif item['status'] not in BAD or _direct_path(self.store, row['path'], allow_missing=True) is None:
                skip(media_id, 'unrepairable_path')
            else:
                status, media = _inspect(self.store, row)
                if media:
                    status, _, _ = _verify_file(media, 'deep', ffprobe)
                if status == 'corrupt':
                    marked = media or _inspect(self.store, row, respect_marker=False)[1]
                    if marked:
                        corrupt[media_id] = marked
                post_id = row['post_id']
                if status == 'ok':
                    skip(media_id, 'already_healthy')
                elif status not in BAD:
                    skip(media_id, 'unrepairable_path')
                elif self._healthy_legacy_copy(row, ffprobe):
                    skip(media_id, 'healthy_legacy_copy')
                else:
                    posts[post_id].append(media_id)
        for post_id, ids in posts.items():
            try:
                with self.store.connect() as db:
                    db.execute('BEGIN IMMEDIATE')
                    live = _media_rows(db, ids)
                    selected = []
                    for media_id in ids:
                        row = live.get(media_id)
                        if not self._same_record(row, findings[media_id]):
                            skip(media_id, 'record_changed')
                            continue
                        if media_id in corrupt:
                            snap = corrupt[media_id]
                            path = _direct_path(self.store, row['path'])
                            try:
                                with (_locked_read(path) if path == snap.path else nullcontext()) as stream:
                                    if not stream or not _same_open_file(stream, snap.info) or not _matches_file(path, snap.info):
                                        skip(media_id, 'file_changed')
                                        continue
                                    from .media_assets import file_signature
                                    db.execute("UPDATE media SET health='corrupt',file_sig=? WHERE id=?",
                                               (file_signature(path), media_id))
                            except (OSError, ValueError):
                                skip(media_id, 'file_changed')
                                continue
                        selected.append(row)
                    if not selected:
                        continue
                    url = target(selected[0]['url'])
                    if post_id != url['post_id']:
                        raise ValueError('invalid post')
                    task, existing = self.store.submit(url['url'], source='maintenance_repair', db=db,
                                                       repair_targets=selected)
            except (ValueError, RuntimeError, OSError, sqlite3.Error):
                for media_id in ids:
                    if not any(entry['media_id'] == media_id for entry in result['skipped']):
                        skip(media_id, 'repair_submit_failed')
                continue
            result['existing_tasks' if existing else 'queued_tasks'].append(
                {'id': task['id'], 'post_id': post_id, 'media_ids': [r['id'] for r in selected],
                 **({'pending_repair': True} if task['status'] == 'running' else {})})
        return result


def _selection(items, limit, valid):
    if not isinstance(items, (list, tuple, set, frozenset)) or len(items) > limit or not all(map(valid, items)):
        raise ValueError('无效的巡检选择')
    return list(dict.fromkeys(items))


class _Body(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid')


class _ScanBody(_Body):
    mode: Literal['quick', 'deep'] = 'quick'


_ReportId = Annotated[str, Field(pattern=JOB_ID_PATTERN)]
_GroupHash = Annotated[str, Field(pattern=HASH_PATTERN)]
_MediaId = Annotated[int, Field(gt=0, le=SQLITE_MAX)]


class _DedupeBody(_Body):
    report_id: _ReportId
    group_hashes: list[_GroupHash] | None = Field(default=None, max_length=MAX_GROUPS)
    execute: bool = False


class _RepairBody(_Body):
    report_id: _ReportId
    media_ids: list[_MediaId] | None = Field(default=None, max_length=MAX_FINDINGS)


def register_maintenance_routes(app, service, admin):
    guard = {'dependencies': [Depends(admin)]}

    @app.post('/api/v1/maintenance/scan', **guard)
    def maintenance_scan(body: _ScanBody):
        return service.start_scan(body.mode)

    @app.get('/api/v1/maintenance/report', **guard)
    def maintenance_report():
        return service.get_report()

    @app.post('/api/v1/maintenance/dedupe', **guard)
    def maintenance_dedupe(body: _DedupeBody):
        try:
            return service.dedupe(body.report_id, body.group_hashes, body.execute)
        except _ReportUnavailable as exc:
            raise HTTPException(exc.status, str(exc)) from None

    @app.post('/api/v1/maintenance/repair', **guard)
    def maintenance_repair(body: _RepairBody):
        try:
            return service.repair(body.report_id, body.media_ids)
        except _ReportUnavailable as exc:
            raise HTTPException(exc.status, str(exc)) from None
