"""Bounded, metadata-only inspection. Findings cannot feed existing repair actions."""

import os
import re
import sqlite3
import stat
import sys
import threading
import time
import uuid
from collections import Counter
from contextlib import ExitStack, contextmanager
from hashlib import sha256
from pathlib import Path

from fastapi import Depends
from pydantic import BaseModel, ConfigDict

from .library import KINDS, MEDIA_NAME
from .media_maintenance import BATCH, LEGACY, _parts, _stamp, _volume, _windows_handle
from .removal import HANDLE_FOLDER, path_key, reparse

KINDS_OF_ISSUE = ('missing', 'zero', 'orphan', 'invalid')
MAX_CANDIDATES = 4096


@contextmanager
def _read_snapshot(path, expired=lambda: False):
    # query_only cannot prevent a writable last connection from checkpointing on close.
    # Use native read-only with normal WAL visibility, not immutable or exclusive locking.
    db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=.25)
    try:
        db.execute('PRAGMA query_only=ON')
        db.execute('PRAGMA temp_store=MEMORY')
        permitted = {sqlite3.SQLITE_READ, sqlite3.SQLITE_SELECT, sqlite3.SQLITE_TRANSACTION}

        def authorize(action, first, second, *_):
            if (action in permitted or action == sqlite3.SQLITE_PRAGMA and (first, second) == ('data_version', None)
                    or action == sqlite3.SQLITE_FUNCTION and second == 'glob'):
                return sqlite3.SQLITE_OK
            return sqlite3.SQLITE_DENY

        db.set_authorizer(authorize)
        db.set_progress_handler(expired, 1000)
        db.execute('BEGIN')
        yield db
    finally:
        db.close()


class _UnsafePath(Exception):
    pass


class _Budget(Exception):
    pass


class _Directory:
    """A Linux dirfd or a Windows directory pinned against replacement during access."""

    def __init__(self, path, stack, parent=None):
        self.path = path
        self.fd = None
        info = parent.info(path.name) if parent else path.lstat()
        if reparse(info) or not stat.S_ISDIR(info.st_mode):
            raise _UnsafePath
        if os.name == 'nt':
            # FILE_READ_ATTRIBUTES, share read/write, BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
            kernel, handle = _windows_handle(path, 0x80, share=3, flags=0x02200000)
            stack.callback(kernel.CloseHandle, handle)
            pinned = path.lstat()
        else:
            self.fd = os.open(path.name if parent else path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                              dir_fd=parent.fd if parent else None)
            stack.callback(os.close, self.fd)
            pinned = os.fstat(self.fd)
        self.identity = pinned.st_dev, pinned.st_ino
        if not pinned.st_ino or self.identity != (info.st_dev, info.st_ino) or reparse(pinned):
            raise _UnsafePath

    def info(self, name):
        if self.fd is None:
            return (self.path / name).lstat()
        return os.stat(name, dir_fd=self.fd, follow_symlinks=False)

    def entries(self):
        if self.fd is None:
            return os.scandir(self.path)
        # An independent directory offset lets the same anchored volume be checked twice.
        fd = os.open('.', os.O_RDONLY | os.O_DIRECTORY, dir_fd=self.fd)
        try:
            return os.scandir(fd)
        finally:
            os.close(fd)

    def unchanged(self):
        info = self.path.lstat()
        return not reparse(info) and (info.st_dev, info.st_ino) == self.identity


def _root(path, stack):
    with ExitStack() as guard:
        current = None
        for part in (*reversed(path.parents), path):
            current = _Directory(part, guard, current)
        stack.enter_context(guard.pop_all())
    return current


def _controlled_name(name):
    return os.path.splitext(name)[1].lower() in KINDS and bool(MEDIA_NAME.fullmatch(name))


def _reserved(name):
    return os.name == 'nt' and (Path(name).is_reserved() or any(c in name for c in '<>"|?*'))


