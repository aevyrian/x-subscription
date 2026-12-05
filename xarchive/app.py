import base64
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import sqlite3
import threading
import time
from typing import Literal
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from urllib.parse import unquote, urlsplit

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from .store import RETRY_BLOCKED_SELECT, Store, public_task, target, task_lane
from .worker import Worker
from .sharing import register_sharing, share_origin, public_request_allowed
from .accounts import AccountPool, register_account_routes
from .backups import BackupService, register_backup_routes
from .http_cache import SelectiveGZipMiddleware, cached_bytes_response, cached_file_response
from .media_assets import MediaAssetService, ThumbBusyError
from .media_maintenance import MaintenanceService, register_maintenance_routes
from .library_health import LibraryHealthService, _read_snapshot, register_library_health_routes
from .ai_bridge import AnalysisBridge, AnalysisError
from .exports import ExportError, ExportManager
from .redesign_api import register_redesign_routes
from .task_contracts import BulkSnapshotConflict, TaskBulkCoordinator, queue_projection
from .video_feed import list_video_feed

STATIC = Path(__file__).resolve().parent / 'static'
USERSCRIPT = STATIC.parent / 'integration' / 'xarchive.user.js'


def _release_version(value):
    return value if re.fullmatch(r'[0-9]+(?:\.[0-9]+){2}', value) and len(value) <= 32 else None


