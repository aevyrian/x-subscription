"""Shared task presentation and transactional bulk-operation contracts."""

import json
import math
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from threading import Lock, Timer

from .store import ACTIVE, LOCAL_TIME, Store, _public_task_fields, in_update_window, task_selection


_STATUS = {
    'queued': '排队中', 'running': '下载中', 'retry': '待重试', 'awaiting_confirmation': '待确认',
    'succeeded': '已完成', 'failed': '失败', 'cancelled': '已取消',
}
_ACTIONS = {
    'cancel': (*ACTIVE, 'failed', 'awaiting_confirmation'),
    'retry': ('failed', 'cancelled', 'retry'),
    'delete': ('succeeded', 'failed', 'cancelled'),
}
_RETRY_BLOCKERS = """
    CASE WHEN t.status IN ('failed','cancelled','retry') THEN EXISTS (
        SELECT 1 FROM tasks other WHERE other.id!=t.id
        AND other.status IN ('queued','running','retry','awaiting_confirmation')
        AND ((other.url=t.url AND (other.task_kind=t.task_kind OR 'legacy' IN (other.task_kind,t.task_kind)))
          OR (other.post_id=t.post_id AND 'maintenance_repair' IN (other.source,t.source)))
    ) ELSE 0 END AS retry_blocked
"""


def _retry_allowed(task):
    return task['status'] in _ACTIONS['retry'] and not (
        task.get('task_kind') == 'history' and task.get('history_choice') == 'skip')


def _time_label(timestamp):
    return datetime.fromtimestamp(timestamp, LOCAL_TIME).strftime('%Y-%m-%d %H:%M:%S')


def _wait_reason(task, now):
    status = task['status']
    if status == 'awaiting_confirmation':
        return '等待选择历史抓取范围'
    if status not in ('queued', 'retry'):
        return ''
    cooldown = task.get('cooldown_until') or 0
    next_run = task.get('next_run') or 0
    scheduled = task.get('source') == 'scheduled'
    step = '重试' if status == 'retry' else '开始'
    reason = []
    if cooldown > now:
        scope = {'task': '仅此任务', 'account': '当前账号', 'shared': '共享凭据'}.get(task.get('cooldown_scope'), '任务')
        reason.append(f'{scope}冷却至 {_time_label(cooldown)}')
        if task.get('cooldown_reason'):
            reason[-1] += f'，原因是{task["cooldown_reason"]}'
    if next_run > max(now, cooldown):
        reason.append(f'{"订阅计划" if scheduled else "计划"}于 {_time_label(next_run)} {step}')
    if reason:
        return '；'.join(reason)
    if status == 'retry':
        return '等待自动重试'
    return '等待订阅调度' if scheduled else '已入队，等待开始'


def enrich_task_dto(task: dict, *, now=None) -> dict:
    """Add view-neutral fields without changing the existing public task fields."""
    item = _public_task_fields(task)
    status = item.get('status', '')
    summary = [
        f"已扫描 {item.get('scanned_posts') or 0} 条帖子",
        f"新增 {item.get('new_posts') or 0} 条帖子、{item.get('new_media') or 0} 份媒体",
    ]
    total = item.get('total_posts')
    summary.append('总帖数未知' if total is None else f'总帖数 {total}')
    if item.get('media_complete'):
        summary.append('媒体范围已扫描完毕')
    if item.get('limit_count', 0) and item['limit_count'] > 0:
        summary.append(f"任务上限 {item['limit_count']} 条")
    return dict(item, status_label=_STATUS.get(status, '未知状态'), actions={
        'can_cancel': status in _ACTIONS['cancel'],
        'can_retry': bool(status) and _retry_allowed(item),
        'can_delete': status in _ACTIONS['delete'],
        'can_confirm': status == 'awaiting_confirmation' and item.get('task_kind') == 'history',
    }, wait_reason=_wait_reason(item, time.time() if now is None else now) if status else '',
        progress_summary=' · '.join(summary))


