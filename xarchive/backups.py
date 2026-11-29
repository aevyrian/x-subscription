"""Online SQLite snapshots and administrator-only backup management."""

import json
import logging
import os
import re
import shutil
import sqlite3
import stat
import tempfile
import threading
from collections import Counter
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

from fastapi import Depends, HTTPException
from starlette.responses import FileResponse, Response

BEIJING = timezone(timedelta(hours=8), 'Asia/Shanghai')
_BACKUP_ID = re.compile(r'archive-\d{8}-\d{6}(?:-\d{2})?\.sqlite3', re.ASCII)
_MIN_FREE = 64 * 1024 * 1024
_log = logging.getLogger(__name__)


class BackupError(Exception):
    pass


class BackupBusyError(BackupError):
    pass


class BackupNotFoundError(BackupError):
    pass


class BackupUnverifiedError(BackupError):
    pass


def _now():
    return datetime.now(UTC)


def _is_reparse(info):
    return bool(getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _file_stat(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or _is_reparse(info) or info.st_nlink != 1:
        raise FileNotFoundError(path.name)
    return info


def _quick_check(db, description):
    try:
        if db.execute('PRAGMA quick_check').fetchall() == [('ok',)]:
            return
    except sqlite3.DatabaseError as exc:
        raise BackupError(f'{description}未通过 SQLite 快速校验') from exc
    raise BackupError(f'{description}未通过 SQLite 快速校验')


class BackupService:
    def __init__(self, store, *, retain=7, schedule_hour=3, schedule_minute=30):
        if retain < 1 or not 0 <= schedule_hour <= 23 or not 0 <= schedule_minute <= 59:
            raise ValueError('备份数量或计划时间无效')
        self.store = store
        self.directory = store.config / 'backups'
        self.retain = retain
        self.schedule_hour = schedule_hour
        self.schedule_minute = schedule_minute
        self._generation = threading.Lock()
        self._state_lock = threading.Lock()
        self._leases = Counter()
        self._task = {'running': False, 'started_at': None, 'finished_at': None,
                      'last_backup_id': None, 'error': None}
        self._last_auto_date = None
        self._scheduler = None
        self._stop_event = threading.Event()

    def _directory_exists(self, *, create=False):
        if create:
            self.directory.mkdir(mode=0o700, exist_ok=True)
        try:
            info = self.directory.lstat()
        except FileNotFoundError:
            return False
        if not stat.S_ISDIR(info.st_mode) or _is_reparse(info):
            raise BackupError('备份目录不是安全的本地目录')
        return True

    @staticmethod
    def _manifest_path(path):
        return path.with_suffix('.sqlite3.json')

    def _entry(self, path):
        info = _file_stat(path)
        stamp = datetime.strptime(path.name[8:23], '%Y%m%d-%H%M%S').replace(tzinfo=UTC)
        item = {'id': path.name, 'created_at': stamp.isoformat(), 'size': info.st_size,
                'verified_at': None, 'status': 'pending'}
        manifest = self._manifest_path(path)
        try:
            _file_stat(manifest)
            data = json.loads(manifest.read_text(encoding='utf-8'))
            if (data['id'] != path.name or data['size'] != info.st_size or data['mtime_ns'] != info.st_mtime_ns
                    or data['status'] != 'verified'):
                raise ValueError('快照元数据不匹配')
            created = datetime.fromisoformat(data['created_at'])
            verified = datetime.fromisoformat(data['verified_at'])
            if (created.tzinfo is None or verified.tzinfo is None
                    or created.replace(microsecond=0).astimezone(UTC) != stamp or verified < created):
                raise ValueError('快照校验时间无效')
            item.update(created_at=created.astimezone(UTC).isoformat(),
                        verified_at=verified.astimezone(UTC).isoformat(), status='verified')
        except FileNotFoundError:
            if os.path.lexists(manifest):
                item['status'] = 'corrupt'
        except (KeyError, TypeError, ValueError):
            item['status'] = 'corrupt'
        return item

    def _list_locked(self):
        if not self._directory_exists():
            return []
        rows = []
        for path in sorted(self.directory.iterdir(), key=lambda p: p.stem, reverse=True):
            if _BACKUP_ID.fullmatch(path.name):
                try:
                    rows.append(self._entry(path))
                except (FileNotFoundError, ValueError):
                    continue
        return rows

    def list_backups(self):
        with self._state_lock:
            return self._list_locked()

    def _lookup(self, backup_id):
        if _BACKUP_ID.fullmatch(backup_id) and self._directory_exists():
            path = self.directory / backup_id
            try:
                return path, self._entry(path)
            except (FileNotFoundError, ValueError):
                pass
        raise BackupNotFoundError('备份不存在')

    def _delete_locked(self, path):
        path.unlink()
        manifest = self._manifest_path(path)
        try:
            _file_stat(manifest)
            manifest.unlink()
        except FileNotFoundError:
            pass

    def delete_backup(self, backup_id):
        with self._state_lock:
            path, _ = self._lookup(backup_id)
            if self._leases[backup_id]:
                raise BackupBusyError('备份正在下载')
            self._delete_locked(path)

    @contextmanager
    def read_lease(self, backup_id):
        with self._state_lock:
            path, item = self._lookup(backup_id)
            if item['status'] != 'verified':
                raise BackupUnverifiedError('备份未通过校验，不能下载')
            self._leases[backup_id] += 1
        try:
            yield path
        finally:
            with self._state_lock:
                self._leases[backup_id] -= 1
                if not self._leases[backup_id]:
                    del self._leases[backup_id]
                    self._rotate_locked()

    def _rotate_locked(self):
        try:
            # Keep the latest verified snapshots even if a partial publication is present.
            verified = [item for item in self._list_locked() if item['status'] == 'verified']
            for item in verified[self.retain:]:
                if not self._leases[item['id']]:
                    try:
                        self._delete_locked(self.directory / item['id'])
                    except OSError as exc:
                        _log.warning('备份轮转删除失败 (%s)', type(exc).__name__)
        except (OSError, BackupError) as exc:
            _log.warning('备份轮转读取失败 (%s)', type(exc).__name__)

    def _snapshot_path(self, created):
        stem = created.strftime('archive-%Y%m%d-%H%M%S')
        for index in range(100):
            suffix = f'-{index:02d}' if index else ''
            path = self.directory / f'{stem}{suffix}.sqlite3'
            if not os.path.lexists(path) and not os.path.lexists(self._manifest_path(path)):
                return path
        raise BackupError('同一秒内的备份编号已用完，请稍后重试')

    def _create_snapshot(self):
        self._directory_exists(create=True)
        source = self.store.path
        temp_db = temp_manifest = None
        try:
            with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True, timeout=15)) as db:
                page_count = db.execute('PRAGMA page_count').fetchone()[0]
                page_size = db.execute('PRAGMA page_size').fetchone()[0]
                size = max(source.stat().st_size, page_count * page_size)
                if shutil.disk_usage(self.directory).free < max(_MIN_FREE, (size * 22 + 9) // 10):
                    raise BackupError('备份分区可用空间不足')
                _quick_check(db, '源数据库')
                created = _now()
                fd, name = tempfile.mkstemp(prefix='.snapshot-', suffix='.tmp', dir=self.directory)
                temp_db = Path(name)
                os.close(fd)
                db.execute('VACUUM INTO ?', (str(temp_db),))

            with closing(sqlite3.connect(temp_db)) as snapshot:
                _quick_check(snapshot, '备份快照')
                if snapshot.execute('PRAGMA foreign_key_check').fetchone() is not None:
                    raise BackupError('备份快照未通过外键校验')
                if snapshot.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='posts_fts'").fetchone():
                    try:
                        snapshot.execute("INSERT INTO posts_fts(posts_fts, rank) VALUES ('integrity-check', 1)")
                    except sqlite3.Error as exc:
                        raise BackupError('备份快照未通过全文索引校验') from exc
                    finally:
                        snapshot.rollback()

            with temp_db.open('r+b') as file:
                os.fsync(file.fileno())
                info = os.fstat(file.fileno())
            path = self._snapshot_path(created)
            item = {'id': path.name, 'created_at': created.isoformat(), 'size': info.st_size,
                    'verified_at': max(created, _now()).isoformat(), 'status': 'verified'}
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', prefix='.snapshot-', suffix='.tmp',
                                             dir=self.directory, delete=False) as file:
                temp_manifest = Path(file.name)
                json.dump({**item, 'mtime_ns': info.st_mtime_ns}, file)
                file.flush()
                os.fsync(file.fileno())
            with self._state_lock:
                os.replace(temp_db, path)
                try:
                    os.replace(temp_manifest, self._manifest_path(path))
                except BaseException:
                    path.unlink(missing_ok=True)
                    raise
                self._rotate_locked()
                return item
        finally:
            if temp_db is not None:
                temp_db.unlink(missing_ok=True)
                for suffix in ('-journal', '-wal', '-shm'):
                    temp_db.with_name(temp_db.name + suffix).unlink(missing_ok=True)
            if temp_manifest is not None:
                temp_manifest.unlink(missing_ok=True)

    def _claim(self, automatic_for=None):
        with self._state_lock:
            if automatic_for is not None:
                if (self._stop_event.is_set() or self._last_auto_date == automatic_for
                        or self._has_success(self._list_locked(), automatic_for)):
                    return False
            if not self._generation.acquire(blocking=False):
                raise BackupBusyError('已有备份任务在运行')
            if automatic_for is not None:
                self._last_auto_date = automatic_for
            self._task.update(running=True, started_at=_now().isoformat(), finished_at=None, error=None)
            return True

    def _finish(self, *, item=None, error=None):
        with self._state_lock:
            self._task.update(running=False, finished_at=_now().isoformat(), error=error)
            if item is not None:
                self._task['last_backup_id'] = item['id']
            self._generation.release()

    def _run_claimed(self):
        item, error = None, '备份未完成'
        try:
            item = self._create_snapshot()
            error = None
            return item
        except BackupError as exc:
            error = str(exc)
            raise
        except Exception as exc:
            error = '无法完成数据库备份，请检查磁盘和数据库'
            raise BackupError(error) from exc
        finally:
            self._finish(item=item, error=error)

    def _run_background(self):
        try:
            self._run_claimed()
        except BackupError as exc:
            _log.warning('备份失败：%s', exc)

    def create_backup(self):
        """Synchronously create a verified snapshot, or raise BackupBusyError."""
        self._claim()
        return self._run_claimed()

    def trigger_backup(self):
        """Claim the job before spawning so concurrent requests get a conflict."""
        self._claim()
        try:
            threading.Thread(target=self._run_background, name='xarchive-backup-manual', daemon=True).start()
        except Exception as exc:
            self._finish(error='无法启动备份任务')
            raise BackupError('无法启动备份任务') from exc

    @staticmethod
    def _has_success(items, day):
        return any(item['status'] == 'verified'
                   and datetime.fromisoformat(item['verified_at']).astimezone(BEIJING).date() == day for item in items)

    def _today_slot(self, now):
        return now.replace(hour=self.schedule_hour, minute=self.schedule_minute, second=0, microsecond=0)

    def status(self):
        with self._state_lock:
            items = self._list_locked()
            now = _now().astimezone(BEIJING)
            slot = self._today_slot(now)
            if self._last_auto_date == now.date() or self._has_success(items, now.date()):
                slot += timedelta(days=1)
            return {'items': items, 'task': dict(self._task),
                    'schedule': {'enabled': self._scheduler is not None and self._scheduler.is_alive()
                                 and not self._stop_event.is_set(), 'timezone': BEIJING.tzname(None),
                                 'hour': self.schedule_hour, 'minute': self.schedule_minute, 'retain': self.retain,
                                 'next_run_at': max(slot, now).isoformat()},
                    'notice': '快照包含数据库中的账号和其他私密信息，不含媒体文件。请妥善保管，不要公开分享。'}

    def _run_scheduled_backup(self):
        now = _now().astimezone(BEIJING)
        try:
            if now >= self._today_slot(now) and self._claim(automatic_for=now.date()):
                self._run_background()
        except BackupBusyError:
            pass
        except (BackupError, OSError) as exc:
            _log.warning('自动备份检查失败 (%s)', type(exc).__name__)

    def _schedule(self):
        while not self._stop_event.is_set():
            self._run_scheduled_backup()
            now = _now().astimezone(BEIJING)
            seconds = (self._today_slot(now) - now).total_seconds()
            self._stop_event.wait(min(seconds, 60) if seconds > 0 else 60)

    def start(self):
        with self._state_lock:
            if self._scheduler is None or not self._scheduler.is_alive():
                self._stop_event.clear()
                self._scheduler = threading.Thread(target=self._schedule, name='xarchive-backup-scheduler', daemon=True)
                self._scheduler.start()

    def stop(self):
        """Stop scheduling new work without interrupting any SQLite snapshot in progress."""
        with self._state_lock:
            self._stop_event.set()
            scheduler = self._scheduler
        if scheduler is not None:
            scheduler.join(timeout=1)