def _userscript_version():
    # Read metadata only from the same shipped file the install route serves.
    try:
        with USERSCRIPT.open('rb') as script:
            header = script.read(4096)
    except OSError:
        return None
    _, start, body = header.partition(b'// ==UserScript==')
    metadata, end, _ = body.partition(b'// ==/UserScript==')
    if not (start and end):
        return None
    match = re.search(r'^//[ \t]+@version[ \t]+(\S+)[ \t]*\r?$', metadata.decode('utf-8', errors='replace'), re.M)
    return _release_version(match[1]) if match else None


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def password_hash(value, salt):
    return hashlib.scrypt(value.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()


def validate_proxy(value):
    try:
        parsed = urlsplit(value)
        port = parsed.port
        valid = (parsed.scheme in ('http', 'https') and parsed.hostname
                 and (port is None or 1 <= port <= 65535) and parsed.path in ('', '/')
                 and not parsed.query and not parsed.fragment
                 and not any(c.isspace() or ord(c) < 32 or c == '\\' for c in value))
    except ValueError:
        valid = False
    if not valid:
        raise ValueError('代理地址需要有效的 HTTP / HTTPS 根地址和端口')
    return parsed


class Body(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class Password(Body):
    password: SecretStr = Field(min_length=8, max_length=256)


Schedule = Literal['once', 'daily', 'three_days', 'weekly', 'monthly', 'quarterly', 'yearly']
TaskFilter = Literal['all', 'active', 'confirmation', 'attention', 'done']
BloggerSort = Literal['featured', 'posts', 'media', 'size', 'latest_post', 'last_success', 'name', 'next', 'attention']
BloggerHealth = Literal['all', 'attention', 'paused', 'active']
SettingsGroup = Literal['accounts', 'capture', 'schedule', 'ai', 'scriptcat', 'storage', 'appearance']
SETTINGS_GROUPS = {
    'accounts': ('账号', 'Cookie 登录 账号池', ('cookies', 'clear_cookies')),
    'capture': ('采集', '代理 下载 抓取 超时', ('x_proxy', 'clear_proxy', 'timeout_minutes')),
    'schedule': ('调度', '计划 更新 周期 时区 限流 工作窗口', ('default_schedule',)),
    'ai': ('AI 分析', '导出 模型 连接', ('default_connection_id',)),
    'scriptcat': ('ScriptCat', '脚本猫 浮窗 密码', ('password', 'clear_password')),
    'storage': ('存储', '旧库 备份 保留', ('backup_retention',)),
    'appearance': ('外观', '主题 浅色 深色 系统', ('theme',)),
}


class Intake(Body):
    url: str = Field(min_length=1, max_length=2048)
    mode: str = Field(default='subscribe', pattern='^(download|update|blogger|subscribe|once)$')
    schedule: Schedule = 'quarterly'
    on_duplicate: Literal['reuse', 'recheck'] | None = None
    # Older installed widgets send these fields; the smart policy controls scope.
    limit: int = Field(default=0, ge=0, le=10000)
    interval_minutes: int | None = None


class BloggerEdit(Body):
    display_name: str | None = Field(default=None, max_length=100)
    note: str | None = Field(default=None, max_length=2000)
    featured: bool | None = None


class SubscriptionEdit(Body):
    enabled: bool = True
    schedule: Schedule = 'quarterly'


class SubscriptionBulk(Body):
    action: Literal['pause', 'resume', 'schedule', 'update_now', 'delete']
    users: list[str] = Field(min_length=1, max_length=1000)
    schedule: Schedule | None = None

    @field_validator('users')
    @classmethod
    def handles(cls, values):
        if any(not re.fullmatch(r'@?[A-Za-z0-9_]{1,15}', user) for user in values):
            raise ValueError('需要有效的 X 博主账号')
        return [target(user)['user'] for user in values]

    @model_validator(mode='after')
    def required_schedule(self):
        if self.action == 'schedule' and self.schedule is None:
            raise ValueError('请选择更新频率')
        return self


class TaskBulk(Body):
    action: Literal['cancel', 'retry', 'delete']
    filter: TaskFilter = 'all'
    q: str = Field(default='', max_length=200)
    scope: Literal['filtered', 'selected'] | None = None
    task_ids: list[str] | None = Field(default=None, min_length=1, max_length=1000)
    snapshot_id: str | None = Field(default=None, min_length=1, max_length=128)

    def selection(self):
        scope = self.scope or ('selected' if self.task_ids is not None else 'filtered')
        if scope == 'filtered' and self.task_ids is not None:
            raise ValueError('按筛选批量操作不能同时提交任务 ID')
        return dict(action=self.action, scope=scope, task_ids=self.task_ids, task_filter=self.filter, q=self.q)


class HistoryConfirm(Body):
    choice: Literal['all', 'recent300', 'skip']


class ClientNew(Body):
    name: str = Field(min_length=1, max_length=60)


class SettingsEdit(Body):
    cookies: SecretStr | None = Field(default=None, max_length=100000)
    clear_cookies: bool = False
    x_proxy: SecretStr | None = Field(default=None, max_length=2048)
    clear_proxy: bool = False
    default_schedule: Schedule = 'quarterly'


class SettingsGroupEdit(Body):
    cookies: SecretStr | None = Field(default=None, max_length=100000)
    clear_cookies: bool | None = None
    x_proxy: SecretStr | None = Field(default=None, max_length=2048)
    clear_proxy: bool | None = None
    timeout_minutes: int | None = Field(default=None, ge=0, le=1440)
    default_schedule: Schedule | None = None
    default_connection_id: str | None = Field(default=None, max_length=128)
    password: SecretStr | None = Field(default=None, min_length=8, max_length=256)
    clear_password: bool | None = None
    backup_retention: int | None = Field(default=None, ge=1, le=100)
    theme: Literal['system', 'light', 'dark'] | None = None


class ConnectionTest(Body):
    cookies: SecretStr | None = Field(default=None, max_length=100000)
    x_proxy: SecretStr | None = Field(default=None, max_length=2048)
    use_saved_proxy: bool = True


class PostEdit(Body):
    favorite: bool | None = None
    tags: str | None = Field(default=None, max_length=500)
    note: str | None = Field(default=None, max_length=4000)


def create_app(data_dir=None, run_worker=True, runner=None):
    site_version = _release_version(os.environ.get('XARCHIVE_VERSION', ''))
    scriptcat_version = _userscript_version()
    store = Store(data_dir or os.environ.get('XARCHIVE_DATA', 'data'))
    from . import engine
    from .engine import Engine, parse_cookies
    from .library import TWEET_ID, list_bloggers, list_posts, list_tags, safe_file, storage_summary
    from .removal import ArchiveBusy, HANDLE_FOLDER, delete_archive
    media_assets = MediaAssetService(store)
    account_pool = AccountPool(store)
    backup_service = BackupService(store, retain=store.setting('backup_retention', 7))
    task_bulk = TaskBulkCoordinator()
    export_manager = ExportManager(store, background=run_worker)
    analysis_bridge = AnalysisBridge(store, export_manager, background=run_worker)
    if runner is None and run_worker:
        runner = Engine(store)
    worker = Worker(store, runner, pool=account_pool)

    def submit_repair(url):
        result = store.submit(url, source='maintenance_repair')
        worker.wake('fast')
        return result

    maintenance_service = MaintenanceService(store, submit_repair=submit_repair,
                                             scope_guard=worker.hold_download_claims, scoped=True)
    library_health = LibraryHealthService(store)
    login_lock = threading.Lock()
    failures = {}
    connection_lock = threading.Lock()
    connection_failures = {}
    probe_slots = threading.BoundedSemaphore(2)
    public_origin = share_origin()

    @asynccontextmanager
    async def lifespan(app):
        try:
            if run_worker:
                worker.start()
                media_assets.start()
                backup_service.start()
            yield
        finally:
            try:
                if run_worker:
                    worker.stop()
                    backup_service.stop()
                    media_assets.stop()
            finally:
                task_bulk.close()
                try:
                    analysis_bridge.close()
                finally:
                    export_manager.close()

    app = FastAPI(title='X Archive', lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store, app.state.worker = store, worker
    app.state.media_assets, app.state.account_pool = media_assets, account_pool
    app.state.backup_service, app.state.maintenance_service = backup_service, maintenance_service
    app.state.library_health = library_health
    app.state.task_bulk, app.state.export_manager, app.state.analysis_bridge = task_bulk, export_manager, analysis_bridge
    app.add_middleware(SelectiveGZipMiddleware, compress_index=False)

    @app.exception_handler(ValueError)
    async def bad_value(request, exc):
        status = exc.status_code if isinstance(exc, (BulkSnapshotConflict, ExportError, AnalysisError)) else 400
        return JSONResponse({'error': str(exc)}, status_code=status)

    @app.exception_handler(HTTPException)
    async def http_error(request, exc):
        return JSONResponse({'error': exc.detail}, status_code=exc.status_code)

    @app.exception_handler(ArchiveBusy)
    async def archive_busy(request, exc):
        return JSONResponse({'error': '该博主有下载任务正在收尾，请稍后重试'}, status_code=409)

    from fastapi.exceptions import RequestValidationError

    @app.exception_handler(RequestValidationError)
    async def invalid_body(request, exc):
        # Pydantic's default response can echo passwords or Cookie input.
        return JSONResponse({'error': '输入格式不正确，请检查字段和范围'}, status_code=422)

    @app.middleware('http')
    async def guards(request, call_next):
        no_store = {'Cache-Control': 'no-store'}
        if not public_request_allowed(request, public_origin):
            return JSONResponse({'error': '页面不存在'}, status_code=404, headers=no_store)
        if request.method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            if int(request.headers.get('content-length', '0') or 0) > 131072:
                return JSONResponse({'error': '请求过大'}, status_code=413, headers=no_store)
            origin = request.headers.get('origin')
            expected = str(request.base_url).rstrip('/')
            # Bearer credentials are explicit, not ambient browser cookies; GM requests may carry X's Origin.
            if origin and origin != expected and not request.headers.get('authorization', '').startswith('Bearer '):
                return JSONResponse({'error': '不接受跨站网页请求；浮窗请使用连接凭据'}, status_code=403, headers=no_store)
            chunks, size = [], 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > 131072:
                    return JSONResponse({'error': '请求过大'}, status_code=413, headers=no_store)
                chunks.append(chunk)
            # Starlette's middleware replays _body after the request stream has been consumed.
            request._body = b''.join(chunks)
        response = await call_next(request)
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['Referrer-Policy'] = 'same-origin'
        response.headers['Content-Security-Policy'] = "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
        if request.url.path.startswith('/api/') and not getattr(request.state, 'archive_cached', False):
            response.headers['Cache-Control'] = 'no-store'
        if request.url.path.startswith('/s/'):
            response.headers['Cache-Control'] = 'private, no-store'
            response.headers['Referrer-Policy'] = 'no-referrer'
            response.headers['X-Robots-Tag'] = 'noindex, nofollow, noarchive'
        return response

    def read_identity(request, query):
        header = request.headers.get('authorization', '')
        if header.startswith('Bearer '):
            token = header[7:]
            if token.startswith('xarchive.'):
                try:
                    if len(token) > 1400:
                        raise ValueError()
                    encoded = token[9:]
                    token = base64.b64decode(encoded+'='*(-len(encoded)%4), altchars=b'-_', validate=True).decode('utf-8')
                except (ValueError, UnicodeError):
                    raise HTTPException(401, '连接密码格式不正确，请重新填写')
            if len(token) <= 256:
                rows = query('SELECT id FROM clients WHERE digest=?', (digest(token),))
                if rows:
                    return 'scriptcat:' + rows[0]['id']
                rows = query('SELECT value FROM settings WHERE key=?', ('connection_password',))
                value = json.loads(rows[0]['value']) if rows else None
                if value and len(token) >= 8:
                    address = request.client.host if request.client else ''
                    with connection_lock:
                        now = time.time()
                        recent = [t for t in connection_failures.get(address, []) if t > now-300]
                        if len(recent) >= 10:
                            raise HTTPException(429, '连接尝试过多，请 5 分钟后再试')
                        if hmac.compare_digest(password_hash(token, value['salt']), value['hash']):
                            connection_failures.pop(address, None)
                            return 'scriptcat:password'
                        connection_failures[address] = recent + [now]
            # An invalid explicit password must not fall back to a browser's login cookie.
            raise HTTPException(401, '连接密码不正确或已更改，请重新填写')
        session = request.cookies.get('session', '')
        if session and len(session) <= 256 and query('SELECT 1 FROM sessions WHERE digest=? AND expires>?',
                                                     (digest(session), time.time())):
            return 'website'
        raise HTTPException(401, '请先登录或填写连接凭据')

    def identity(request: Request):
        return read_identity(request, store.query)

    def require_website(who):
        if who != 'website':
            raise HTTPException(403, '此操作需要网站登录')
        return who

    def admin(who=Depends(identity)):
        return require_website(who)

    def library_health_admin(request: Request):
        # A writable auth connection can checkpoint an abandoned WAL before the scan even starts.
        db = None
        try:
            with ExitStack() as stack:
                def query(sql, args):
                    nonlocal db
                    if db is None:
                        db = stack.enter_context(_read_snapshot(store.path))
                        db.row_factory = sqlite3.Row
                    return db.execute(sql, args).fetchall()

                return require_website(read_identity(request, query))
        except sqlite3.Error:
            raise HTTPException(503, '暂时无法验证登录，请稍后重试') from None

    def session(response, request):
        value = secrets.token_urlsafe(32)
        store.execute('DELETE FROM sessions WHERE expires<=?', (time.time(),))
        store.execute('INSERT INTO sessions VALUES (?,?)', (digest(value), time.time() + 7 * 86400))
        response.set_cookie('session', value, httponly=True, samesite='strict', secure=request.url.scheme == 'https', max_age=7 * 86400)

    @app.get('/health')
    def health():
        store.query('SELECT 1')
        lanes = worker.lane_health()
        worker_ok = all(lanes.values())
        healthy = not run_worker or worker_ok
        return JSONResponse({'status': 'ok' if healthy else 'degraded', 'worker': worker_ok, 'lanes': lanes},
                            status_code=200 if healthy else 503)

    @app.get('/api/v1/auth')
    def auth_state(request: Request):
        try:
            logged_in = identity(request) == 'website'
        except HTTPException:
            logged_in = False
        return {'setup_required': not bool(store.setting('admin')), 'logged_in': logged_in}

    @app.post('/api/v1/auth/setup')
    def setup(body: Password, request: Request, response: Response):
        with login_lock:
            if store.setting('admin'):
                raise HTTPException(409, '网站已初始化，请登录')
            salt = secrets.token_hex(16)
            value = {'salt': salt, 'hash': password_hash(body.password.get_secret_value(), salt)}
            with store.connect() as db:
                import json
                try:
                    db.execute('INSERT INTO settings VALUES (?,?)', ('admin', json.dumps(value)))
                except sqlite3.IntegrityError:
                    raise HTTPException(409, '网站已初始化，请登录')
        session(response, request)
        return {'ok': True}

    @app.post('/api/v1/auth/login')
    def login(body: Password, request: Request, response: Response):
        with login_lock:
            now = time.time()
            address = request.client.host if request.client else ''
            recent = [t for t in failures.get(address, []) if t > now - 300]
            if len(recent) >= 10:
                raise HTTPException(429, '登录尝试过多，请 5 分钟后再试')
            value = store.setting('admin')
            if not value or not hmac.compare_digest(password_hash(body.password.get_secret_value(), value['salt']), value['hash']):
                failures[address] = recent + [now]
                raise HTTPException(401, '密码不正确')
            failures.pop(address, None)
        session(response, request)
        return {'ok': True}

    @app.post('/api/v1/auth/logout')
    def logout(request: Request, response: Response, _=Depends(admin)):
        store.execute('DELETE FROM sessions WHERE digest=?', (digest(request.cookies.get('session', '')),))
        response.delete_cookie('session')
        return {'ok': True}

    def cooldown_until(db=None, legacy=None):
        now = time.time()
        legacy = store._cooldown_until(db) if legacy is None else legacy
        return max(legacy if legacy > now else 0, account_pool.effective_cooldown_until(now, db=db))

    @app.get('/api/v1/stats')
    def stats(since: float = Query(0, ge=0), _=Depends(admin)):
        with store.connect() as db:
            db.execute('BEGIN')
            counts = db.execute('''SELECT
                (SELECT COUNT(*) FROM posts) posts,
                (SELECT COUNT(*) FROM media) media,
                (SELECT COUNT(*) FROM bloggers) bloggers,
                (SELECT COUNT(*) FROM subscriptions) subscriptions,
                (SELECT COUNT(*) FROM tasks WHERE status IN ('queued','running','retry')) active_tasks,
                (SELECT COUNT(*) FROM tasks WHERE status='awaiting_confirmation') confirmation_tasks,
                (SELECT COALESCE(MAX(added),0) FROM posts) archive_cursor
            ''').fetchone()
            featured = db.execute('''SELECT user,display_name FROM bloggers WHERE featured=1
                                     ORDER BY created DESC,user LIMIT 6''')
            new_posts = (db.execute('SELECT COUNT(*) FROM posts WHERE added>?', (since,)).fetchone()[0]
                         if since > 0 and math.isfinite(since) else 0)
            return {**dict(counts), 'featured_bloggers': [dict(row) for row in featured],
                    'cooldown_until': cooldown_until(db=db), 'new_posts_since': new_posts}

    @app.post('/api/v1/tasks')
    def submit(body: Intake, who=Depends(identity)):
        parsed = target(body.url)
        outcome = None
        if body.mode in ('subscribe', 'once') and not parsed['post_id']:
            task, duplicate = store.subscribe(body.url, 'once' if body.mode == 'once' else body.schedule)
        elif body.mode == 'blogger':
            parsed = target(body.url)
            with store.connect() as db:
                store.add_blogger(parsed['user'], db)
            return {'user': parsed['user'], 'archive_path': '/?user=' + parsed['user']}
        else:
            source = 'update' if body.mode == 'update' else who
            if who == 'website' and parsed['post_id'] and body.on_duplicate:
                task, duplicate, outcome = store.submit_website_post(
                    parsed, source, recheck=body.on_duplicate == 'recheck')
            else:
                task, duplicate = store.submit(body.url, source=source)
        if task is not None and (not outcome or outcome['kind'] == 'pending'):
            worker.wake(task_lane(task))
        result = {'task': public_task(task) if task is not None else None, 'duplicate': duplicate,
                  'archive_path': archive_path(task) if task is not None else '/?post=' + parsed['post_id']}
        if outcome:
            result['outcome'] = outcome
        return result

    def archive_path(task):
        return '/?post=' + task['post_id'] if task['post_id'] else '/?user=' + task['user']

    def queue_projector():
        snapshot = worker.claim_snapshot()
        return lambda db: queue_projection(db, account_pool, snapshot, time.time())

    @app.get('/api/v1/tasks')
    def tasks(limit: int = 100, offset: int = 0, filter: TaskFilter = 'all',
              q: str = Query(default='', max_length=200), _=Depends(admin)):
        result = store.list_tasks(filter, q, max(1, min(limit, 200)), max(0, offset), project=queue_projector())
        result['cooldown_until'] = cooldown_until(legacy=result['cooldown_until'])
        return result

    @app.post('/api/v1/tasks/bulk/preview')
    def preview_bulk_tasks(body: TaskBulk, _=Depends(admin)):
        return task_bulk.preview(store, **body.selection())

    @app.post('/api/v1/tasks/bulk')
    def bulk_tasks(body: TaskBulk, _=Depends(admin)):
        if {'scope', 'task_ids', 'snapshot_id'} & body.model_fields_set:
            selection = body.selection()
            if selection['scope'] == 'filtered' and not body.snapshot_id:
                raise BulkSnapshotConflict('请先预览跨页批量任务')
            result = task_bulk.execute(store, **selection, snapshot_id=body.snapshot_id)
        else:
            result = store.bulk_tasks(body.action, body.filter, body.q)
        if body.action == 'retry' and result['affected']:
            worker.wake()
        return result

    @app.get('/api/v1/tasks/overview')
    def tasks_overview(limit: int = Query(12, ge=1, le=50), _=Depends(admin)):
        result = store.task_overview(limit, project=queue_projector())
        result['cooldown_until'] = cooldown_until(legacy=result['cooldown_until'])
        return result

    @app.get('/api/v1/tasks/{identifier}')
    def task_detail(identifier: str, who=Depends(identity)):
        project = queue_projector() if who == 'website' else None
        with store.connect() as db:
            db.execute('BEGIN')
            task = db.execute(f'SELECT t.*,{RETRY_BLOCKED_SELECT} FROM tasks t WHERE t.id=?',
                              (identifier,)).fetchone()
            if task is None:
                raise HTTPException(404, '任务不存在')
            return {'task': project(db)(task) if project else public_task(task), 'archive_path': archive_path(task)}

    @app.post('/api/v1/tasks/{identifier}/confirm')
    def confirm_history(identifier: str, body: HistoryConfirm, _=Depends(admin)):
        try:
            task = store.confirm_history(identifier, body.choice)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from None
        worker.wake('slow')
        return {'task': public_task(task), 'archive_path': archive_path(task)}

    @app.post('/api/v1/tasks/{identifier}/{action}')
    def task_action(identifier: str, action: str, _=Depends(admin)):
        if action == 'cancel':
            if not store.cancel(identifier):
                raise HTTPException(409, '该任务已结束或不存在')
        elif action == 'retry':
            store.retry(identifier)
            worker.wake()
        elif action == 'delete':
            try:
                removed = store.delete_task(identifier)
            except ValueError:
                raise HTTPException(409, '活动任务请先取消，再删除记录') from None
            if not removed:
                raise HTTPException(409, '任务仍在进行或不存在，请先取消')
        else:
            raise HTTPException(404, '操作不存在')
        return {'ok': True}

    @app.get('/api/v1/bloggers')
    def bloggers(featured: bool = False, q: str = Query(default='', max_length=200), user: str = '',
                 sort: BloggerSort | None = None, health: BloggerHealth = 'all',
                 limit: int | None = Query(None, ge=1, le=1000), offset: int = Query(0, ge=0, le=2**63-1),
                 _=Depends(admin)):
        return list_bloggers(store, q, user, featured, limit, offset, sort, health)

    @app.get('/api/v1/scriptcat/bloggers/{user}')
    def scriptcat_blogger(user: str, _=Depends(identity)):
        if not re.fullmatch(r'[A-Za-z0-9_]{1,15}', user):
            raise ValueError('请输入有效的 X 博主账号')
        user = target(user)['user']
        rows = store.query('''SELECT b.display_name,b.last_success_at,s.enabled,s.schedule,s.next_run,
                              t.status active_status,t.task_kind active_kind,t.next_run active_next_run
                              FROM bloggers b LEFT JOIN subscriptions s ON s.user=b.user
                              LEFT JOIN tasks t ON t.id=(SELECT id FROM tasks WHERE user=b.user AND post_id IS NULL
                                  AND task_kind!='profile_backfill'
                                  AND status IN ('queued','running','retry','awaiting_confirmation')
                                  ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'retry' THEN 2 ELSE 3 END,created,id LIMIT 1)
                              WHERE b.user=?''', (user,))
        row = rows[0] if rows else None
        subscription = ({'enabled': bool(row['enabled']), 'schedule': row['schedule'],
                         'next_run': row['next_run'] if row['enabled'] and row['schedule'] != 'once' else None}
                        if row and row['schedule'] is not None else None)
        active = ({'status': row['active_status'], 'task_kind': row['active_kind'], 'next_run': row['active_next_run']}
                  if row and row['active_status'] else None)
        return {'user': user, 'display_name': (row['display_name'] or user) if row else None,
                'subscription': subscription, 'last_success_at': row['last_success_at'] if row else None,
                'active_task': active}

    @app.get('/api/v1/scriptcat/posts/status')
    def scriptcat_posts_status(ids: str = Query(max_length=2599), _=Depends(identity)):
        identifiers = ids.split(',')
        if len(identifiers) > 100 or any(not TWEET_ID.fullmatch(i) for i in identifiers):
            raise ValueError('每次需要 1 至 100 个由逗号分隔的帖子编号')
        identifiers = list(dict.fromkeys(identifiers))
        found = {r['id'] for r in store.query(
            'SELECT id FROM posts WHERE id IN (' + ','.join('?' for _ in identifiers) + ')', identifiers)}
        return {'saved': [identifier for identifier in identifiers if identifier in found]}

    @app.patch('/api/v1/bloggers/{user}')
    def edit_blogger(user: str, body: BloggerEdit, _=Depends(admin)):
        fields = body.model_dump(exclude_none=True)
        if not fields:
            raise ValueError('没有要更新的内容')
        if not store.execute('UPDATE bloggers SET '+','.join(k+'=?' for k in fields)+' WHERE user=?', [*fields.values(),user]):
            raise HTTPException(404, '博主不存在')
        return {'ok': True}

    @app.delete('/api/v1/bloggers/{user}')
    def remove_blogger(user: str, delete_files: bool = False, _=Depends(admin)):
        if not HANDLE_FOLDER.fullmatch(user):
            raise ValueError('请输入有效的 X 博主账号')
        result = delete_archive(store, worker, user=user.lower(), delete_files=delete_files, media_assets=media_assets)
        if result is None:
            raise HTTPException(404, '博主不存在')
        return result

    @app.get('/api/v1/avatars/{user}')
    def avatar(user: str, request: Request, _=Depends(admin)):
        from .avatars import avatar_file
        path = avatar_file(store, user)
        if path:
            try:
                with path.open('rb') as stream:
                    signature = stream.read(12)
                content_type = ('image/png' if signature.startswith(b'\x89PNG') else 'image/gif' if signature.startswith(b'GIF')
                                else 'image/webp' if signature.startswith(b'RIFF') else 'image/jpeg')
                response = cached_file_response(request, path, media_type=content_type, cache_control='private, max-age=86400')
            except FileNotFoundError:
                pass
            else:
                request.state.archive_cached = True
                return response
        # The initial remains usable when an account has no readable avatar.
        svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" rx="40" fill="#e8f5fd"/><text x="40" y="53" text-anchor="middle" font-family="sans-serif" font-size="36" fill="#1d6eaa">{user[0].upper()}</text></svg>'
        response = cached_bytes_response(request, svg.encode(), media_type='image/svg+xml', cache_control='private, max-age=300')
        request.state.archive_cached = True
        return response

    @app.get('/api/v1/subscriptions')
    def subscriptions(q: str = Query(default='', max_length=200), sort: BloggerSort | None = None,
                      health: BloggerHealth = 'all', limit: int | None = Query(None, ge=1, le=1000),
                      offset: int = Query(0, ge=0, le=2**63-1), _=Depends(admin)):
        return list_bloggers(store, q=q, limit=limit, offset=offset, sort=sort, health=health, subscriptions=True)

    @app.post('/api/v1/subscriptions/bulk')
    def bulk_subscriptions(body: SubscriptionBulk, _=Depends(admin)):
        result = store.bulk_subscriptions(body.action, body.users, body.schedule)
        if body.action == 'update_now':
            worker.wake()
        return result

    @app.patch('/api/v1/subscriptions/{user}')
    def edit_subscription(user: str, body: SubscriptionEdit, _=Depends(admin)):
        if not store.edit_subscription(user, body.schedule, body.enabled):
            raise HTTPException(404, '订阅不存在')
        return {'ok': True}

    @app.delete('/api/v1/subscriptions/{user}')
    def delete_subscription(user: str, _=Depends(admin)):
        store.execute('DELETE FROM subscriptions WHERE user=?', (user,))
        return {'ok': True}

    @app.get('/api/v1/clients')
    def clients(_=Depends(admin)):
        return {'items': store.query('SELECT id,name,created FROM clients ORDER BY created DESC')}

    @app.post('/api/v1/clients')
    def add_client(body: ClientNew, _=Depends(admin)):
        value, identifier = secrets.token_urlsafe(32), secrets.token_hex(12)
        store.execute('INSERT INTO clients VALUES (?,?,?,?)', (identifier, body.name, digest(value), time.time()))
        return {'id': identifier, 'token': value}

    @app.delete('/api/v1/clients/{identifier}')
    def delete_client(identifier: str, _=Depends(admin)):
        store.execute('DELETE FROM clients WHERE id=?', (identifier,))
        return {'ok': True}

    def save_connection_password(password):
        if password is None:
            store.execute("DELETE FROM settings WHERE key='connection_password'")
        else:
            salt = secrets.token_hex(16)
            store.set_setting('connection_password', {'salt': salt, 'hash': password_hash(password, salt)})
        with connection_lock:
            connection_failures.clear()

    @app.put('/api/v1/connection/password')
    def set_connection_password(body: Password, _=Depends(admin)):
        save_connection_password(body.password.get_secret_value())
        return {'ok': True}

    @app.get('/api/v1/connection/check')
    def check_connection(who=Depends(identity)):
        if who == 'website':
            raise HTTPException(403, '请在脚本中填写连接密码后验证')
        return {'ok': True, 'method': 'password' if who == 'scriptcat:password' else 'legacy'}

    @app.get('/api/v1/settings')
    def settings(_=Depends(admin)):
        import gallery_dl.version
        return {'cookie_configured': account_pool.primary_configured(),
                'connection_password_configured': bool(store.setting('connection_password')),
                'proxy_configured': bool(store.setting('x_proxy')),
                'legacy_attached': bool(store.legacy),
                'default_schedule': store.setting('default_schedule', 'quarterly'),
                'engine_version': gallery_dl.version.__version__, 'data_dir': str(store.root),
                'site_version': site_version, 'scriptcat_version': scriptcat_version}

    def apply_settings(body, *, write_schedule=True, timeout_minutes=None):
        cookies = None
        proxy = None
        if body.clear_cookies:
            cookies = {}
        elif body.cookies and body.cookies.get_secret_value().strip():
            cookies = parse_cookies(body.cookies.get_secret_value())
        if body.clear_proxy:
            proxy = ''
        elif body.x_proxy and body.x_proxy.get_secret_value().strip():
            proxy = body.x_proxy.get_secret_value().strip()
            validate_proxy(proxy)
        # Validate everything before persisting any settings.
        with store.connect() as db:
            import json
            values = {'default_schedule': body.default_schedule} if write_schedule else {}
            if proxy is not None:
                values['x_proxy'] = proxy
            if timeout_minutes is not None:
                values['timeout_minutes'] = timeout_minutes
            for key, value in values.items():
                db.execute('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', (key, json.dumps(value)))
            if cookies is not None:
                account_pool.sync_primary_cookies(db, cookies)
                db.execute("DELETE FROM settings WHERE key='x_rate_limit_until'")
                db.execute("""UPDATE tasks SET cooldown_until=0,cooldown_scope='',cooldown_reason='',next_run=MIN(next_run,?)
                              WHERE cooldown_scope='shared' AND account_id IS NULL""", (time.time(),))
        if cookies is not None:
            worker.wake()

    @app.put('/api/v1/settings')
    def save_settings(body: SettingsEdit, _=Depends(admin)):
        apply_settings(body)
        return {'ok': True}

    def settings_group(group):
        label, _, fields = SETTINGS_GROUPS[group]
        if group == 'accounts':
            values = {'cookie_configured': account_pool.primary_configured(), 'items': account_pool.list_accounts()}
        elif group == 'capture':
            import gallery_dl.version
            values = {'proxy_configured': bool(store.setting('x_proxy')), 'timeout_minutes': store.setting('timeout_minutes', 0),
                      'engine_version': gallery_dl.version.__version__}
        elif group == 'schedule':
            with store.connect() as db:
                deadline = cooldown_until(db)
            values = {'default_schedule': store.setting('default_schedule', 'quarterly'),
                      'timezone': 'Asia/Shanghai', 'work_window': {'start': '08:00', 'end': '18:00'},
                      'cooldown_until': deadline}
        elif group == 'ai':
            connections = analysis_bridge.list_connections()
            preferred = store.setting('default_analysis_connection_id', '')
            values = {'default_connection_id': preferred if any(row['id'] == preferred for row in connections) else '',
                      'connection_count': len(connections)}
        elif group == 'scriptcat':
            values = {'connection_password_configured': bool(store.setting('connection_password'))}
        elif group == 'storage':
            values = {'legacy_attached': bool(store.legacy), 'data_dir': str(store.root),
                      'backup_retention': backup_service.retain}
        else:
            values = {'theme': store.setting('appearance_theme', 'system')}
        return {'group': group, 'label': label, 'fields': list(fields), 'values': values}

    @app.get('/api/v1/settings/groups')
    def list_settings_groups(q: str = Query('', max_length=200), _=Depends(admin)):
        terms = q.casefold().split()
        return {'items': [settings_group(group) for group, (label, keywords, fields) in SETTINGS_GROUPS.items()
                          if all(term in ' '.join((group, label, keywords, *fields)).casefold() for term in terms)]}

    @app.get('/api/v1/settings/groups/{group}')
    def get_settings_group(group: SettingsGroup, _=Depends(admin)):
        return settings_group(group)

    @app.patch('/api/v1/settings/groups/{group}')
    def edit_settings_group(group: SettingsGroup, body: SettingsGroupEdit, _=Depends(admin)):
        fields = body.model_fields_set
        if fields - set(SETTINGS_GROUPS[group][2]) or any(getattr(body, key) is None for key in fields):
            raise HTTPException(422, '设置字段不属于分组或值无效')
        if not fields:
            return settings_group(group)
        if group in ('accounts', 'capture', 'schedule'):
            settings_fields = fields & SettingsEdit.model_fields.keys()
            values = SettingsEdit(**{key: getattr(body, key) for key in settings_fields})
            apply_settings(values, write_schedule='default_schedule' in fields, timeout_minutes=body.timeout_minutes)
        elif group == 'ai':
            if body.default_connection_id:
                analysis_bridge.get_connection(body.default_connection_id)
            store.set_setting('default_analysis_connection_id', body.default_connection_id)
        elif group == 'scriptcat':
            if body.password and body.clear_password:
                raise HTTPException(422, '不能同时设置和清除连接密码')
            if body.clear_password or body.password:
                save_connection_password(body.password.get_secret_value() if body.password else None)
        elif group == 'storage':
            with backup_service._state_lock:
                store.set_setting('backup_retention', body.backup_retention)
                backup_service.retain = body.backup_retention
        elif group == 'appearance':
            store.set_setting('appearance_theme', body.theme)
        return settings_group(group)

    @app.post('/api/v1/settings/test-connection')
    def test_connection(body: ConnectionTest, _=Depends(admin)):
        draft_cookie = body.cookies.get_secret_value() if body.cookies is not None else ''
        draft_proxy = body.x_proxy.get_secret_value().strip() if body.x_proxy is not None else ''
        cookies = parse_cookies(draft_cookie) if draft_cookie.strip() else store.setting('x_cookies', {})
        if isinstance(cookies, dict) and cookies.get('ct0') == '':
            cookies = {key: value for key, value in cookies.items() if key != 'ct0'}
        proxy = draft_proxy or (store.setting('x_proxy') if body.use_saved_proxy else None) or None
        parsed = validate_proxy(proxy) if proxy else None
        if cookies and (not isinstance(cookies, dict) or not cookies.get('auth_token') or
                        any(k not in ('auth_token', 'ct0') or not isinstance(v, str) or
                            not re.fullmatch(r'[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+', v)
                            for k, v in cookies.items())):
            raise ValueError('Cookie 格式无效，请检查 auth_token 和 ct0')
        status, name, elapsed = None, None, 0
        timed_out = False
        if cookies or proxy:
            if not probe_slots.acquire(blocking=False):
                raise HTTPException(429, '连接测试正在进行中，请稍候')
            start = time.monotonic()
            try:
                status, name = engine.probe_x_connection(cookies or {}, proxy)
            except TimeoutError:
                timed_out = True
            except Exception:
                # Network and JSON exceptions may contain credentials or raw upstream content.
                pass
            finally:
                probe_slots.release()
            elapsed = int((time.monotonic() - start) * 1000)
        authenticated = bool(status == 200 and cookies and isinstance(name, str) and HANDLE_FOLDER.fullmatch(name))
        secrets_used = list(cookies.values()) if cookies else []
        if parsed:
            secrets_used.extend(unquote(value) for value in (parsed.username, parsed.password) if value)
        public_name = name if authenticated and not any(
            value == name or (len(value) >= 4 and value in name) for value in secrets_used) else None
        reachable = status in (200, 401, 403)
        if authenticated:
            message = '已连接 X，Cookie 登录有效'
        elif not cookies and proxy and reachable:
            message = '代理可访问 X，未配置 Cookie'
        elif status == 429:
            message = 'X 请求限流，请稍后再试'
        elif status in (401, 403) or (status == 200 and cookies):
            message = '未能验证 X 登录，请检查 Cookie 或账号访问状态'
        elif not cookies and not proxy:
            message = '请先填写 X Cookie 或代理'
        elif timed_out:
            message = '连接测试超时，请检查网络或代理后重试'
        else:
            message = '无法连接 X，请检查网络或代理'
        return {'ok': authenticated or (not cookies and bool(proxy) and reachable), 'proxy_configured': bool(proxy),
                'cookie_configured': bool(cookies), 'authenticated': authenticated, 'screen_name': public_name,
                'latency_ms': elapsed, 'message': message}

    @app.get('/api/v1/tags')
    def tags(favorite: bool = False, user: str = '', limit: int = Query(100, ge=1, le=1000), _=Depends(admin)):
        return list_tags(store, favorite, user, limit)

    @app.get('/api/v1/storage/summary')
    def storage(_=Depends(admin)):
        return storage_summary(store)

    @app.get('/api/v1/posts')
    def posts(q: str = '', user: str = '', post: str = '', favorite: bool = False,
              tag: str = '', kind: Literal['', 'image', 'video', 'text'] = '', limit: int = 30, offset: int = 0,
              order: Literal['random','timeline','oldest'] | None = None, seed: str = '', snapshot: float = 0,
              has_note: bool = False, date_from: str = '', date_to: str = '',
              tags: str = Query(default='', max_length=1000), include_bloggers: bool = True,
              orientation: Literal['', 'landscape', 'portrait', 'square'] = '', min_duration: float | None = None,
              max_duration: float | None = None, min_size: int | None = None,
              view: Literal['', 'all', 'profile', 'long_quote', 'images'] = '', include_replies: bool = False,
              post_kinds: str = Query('', max_length=100), tags_mode: Literal['any', 'all'] = 'any',
              collection_id: int | None = Query(None, ge=1, le=2**63-1), _=Depends(admin)):
        order = order or ('timeline' if q.strip() and not seed else 'random')
        return list_posts(store, q, user, post, favorite, tag, kind, limit, offset, order, seed, snapshot,
                          has_note=has_note, date_from=date_from, date_to=date_to,
                          tags=tags, include_bloggers=include_bloggers, orientation=orientation,
                          min_duration=min_duration, max_duration=max_duration, min_size=min_size,
                          view=view, include_replies=include_replies, post_kinds=post_kinds, tags_mode=tags_mode,
                          collection_id=collection_id)

    @app.delete('/api/v1/posts/{identifier}')
    def remove_post(identifier: str, _=Depends(admin)):
        result = delete_archive(store, worker, identifier=identifier, delete_files=True, media_assets=media_assets)
        if result is None:
            raise HTTPException(404, '帖子不存在')
        return result

    @app.patch('/api/v1/posts/{identifier}')
    def edit_post(identifier: str, body: PostEdit, _=Depends(admin)):
        fields = body.model_dump(exclude_none=True)
        if not fields:
            raise ValueError('没有要更新的内容')
        if 'tags' in fields:
            fields['tags'] = ','.join(dict.fromkeys(t.strip() for t in fields['tags'].replace('，', ',').split(',') if t.strip()))
        clause = ','.join(k + '=?' for k in fields)
        if not store.execute('UPDATE posts SET ' + clause + ' WHERE id=?', [*fields.values(), identifier]):
            raise HTTPException(404, '帖子不存在')
        return {'ok': True}

    video_path, video_alias = '/api/v1/media/videos', '/api/v1/media/feed'
    redesign_router = APIRouter()
    register_redesign_routes(redesign_router, store, worker, export_manager, analysis_bridge, admin)
    # Use the profile-aware handlers below instead of registering either legacy video route twice.
    redesign_router.routes[:] = [route for route in redesign_router.routes if route.path not in (video_path, video_alias)]
    app.include_router(redesign_router)

    @app.get(video_alias, dependencies=[Depends(admin)])
    @app.get(video_path, dependencies=[Depends(admin)])
    def videos(q: str = Query('', max_length=200), user: str = '', favorite: bool = False, tag: str = '',
               tags: str = Query('', max_length=1000), tags_mode: Literal['any', 'all'] = 'any',
               has_note: bool = False, date_from: str = '', date_to: str = '',
               orientation: Literal['', 'landscape', 'portrait', 'square'] = '',
               min_duration: float | None = None, max_duration: float | None = None, min_size: int | None = None,
               collection_id: int | None = Query(None, ge=1, le=2**63-1),
               order: Literal['timeline', 'oldest', 'random'] = 'timeline',
               seed: str = Query('', max_length=256), cursor: str = Query('', max_length=2048), limit: int = 24,
               view: str = '', include_replies: bool = False):
        return list_video_feed(store, q=q, user=user, favorite=favorite, tag=tag, tags=tags, tags_mode=tags_mode,
                               has_note=has_note, date_from=date_from, date_to=date_to, orientation=orientation,
                               min_duration=min_duration, max_duration=max_duration, min_size=min_size,
                               collection_id=collection_id, order=order, seed=seed, cursor=cursor, limit=limit,
                               view=view, include_replies=include_replies)

    @app.get('/api/v1/media/{identifier}')
    def media_file(identifier: int, request: Request, download: bool = False, _=Depends(admin)):
        rows = store.query('SELECT path FROM media WHERE id=?', (identifier,))
        if not rows:
            raise HTTPException(404, '媒体不存在')
        try:
            path = safe_file(store, rows[0]['path'])
            response = cached_file_response(request, path, filename=path.name if download else None)
        except (ValueError, FileNotFoundError, NotADirectoryError):
            raise HTTPException(404, '媒体文件不存在，请检查存储卷') from None
        request.state.archive_cached = True
        return response

    @app.get('/api/v1/media/{identifier}/thumb')
    def thumbnail(identifier: int, request: Request, _=Depends(admin)):
        try:
            path = media_assets.get_thumbnail(identifier)
            if path is None:
                raise HTTPException(404, '缩略图不可用')
            response = cached_file_response(request, path, media_type='image/webp', content_etag=True)
        except ThumbBusyError as exc:
            return JSONResponse({'error': '缩略图生成繁忙，请稍后重试'}, status_code=503,
                                headers={'Retry-After': str(exc.retry_after)})
        except (FileNotFoundError, NotADirectoryError):
            raise HTTPException(404, '缩略图不可用') from None
        request.state.archive_cached = True
        return response

    register_sharing(app, store, admin, public_origin)
    register_maintenance_routes(app, maintenance_service, admin)
    register_library_health_routes(app, library_health, library_health_admin)
    register_account_routes(app, account_pool, admin, lambda cookies, proxy: engine.probe_x_connection(cookies, proxy),
                            probe_slots=probe_slots)
    register_backup_routes(app, backup_service, admin)

    @app.get('/')
    def index():
        if (STATIC / 'index.html').exists():
            html = (STATIC / 'index.html').read_text(encoding='utf-8')
            return HTMLResponse(html, headers={'Cache-Control': 'no-cache'})
        return {'message': 'X Archive API is running'}

    @app.get('/static/{filename}')
    def static_file(filename: str):
        if filename not in ('app.js', 'feed.js', 'management.js', 'style.css', 'feed.css', 'management.css',
                            'viewer.js', 'viewer.css', 'share.js', 'share.css',
                            'profile.js', 'profile.css', 'queue.js', 'queue.css',
                            'x-theme.css', 'video_player.js', 'export_studio.js'):
            raise HTTPException(404, '文件不存在')
        return FileResponse(STATIC / filename, headers={'Cache-Control': 'no-cache'})

    @app.get('/integrations/xarchive.user.js')
    def userscript():
        return FileResponse(USERSCRIPT, media_type='application/javascript')

    return app