def queue_projection(db, pool, claim_snapshot, now):
    """Describe observed claim gates without forecasting a queue position or start time."""
    live_lanes, busy_lanes, busy_users, maintenance, held_users = claim_snapshot
    running = db.execute("SELECT user,post_id FROM tasks WHERE status='running'").fetchall()
    busy_users = busy_users | {row['user'] for row in running}
    busy_posts = {row['post_id'] for row in running if row['post_id'] is not None}
    spacing = db.execute("SELECT value FROM settings WHERE key='scheduled_claim_after'").fetchone()
    spacing = json.loads(spacing['value']) if spacing else 0
    shared = Store._cooldown_until(db)
    window = 0
    if not in_update_window(now):
        local = datetime.fromtimestamp(now, LOCAL_TIME)
        window = (local.replace(hour=8, minute=0, second=0, microsecond=0)
                  + timedelta(days=local.hour >= 18)).timestamp()
    accounts = {}

    def present(task):
        item = enrich_task_dto(task, now=now)
        if item['status'] not in ('queued', 'retry'):
            return item
        lane = item['lane']
        preferred = item.get('account_id') or None
        if preferred not in accounts:
            _, blocked = pool.select_account(preferred, now, db=db)
            accounts[preferred] = (blocked, pool.effective_cooldown_until(now, db=db, preferred_id=preferred)
                                   if blocked == 'cooldown' else 0)
        blocked, pool_until = accounts[preferred]
        timed = [
            ('global_cooldown', shared),
            ('task_cooldown', item.get('cooldown_until') or 0),
            ('account_cooldown', pool_until),
            ('work_window', window if lane == 'slow' else 0),
            ('scheduled_spacing', spacing if item['source'] == 'scheduled' else 0),
            ('retry_delay' if item['status'] == 'retry' else 'not_due', item['next_run']),
        ]
        code, until = max(timed, key=lambda pair: pair[1])
        if until <= now:
            until = None
            if maintenance or item['user'] in held_users:
                code = 'maintenance'
            elif item['post_id'] in busy_posts:
                code = 'same_post'
            elif item['user'] in busy_users:
                code = 'same_author'
            elif blocked:
                code = 'account_unavailable'
            elif lane not in live_lanes:
                code = 'waiting'
            else:
                code = 'lane_busy' if lane in busy_lanes else 'unclaimed'
        return dict(item, wait_state={'code': code, 'until': until})

    return present


class BulkSnapshotConflict(ValueError):
    status_code = 409

    def __init__(self, detail='任务范围或状态已改变，请重新预览'):
        super().__init__(detail)
        self.detail = detail


@dataclass(frozen=True)
class _Snapshot:
    request: tuple
    versions: tuple
    eligible: tuple
    deadline: float


def _selection(action, scope, task_ids, task_filter, q):
    if action not in _ACTIONS:
        raise ValueError('无效的批量操作')
    if scope == 'selected':
        if (not isinstance(task_ids, (list, tuple)) or not 1 <= len(task_ids) <= 1000
                or any(not isinstance(identifier, str) or not identifier.strip() for identifier in task_ids)):
            raise ValueError('请明确选择 1 至 1000 个任务')
        ids = tuple(sorted(set(task_ids)))
        return ' WHERE id IN (' + ','.join('?' for _ in ids) + ')', ids
    if scope == 'filtered':
        where, args = task_selection(task_filter, q)
        return where, tuple(args)
    raise ValueError('无效的任务范围')


def _eligible_rows(rows, action):
    if action != 'retry':
        return [row for row in rows if row['status'] in _ACTIONS[action]]
    eligible, urls, posts = [], {}, {}
    for row in rows:
        if not _retry_allowed(row) or row['retry_blocked']:
            continue
        url, kind, post_id = row['url'], row['task_kind'], row['post_id']
        repair = row['source'] == 'maintenance_repair'
        kinds = urls.setdefault(url, set())
        # Retry in store order. A newly activated row can block later retries in the same batch.
        if kinds and (kind in kinds or 'legacy' in kinds or kind == 'legacy'):
            continue
        if post_id is not None and post_id in posts and (repair or posts[post_id]):
            continue
        eligible.append(row)
        kinds.add(kind)
        if post_id is not None:
            posts[post_id] = repair or posts.get(post_id, False)
    return eligible