def _http_error(exc):
    if isinstance(exc, BackupNotFoundError):
        return HTTPException(404, str(exc))
    if isinstance(exc, (BackupBusyError, BackupUnverifiedError)):
        return HTTPException(409, str(exc))
    return HTTPException(503, '暂时无法管理数据库备份，请检查磁盘和备份目录')


class _BackupDownload(Response):
    def __init__(self, service, backup_id):
        super().__init__()
        self.service = service
        self.backup_id = backup_id

    async def __call__(self, scope, receive, send):
        # Do not release a lease while a server still owns a deferred path send.
        scope = {**scope, 'extensions': {k: v for k, v in scope.get('extensions', {}).items()
                                        if k != 'http.response.pathsend'},
                 'headers': [(k, v) for k, v in scope['headers'] if k != b'range']}
        lease = self.service.read_lease(self.backup_id)
        try:
            path = lease.__enter__()
        except (BackupError, OSError) as exc:
            raise _http_error(exc) from exc
        try:
            response = FileResponse(path, filename=path.name, media_type='application/vnd.sqlite3',
                                    headers={'Cache-Control': 'private, no-store', 'Accept-Ranges': 'none'})
            await response(scope, receive, send)
        finally:
            lease.__exit__(None, None, None)


def register_backup_routes(app, service, admin):
    @app.get('/api/v1/backups', dependencies=[Depends(admin)])
    def list_backups():
        try:
            return service.status()
        except (BackupError, OSError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/v1/backups', status_code=202, dependencies=[Depends(admin)])
    def start_backup():
        try:
            service.trigger_backup()
            return {'status': 'accepted'}
        except (BackupError, OSError) as exc:
            raise _http_error(exc) from exc

    @app.get('/api/v1/backups/{backup_id}/download', dependencies=[Depends(admin)])
    def download_backup(backup_id: str):
        return _BackupDownload(service, backup_id)

    @app.delete('/api/v1/backups/{backup_id}', dependencies=[Depends(admin)])
    def delete_backup(backup_id: str):
        try:
            service.delete_backup(backup_id)
            return {'ok': True}
        except (BackupError, OSError) as exc:
            raise _http_error(exc) from exc