class _Scope:
    def __init__(self, source, path):
        self.name, self.path = source, path
        self.root = None
        self.refs = self.files = 0
        self.samples = []
        self.counts = Counter()
        self.notes = set()
        self.no_orphans = False
        self.skipped = False
        self.candidates = {}
        self.counted = set()

    def limit(self, reason):
        self.no_orphans = True
        self.notes.add(reason)

    def skip(self, reason):
        self.skipped = True
        self.limit(reason)
        self.refs = self.files = 0
        self.samples.clear()
        self.counts.clear()

    def issue(self, kind, max_issues, *, relative=None, media_id=None):
        self.counts[kind] += 1
        if len(self.samples) < max_issues:
            item = {'source': self.name, 'kind': kind}
            if media_id is not None:
                item['media_id'] = media_id
            if relative is not None:
                item['path'] = relative
            self.samples.append(item)

    def public(self):
        return {'coverage': 'skipped' if self.skipped else 'partial' if self.notes else 'complete',
                'reasons': sorted(self.notes), 'references_checked': None if self.skipped else self.refs,
                'files_checked': None if self.skipped else self.files,
                'counts': {key: None if self.skipped or key == 'orphan' and self.no_orphans else self.counts[key]
                           for key in KINDS_OF_ISSUE}}


def _reference(root, parts):
    with ExitStack() as guard:
        folder = _Directory(root.path / parts[0], guard, root)
        if folder.identity[0] != root.identity[0]:
            raise _UnsafePath
        info = folder.info(parts[1])
        if reparse(info) or info.st_dev != root.identity[0]:
            raise _UnsafePath
        return info if stat.S_ISREG(info.st_mode) else None


def _attributed_parts(relative):
    parts = _parts(relative) if isinstance(relative, str) and len(relative) <= 4096 + len(LEGACY) else None
    if parts and len(parts) == 2 and HANDLE_FOLDER.fullmatch(parts[0]) and not any(map(_reserved, parts)):
        return parts
    return None


def _legacy_witness(db, scope, tick, max_refs, mounts):
    cursor = db.execute("SELECT path FROM media WHERE path GLOB '@legacy/*' LIMIT ?", (max_refs,))
    try:
        for (path,) in cursor:
            tick()
            parts = _attributed_parts(path)
            if parts and not any(scope.root.path.joinpath(*parts[:n]) in mounts for n in (1, 2)):
                try:
                    if _reference(scope.root, parts) is not None:
                        return True
                except (OSError, _UnsafePath, ValueError):
                    continue
        return False
    finally:
        cursor.close()


def _inventory(db, scope, active, tick, max_entries, mounts):
    batch = []
    prefix = LEGACY if scope.name == 'legacy' else ''
    root = scope.root
    visited = 0

    def entry():
        nonlocal visited
        tick()
        if visited >= max_entries:
            raise _Budget('entry_limit')
        visited += 1

    def flush():
        if not batch:
            return
        params = [prefix + name for name, _ in batch]
        placeholders = ','.join('?' for _ in params)
        indexed = {row[0] for row in db.execute(f'SELECT path FROM media WHERE path IN ({placeholders})', params)}
        for path, info in batch:
            if prefix + path in indexed:
                continue
            if not info.st_ino or info.st_nlink != 1:
                # A multi-link directory entry is not a reliable predicate for an unreferenced file.
                scope.notes.add('hardlinks_skipped')
                continue
            if len(scope.candidates) >= MAX_CANDIDATES:
                raise _Budget('candidate_limit')
            scope.candidates[info.st_dev, info.st_ino] = (path, _stamp(info))
        batch.clear()

    try:
        with root.entries() as authors:
            for author in authors:
                entry()
                name = author.name
                if not HANDLE_FOLDER.fullmatch(name) or _reserved(name):
                    continue
                if root.path / name in mounts:
                    scope.limit('unsafe_scope')
                    continue
                info = root.info(name)
                if reparse(info):
                    scope.notes.add('links_skipped')
                    continue
                if not stat.S_ISDIR(info.st_mode):
                    continue
                if info.st_dev != root.identity[0]:
                    scope.limit('unsafe_scope')
                    continue
                if name.lower() in active:
                    scope.notes.add('active_authors')
                    continue
                with ExitStack() as guard:
                    folder = _Directory(root.path / name, guard, root)
                    if folder.identity != (info.st_dev, info.st_ino):
                        raise _UnsafePath
                    with folder.entries() as entries:
                        for leaf in entries:
                            entry()
                            if not _controlled_name(leaf.name):
                                continue
                            if folder.path / leaf.name in mounts:
                                scope.limit('unsafe_scope')
                                continue
                            info = folder.info(leaf.name)
                            if reparse(info):
                                scope.notes.add('links_skipped')
                            elif info.st_dev != root.identity[0]:
                                scope.limit('unsafe_scope')
                            elif stat.S_ISREG(info.st_mode):
                                scope.files += 1
                                batch.append((name + '/' + leaf.name, info))
                                if len(batch) >= BATCH:
                                    flush()
                    if not folder.unchanged():
                        raise _UnsafePath
        flush()
    except _Budget as exc:
        scope.limit(str(exc))
    except (OSError, _UnsafePath, ValueError):
        scope.limit('inventory_unavailable')