def _load(db, action, where, args):
    columns = 't.*'
    if action == 'retry':
        columns += ',' + _RETRY_BLOCKERS
    rows = [dict(row) for row in db.execute(
        f'SELECT {columns} FROM tasks t{where} ORDER BY t.created DESC,t.id DESC', args)]
    return rows, _eligible_rows(rows, action)


def _versions(rows):
    return tuple(sorted((row['id'], row['status'], row['generation']) for row in rows))


def _eligible_ids(rows):
    return tuple(sorted(row['id'] for row in rows))


class TaskBulkCoordinator:
    """Keep short-lived previews for one app process. SQLite serializes writes."""

    def __init__(self):
        self._lock = Lock()
        self._snapshots = {}
        self._timer = None

    def close(self):
        with self._lock:
            self._snapshots.clear()
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None

    def _prune(self, now):
        for key in [key for key, value in self._snapshots.items() if value.deadline <= now]:
            del self._snapshots[key]

    def _schedule(self, now):
        if self._timer is None and self._snapshots:
            delay = min(snapshot.deadline for snapshot in self._snapshots.values()) - now
            self._timer = Timer(max(0, min(30, delay)), self._sweep)
            self._timer.daemon = True
            self._timer.start()

    def _sweep(self):
        with self._lock:
            self._timer = None
            now = time.monotonic()
            self._prune(now)
            self._schedule(now)

    def preview(self, store, *, action, scope, task_ids=None, task_filter='all', q='', ttl=300) -> dict:
        where, args = _selection(action, scope, task_ids, task_filter, q)
        try:
            if type(ttl) not in (int, float) or ttl < 0 or not math.isfinite(ttl):
                raise ValueError
        except (ValueError, OverflowError):
            raise ValueError('无效的批量预览有效期') from None
        with store.connect() as db:
            db.execute('BEGIN')
            rows, eligible = _load(db, action, where, args)
        identifier = uuid.uuid4().hex
        request, versions, eligible_ids = (store.path, action, scope, where, args), _versions(rows), _eligible_ids(eligible)
        with self._lock:
            now = time.monotonic()
            self._prune(now)
            expires_at = time.time() + ttl
            if ttl:
                self._snapshots[identifier] = _Snapshot(request, versions, eligible_ids, now + ttl)
                self._schedule(now)
        matched, allowed = len(rows), len(eligible)
        skipped = matched - allowed
        return dict(snapshot_id=identifier, scope=scope, action=action, matched=matched, eligible=allowed,
                    skipped=skipped, expires_at=expires_at, summary=f'匹配 {matched} 项，可执行 {allowed} 项，跳过 {skipped} 项')

    def _get(self, snapshot_id, request):
        with self._lock:
            self._prune(time.monotonic())
            snapshot = self._snapshots.get(snapshot_id) if isinstance(snapshot_id, str) else None
        if snapshot is None:
            raise BulkSnapshotConflict('批量预览不存在或已过期，请重新预览')
        if snapshot.request != request:
            raise BulkSnapshotConflict()
        return snapshot

    def execute(self, store, *, action, scope='filtered', task_ids=None, task_filter='all', q='',
                snapshot_id=None) -> dict:
        where, args = _selection(action, scope, task_ids, task_filter, q)
        with store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            snapshot = None if snapshot_id is None else self._get(
                snapshot_id, (store.path, action, scope, where, args))
            rows, eligible = _load(db, action, where, args)
            if snapshot:
                if snapshot.versions != _versions(rows) or snapshot.eligible != _eligible_ids(eligible):
                    raise BulkSnapshotConflict()
                if snapshot.deadline <= time.monotonic():
                    raise BulkSnapshotConflict('批量预览已过期，请重新预览')
            affected = 0
            for row in eligible:
                identifier = row['id']
                if action == 'cancel':
                    affected += store._cancel_task(db, row)
                elif action == 'retry':
                    affected += store._retry_task(db, row)
                else:
                    db.execute('UPDATE subscriptions SET last_task=NULL WHERE last_task=?', (identifier,))
                    affected += db.execute('DELETE FROM tasks WHERE id=?', (identifier,)).rowcount
            if snapshot and affected != len(eligible):
                raise BulkSnapshotConflict()
            return dict(affected=affected, skipped=len(rows) - affected, matched=len(rows), scope=scope, action=action)
