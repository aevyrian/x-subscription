import hashlib
import hmac
import os
import secrets
import sqlite3
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from .store import Store, target
from .worker import Worker

STATIC = Path(__file__).resolve().parent / 'static'


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def password_hash(value, salt):
    return hashlib.scrypt(value.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()


class Body(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class Password(Body):
    password: SecretStr = Field(min_length=8, max_length=256)


class Intake(Body):
    url: str = Field(min_length=1, max_length=2048)
    mode: str = Field(default='download', pattern='^(download|blogger|subscribe)$')
    limit: int = Field(default=100, ge=1, le=10000)
    interval_minutes: int = Field(default=360, ge=15, le=43200)


class BloggerEdit(Body):
    display_name: str = Field(default='', max_length=100)
    note: str = Field(default='', max_length=2000)


class SubscriptionEdit(Body):
    enabled: bool
    interval_minutes: int = Field(ge=15, le=43200)
    limit: int = Field(ge=1, le=10000)


class ClientNew(Body):
    name: str = Field(min_length=1, max_length=60)


class SettingsEdit(Body):
    cookies: SecretStr | None = Field(default=None, max_length=100000)
    clear_cookies: bool = False
    default_limit: int = Field(default=100, ge=1, le=10000)
    default_interval: int = Field(default=360, ge=15, le=43200)
    timeout_minutes: int = Field(default=60, ge=1, le=1440)


class PostEdit(Body):
    favorite: bool | None = None
    tags: str | None = Field(default=None, max_length=500)
    note: str | None = Field(default=None, max_length=4000)


def create_app(data_dir=None, run_worker=True, runner=None):
    store = Store(data_dir or os.environ.get('XARCHIVE_DATA', 'data'))
    from .engine import Engine, parse_cookies
    from .library import list_posts, safe_file
    if runner is None and run_worker:
        runner = Engine(store)
    worker = Worker(store, runner)
    login_lock = threading.Lock()
    failures = []

    @asynccontextmanager
    async def lifespan(app):
        if run_worker:
            worker.start()
        yield
        if run_worker:
            worker.stop()

    app = FastAPI(title='X Archive', lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store, app.state.worker = store, worker

    @app.exception_handler(ValueError)
    async def bad_value(request, exc):
        return JSONResponse({'error': str(exc)}, status_code=400)

    @app.exception_handler(HTTPException)
    async def http_error(request, exc):
        return JSONResponse({'error': exc.detail}, status_code=exc.status_code)

    from fastapi.exceptions import RequestValidationError

    @app.exception_handler(RequestValidationError)
    async def invalid_body(request, exc):
        # Pydantic's default response can echo passwords or Cookie input.
        return JSONResponse({'error': '输入格式不正确，请检查字段和范围'}, status_code=422)

    @app.middleware('http')
    async def guards(request, call_next):
        if request.method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            if int(request.headers.get('content-length', '0') or 0) > 131072:
                return JSONResponse({'error': '请求过大'}, status_code=413)
            origin = request.headers.get('origin')
            expected = str(request.base_url).rstrip('/')
            # Bearer credentials are explicit, not ambient browser cookies; GM requests may carry X's Origin.
            if origin and origin != expected and not request.headers.get('authorization', '').startswith('Bearer '):
                return JSONResponse({'error': '不接受跨站网页请求；浮窗请使用连接凭据'}, status_code=403)
        response = await call_next(request)
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['Referrer-Policy'] = 'same-origin'
        response.headers['Content-Security-Policy'] = "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
        if request.url.path.startswith('/api/'):
            response.headers['Cache-Control'] = 'no-store'
        return response

    def identity(request: Request):
        header = request.headers.get('authorization', '')
        if header.startswith('Bearer '):
            token = header[7:]
            if len(token) <= 256:
                rows = store.query('SELECT id FROM clients WHERE digest=?', (digest(token),))
                if rows:
                    return 'scriptcat:' + rows[0]['id']
        session = request.cookies.get('session', '')
        if session and len(session) <= 256 and store.query('SELECT 1 FROM sessions WHERE digest=? AND expires>?', (digest(session), time.time())):
            return 'website'
        raise HTTPException(401, '请先登录或填写连接凭据')

    def admin(who=Depends(identity)):
        if who != 'website':
            raise HTTPException(403, '此操作需要网站登录')
        return who

    def session(response, request):
        value = secrets.token_urlsafe(32)
        store.execute('DELETE FROM sessions WHERE expires<=?', (time.time(),))
        store.execute('INSERT INTO sessions VALUES (?,?)', (digest(value), time.time() + 7 * 86400))
        response.set_cookie('session', value, httponly=True, samesite='strict', secure=request.url.scheme == 'https', max_age=7 * 86400)

    @app.get('/health')
    def health():
        store.query('SELECT 1')
        return {'status': 'ok', 'worker': bool(worker.thread and worker.thread.is_alive())}

    @app.get('/api/v1/auth')
    def auth_state(request: Request):
        try:
            logged_in = identity(request) == 'website'
        except HTTPException:
            logged_in = False
        return {'setup_required': not bool(store.setting('admin')), 'logged_in': logged_in}

    @app.post('/api/v1/auth/setup')
    def setup(body: Password, request: Request, response: Response):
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
            failures[:] = [t for t in failures if t > now - 300]
            if len(failures) >= 10:
                raise HTTPException(429, '登录尝试过多，请 5 分钟后再试')
            value = store.setting('admin')
            if not value or not hmac.compare_digest(password_hash(body.password.get_secret_value(), value['salt']), value['hash']):
                failures.append(now)
                raise HTTPException(401, '密码不正确')
            failures.clear()
        session(response, request)
        return {'ok': True}

    @app.post('/api/v1/auth/logout')
    def logout(request: Request, response: Response, _=Depends(admin)):
        store.execute('DELETE FROM sessions WHERE digest=?', (digest(request.cookies.get('session', '')),))
        response.delete_cookie('session')
        return {'ok': True}

    @app.get('/api/v1/stats')
    def stats(_=Depends(admin)):
        return {**{t: store.query(f'SELECT COUNT(*) n FROM {t}')[0]['n'] for t in ('posts', 'media', 'bloggers', 'subscriptions')},
                'active_tasks': store.query("SELECT COUNT(*) n FROM tasks WHERE status IN ('queued','running','retry')")[0]['n']}

    @app.post('/api/v1/tasks')
    def submit(body: Intake, who=Depends(identity)):
        if body.mode == 'subscribe':
            task, duplicate = store.subscribe(body.url, body.interval_minutes, body.limit)
        elif body.mode == 'blogger':
            parsed = target(body.url)
            with store.connect() as db:
                store.add_blogger(parsed['user'], db)
            return {'user': parsed['user'], 'archive_path': '/?user=' + parsed['user']}
        else:
            task, duplicate = store.submit(body.url, body.limit, who)
        return {'task': task, 'duplicate': duplicate, 'archive_path': archive_path(task)}

    def archive_path(task):
        return '/?post=' + task['post_id'] if task['post_id'] else '/?user=' + task['user']

    @app.get('/api/v1/tasks')
    def tasks(limit: int = 100, offset: int = 0, _=Depends(admin)):
        return {'items': store.query('SELECT * FROM tasks ORDER BY created DESC LIMIT ? OFFSET ?', (max(1, min(limit, 200)), max(0, offset)))}

    @app.get('/api/v1/tasks/{identifier}')
    def task_detail(identifier: str, _=Depends(identity)):
        rows = store.query('SELECT * FROM tasks WHERE id=?', (identifier,))
        if not rows:
            raise HTTPException(404, '任务不存在')
        return {'task': rows[0], 'archive_path': archive_path(rows[0])}

    @app.post('/api/v1/tasks/{identifier}/{action}')
    def task_action(identifier: str, action: str, _=Depends(admin)):
        if action == 'cancel':
            if not store.cancel(identifier):
                raise HTTPException(409, '该任务已结束或不存在')
        elif action == 'retry':
            store.retry(identifier)
        else:
            raise HTTPException(404, '操作不存在')
        return {'ok': True}

    @app.get('/api/v1/bloggers')
    def bloggers(_=Depends(admin)):
        return {'items': store.query('''SELECT b.*, (SELECT COUNT(*) FROM posts p WHERE p.user=b.user) post_count,
                       COALESCE(s.enabled,0) subscribed FROM bloggers b LEFT JOIN subscriptions s ON s.user=b.user
                       ORDER BY b.created DESC''')}

    @app.patch('/api/v1/bloggers/{user}')
    def edit_blogger(user: str, body: BloggerEdit, _=Depends(admin)):
        if not store.execute('UPDATE bloggers SET display_name=?,note=? WHERE user=?', (body.display_name, body.note, user)):
            raise HTTPException(404, '博主不存在')
        return {'ok': True}

    @app.get('/api/v1/subscriptions')
    def subscriptions(_=Depends(admin)):
        return {'items': store.query('SELECT * FROM subscriptions ORDER BY user')}

    @app.patch('/api/v1/subscriptions/{user}')
    def edit_subscription(user: str, body: SubscriptionEdit, _=Depends(admin)):
        if not store.execute('UPDATE subscriptions SET enabled=?,interval_minutes=?,limit_count=?,next_run=? WHERE user=?',
                             (body.enabled, body.interval_minutes, body.limit, time.time() + body.interval_minutes * 60, user)):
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

    @app.get('/api/v1/settings')
    def settings(_=Depends(admin)):
        import gallery_dl.version
        return {'cookie_configured': bool(store.setting('x_cookies')),
                'default_limit': store.setting('default_limit', 100),
                'default_interval': store.setting('default_interval', 360),
                'timeout_minutes': store.setting('timeout_minutes', 60),
                'engine_version': gallery_dl.version.__version__, 'data_dir': str(store.root)}

    @app.put('/api/v1/settings')
    def save_settings(body: SettingsEdit, _=Depends(admin)):
        cookies = None
        if body.clear_cookies:
            cookies = {}
        elif body.cookies and body.cookies.get_secret_value().strip():
            cookies = parse_cookies(body.cookies.get_secret_value())
        # Validate everything before persisting any settings.
        with store.connect() as db:
            import json
            values = {k: getattr(body, k) for k in ('default_limit', 'default_interval', 'timeout_minutes')}
            if cookies is not None:
                values['x_cookies'] = cookies
            for key, value in values.items():
                db.execute('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', (key, json.dumps(value)))
        return {'ok': True}

    @app.get('/api/v1/posts')
    def posts(q: str = '', user: str = '', post: str = '', favorite: bool = False,
              tag: str = '', kind: str = '', limit: int = 30, offset: int = 0, _=Depends(admin)):
        return list_posts(store, q, user, post, favorite, tag, kind, limit, offset)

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

    @app.get('/api/v1/media/{identifier}')
    def media_file(identifier: int, _=Depends(admin)):
        rows = store.query('SELECT path FROM media WHERE id=?', (identifier,))
        if not rows:
            raise HTTPException(404, '媒体不存在')
        try:
            path = safe_file(store, rows[0]['path'])
        except ValueError:
            raise HTTPException(404, '媒体文件不存在，请检查存储卷')
        return FileResponse(path, headers={'Cache-Control': 'private, max-age=3600'})

    @app.get('/')
    def index():
        if (STATIC / 'index.html').exists():
            return FileResponse(STATIC / 'index.html')
        return {'message': 'X Archive API is running'}

    @app.get('/static/{filename}')
    def static_file(filename: str):
        if filename not in ('app.js', 'style.css'):
            raise HTTPException(404, '文件不存在')
        return FileResponse(STATIC / filename)

    @app.get('/integrations/xarchive.user.js')
    def userscript():
        return FileResponse(Path(__file__).resolve().parent / 'integration' / 'xarchive.user.js',
                            media_type='application/javascript')

    return app