def _mount_path(raw):
    def decode(match):
        token = match[1]
        if token not in (b'040', b'011', b'012', b'134'):
            raise ValueError('invalid mount escape')
        return bytes((int(token, 8),))

    value = re.sub(rb'\\([0-7]{3})|\\', decode, raw)
    if (not value.startswith(b'/') or b'\0' in value
            or value != b'/' and any(part in (b'', b'.', b'..') for part in value[1:].split(b'/'))):
        raise ValueError('invalid mount path')
    return os.fsdecode(value)


def _parse_mountinfo(raw):
    mounts, seen = {}, set()
    try:
        for line in raw.splitlines():
            fields = line.split()
            separator = fields.index(b'-', 6)
            mount, parent, device, inside, point = fields[:5]
            major, minor = device.split(b':')
            if (len(fields) != separator + 4 or not all(field.isdigit() for field in (mount, parent, major, minor))):
                return None
            mount, parent, major, minor = map(int, (mount, parent, major, minor))
            if mount <= 0 or mount in seen or parent <= 0:
                return None
            seen.add(mount)
            point, inside = Path(_mount_path(point)), _mount_path(inside)
            # Never choose a member of a stacked mount path by line order.
            mounts[point] = None if point in mounts else (mount, major, minor, parent, inside)
    except (ValueError, OSError):
        return None
    return mounts if Path('/') in mounts else None


def _mount_paths():
    if not sys.platform.startswith('linux'):
        return {}
    try:
        return _parse_mountinfo(Path('/proc/self/mountinfo').read_bytes())
    except OSError:
        return None


def _descriptor_mount(directory):
    if directory.fd is None:
        return None
    try:
        raw = Path(f'/proc/self/fdinfo/{directory.fd}').read_bytes()
        ids = re.findall(rb'^mnt_id:[ \t]+([0-9]+)$', raw, re.MULTILINE)
        device = directory.identity[0]
        return (int(ids[0]), os.major(device), os.minor(device)) if len(ids) == 1 else None
    except (OSError, ValueError):
        return None


def _legacy_mount(directory, mounts):
    if mounts is None or directory.path == directory.path.parent:
        return None
    identity = mounts.get(directory.path)
    return identity if identity is not None and _descriptor_mount(directory) == identity[:3] else None


def _mounts_changed(path, before, after):
    if after is None:
        return True
    if before == after:
        return False
    absent = object()
    return any((mount.is_relative_to(path) or path.is_relative_to(mount))
               and before.get(mount, absent) != after.get(mount, absent)
               for mount in before.keys() | after.keys())


def _check_refs(db, scopes, active, tick, max_refs, max_issues, mounts):
    count, full = 0, True
    for media_id, raw in db.execute('SELECT id,path FROM media ORDER BY id LIMIT ?', (max_refs + 1,)):
        try:
            tick()
            if count >= max_refs:
                raise _Budget('reference_limit')
        except _Budget as exc:
            for scope in scopes.values():
                if not scope.skipped:
                    scope.limit(str(exc))
            full = False
            break
        count += 1
        legacy = isinstance(raw, str) and raw.startswith(LEGACY)
        scope = scopes['legacy' if legacy else 'downloads']
        if scope.skipped:
            continue
        scope.refs += 1
        parts = _attributed_parts(raw)
        if not parts:
            scope.issue('invalid', max_issues, media_id=media_id)
            # Unsound spellings could alias an in-scope path. Never resolve them through unknown directories.
            if isinstance(raw, str) and '\0' not in raw:
                scope.limit('alias_unverified')
            continue
        if parts[0].lower() in active and not legacy:
            scope.notes.add('active_authors')
            scope.refs -= 1
            continue
        relative = '/'.join(parts)
        public_path = relative if _controlled_name(parts[1]) else None
        try:
            if any(scope.root.path.joinpath(*parts[:n]) in mounts for n in (1, 2)):
                raise _UnsafePath
            info = _reference(scope.root, parts)
        except FileNotFoundError:
            info = False
        except (NotADirectoryError, _UnsafePath, ValueError):
            scope.issue('invalid', max_issues, relative=public_path, media_id=media_id)
            scope.limit('alias_unverified')
            continue
        except OSError:
            scope.limit('reference_unavailable')
            scope.refs -= 1
            continue
        if info is None:
            scope.issue('invalid', max_issues, relative=public_path, media_id=media_id)
        elif info is False:
            token = 'missing', sha256(os.fsencode(path_key(relative))).digest()
            if token not in scope.counted:
                scope.counted.add(token)
                scope.issue('missing', max_issues, relative=public_path, media_id=media_id)
        else:
            identity = info.st_dev, info.st_ino
            scope.candidates.pop(identity, None)
            if info.st_size == 0:
                token = 'zero', identity if info.st_ino else sha256(os.fsencode(path_key(relative))).digest()
                if token not in scope.counted:
                    scope.counted.add(token)
                    scope.issue('zero', max_issues, relative=public_path, media_id=media_id)
    return full


def _verify_inventory(scope, tick):
    if scope.no_orphans:
        return
    try:
        for relative, stamp in scope.candidates.values():
            tick()
            info = _reference(scope.root, relative.split('/'))
            if info is None or _stamp(info) != stamp or info.st_nlink != 1:
                scope.limit('inventory_changed')
                return
    except _Budget as exc:
        scope.limit(str(exc))
        return
    except (OSError, _UnsafePath, ValueError):
        scope.limit('inventory_changed')
        return

def _report_orphans(scope, max_issues):
    if scope.no_orphans:
        return
    for relative, stamp in scope.candidates.values():
        scope.issue('orphan', max_issues, relative=relative)
        if stamp[2] == 0:
            scope.issue('zero', max_issues, relative=relative)


def scan_library(store, *, max_refs=80_000, max_entries=100_000, max_issues=120, seconds=12):
    started = time.monotonic()
    scopes = {name: _Scope(name, root) for name, root in (('downloads', store.downloads), ('legacy', store.legacy))}
    downloads, legacy = scopes.values()
    full = True

    def expired():
        return time.monotonic() - started >= seconds

    def tick():
        if expired():
            raise _Budget('time_limit')

    require_mount = sys.platform.startswith('linux')
    mounts = _mount_paths()
    with ExitStack() as guard:
        for scope in scopes.values():
            try:
                if scope.path is None:
                    scope.skip('not_configured')
                elif legacy.path is not None and (downloads.path.is_relative_to(legacy.path)
                                                  or legacy.path.is_relative_to(downloads.path)):
                    scope.skip('unsafe_scope')
                elif scope.path.is_relative_to(store.config) or store.config.is_relative_to(scope.path):
                    scope.skip('unsafe_scope')
                elif mounts is None:
                    scope.skip('mount_status_unavailable')
                elif scope is legacy and require_mount and mounts.get(scope.path) is None:
                    scope.skip('legacy_unverified')
                elif any(path in mounts and mounts[path] is None for path in (scope.path, *scope.path.parents)):
                    scope.skip('legacy_unverified' if scope is legacy else 'mount_status_unavailable')
                else:
                    scope.root = _root(scope.path, guard)
            except (OSError, _UnsafePath, ValueError):
                scope.skip('root_unavailable')
        if downloads.root and legacy.root and downloads.root.identity == legacy.root.identity:
            downloads.skip('unsafe_scope')
            legacy.skip('unsafe_scope')
        mount = None
        if require_mount and not legacy.skipped:
            mount = _legacy_mount(legacy.root, mounts)
            if mount is None:
                legacy.skip('legacy_unverified')
        marker = _volume(legacy.path, legacy.root.entries) if not legacy.skipped else None
        witnessed = False
        try:
            with _read_snapshot(store.path, expired) as db:
                # data_version is connection-local. Recheck after ending the snapshot below.
                revision = db.execute('PRAGMA data_version').fetchone()[0]
                users = db.execute("SELECT user FROM tasks WHERE status='running' LIMIT 4097").fetchall()
                active = {user.lower() for (user,) in users}
                if len(users) > 4096:
                    downloads.skip('active_scope_unknown')
                if not legacy.skipped:
                    witnessed = bool(marker and _legacy_witness(db, legacy, tick, max_refs, mounts))
                    if not witnessed:
                        legacy.skip('legacy_unverified')
                for scope in scopes.values():
                    if not scope.skipped:
                        _inventory(db, scope, active if scope is downloads else (), tick, max_entries, mounts)
                full = _check_refs(db, scopes, active, tick, max_refs, max_issues, mounts)
                for scope in scopes.values():
                    if not scope.skipped:
                        _verify_inventory(scope, tick)
                db.execute('ROLLBACK')
                changed = db.execute('PRAGMA data_version').fetchone()[0] != revision
        except (sqlite3.Error, _Budget):
            if not expired():
                raise
            full = False
            changed = False
            for scope in scopes.values():
                if not scope.skipped:
                    scope.limit('time_limit')
        end_mounts = _mount_paths() if require_mount and mounts is not None else mounts
        if not legacy.skipped and (not witnessed
                                   or require_mount and _legacy_mount(legacy.root, end_mounts) != mount
                                   or _volume(legacy.path, legacy.root.entries) != marker
                                   or legacy.notes & {'reference_unavailable', 'inventory_unavailable', 'unsafe_scope'}):
            legacy.skip('legacy_unverified')
        for scope in scopes.values():
            if not scope.skipped:
                try:
                    if not scope.root.unchanged():
                        raise _UnsafePath
                except (OSError, _UnsafePath):
                    scope.skip('root_changed')
                    continue
                if _mounts_changed(scope.path, mounts, end_mounts):
                    scope.skip('root_changed')
                    continue
                if changed:
                    scope.limit('index_changed')
                _report_orphans(scope, max_issues)

    issues = [item for scope in scopes.values() for item in scope.samples][:max_issues]
    counts = sum(sum(scope.counts.values()) for scope in scopes.values())
    return {'roots': {key: scope.public() for key, scope in scopes.items()},
            'references_checked': sum(scope.refs for scope in scopes.values()),
            'files_checked': sum(scope.files for scope in scopes.values()),
            'duration_ms': round((time.monotonic() - started) * 1000),
            'truncated': not full or any(scope.notes & {'entry_limit', 'candidate_limit', 'time_limit'}
                                         for scope in scopes.values()),
            'samples_omitted': len(issues) < counts, 'issues': issues}


class LibraryHealthService:
    def __init__(self, store, *, scan=None):
        self.lock = threading.Lock()
        self.scan = scan if scan is not None else lambda: scan_library(store)
        self.current = {'status': 'idle'}

    def status(self):
        with self.lock:
            return self.current

    def start(self):
        with self.lock:
            if self.current['status'] == 'running':
                return self.current
            job = {'status': 'running', 'job_id': uuid.uuid4().hex}
            self.current = job
        try:
            threading.Thread(target=self._run, args=(job,), daemon=True, name='xarchive-library-health').start()
        except Exception:
            return self._finish(job, 'failed')
        return job

    def _finish(self, job, status, **payload):
        with self.lock:
            if self.current is job:
                self.current = {**job, 'status': status, **payload}
            return self.current

    def _run(self, job):
        status, payload = 'failed', {}
        try:
            payload = {'report': self.scan()}
            status = 'completed'
        except Exception:
            # Do not surface database errors, filenames or exception details in API or thread logs.
            pass
        finally:
            self._finish(job, status, **payload)


class _StartBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


def register_library_health_routes(app, service, admin):
    guard = {'dependencies': [Depends(admin)]}

    @app.post('/api/v1/maintenance/library-health', **guard)
    def library_health_start(body: _StartBody | None = None):
        return service.start()

    @app.get('/api/v1/maintenance/library-health', **guard)
    def library_health_status():
        return service.status()
