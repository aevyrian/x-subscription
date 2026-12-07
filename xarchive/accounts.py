"""X account credentials and revision-scoped outcomes, separate from task dispatch."""

import json
import math
import re
import threading
import time
import uuid
from urllib.parse import unquote, urlsplit
from contextlib import nullcontext

from fastapi import APIRouter, Depends, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, SecretStr


PRIMARY = 'primary'
MAX_ACCOUNTS = 20
MAX_COOKIE_LENGTH = 100_000
MAX_PRIORITY = 2**31 - 1
SHARED_COOLDOWN_KEY = 'x_shared_rate_limit_until'
PROBE_RETRY_AFTER = 900
# A 401 still needs a fresh cookie, but it must never lock the queue forever: retry after an hour.
AUTH_RETRY_AFTER = 3600
COOKIE_OCTETS = re.compile(r'[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+')
HANDLE = re.compile(r'[A-Za-z0-9_]{1,15}')
AUTH_ERRORS = ('auth_failed', 'auth_expired', 'unauthorized', 'forbidden')
INVALID_COOKIE = 'Cookie 格式无效，请检查登录凭据'


class AccountNotFound(LookupError):
    pass


class AccountConflict(ValueError):
    pass


class _AccountInputError(ValueError):
    pass


def _decode(raw):
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):
        return None


def _setting(db, key):
    row = db.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
    return _decode(row[0]) if row else None


def _write_setting(db, key, value):
    db.execute('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
               (key, json.dumps(value)))


def _deadline(value):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return 0
    return number if math.isfinite(number) and number > 0 else 0


def _cookies(value):
    if not isinstance(value, dict):
        return {}
    auth, csrf = value.get('auth_token'), value.get('ct0')
    if not isinstance(auth, str) or not COOKIE_OCTETS.fullmatch(auth):
        return {}
    if csrf in (None, ''):
        return {'auth_token': auth}
    if not isinstance(csrf, str) or not COOKIE_OCTETS.fullmatch(csrf):
        return {}
    return {'auth_token': auth, 'ct0': csrf}


def _parse(raw):
    # Store may call init_schema while engine imports it through library.
    from .engine import parse_cookies

    if not isinstance(raw, str) or len(raw) > MAX_COOKIE_LENGTH:
        raise _AccountInputError(INVALID_COOKIE)
    try:
        cookies = _cookies(parse_cookies(raw))
    except ValueError:
        raise _AccountInputError(INVALID_COOKIE) from None
    if not cookies:
        raise _AccountInputError(INVALID_COOKIE)
    return cookies


def _label(value):
    label = value.strip() if isinstance(value, str) else ''
    if not 1 <= len(label) <= 100 or re.search(r'\b(?:auth_token|ct0)\s*=', label, re.IGNORECASE):
        raise _AccountInputError('账号名称须为 1–100 个字符，且不能填写 Cookie')
    return label


def _flags(enabled, priority):
    if enabled is not None and type(enabled) is not bool:
        raise _AccountInputError('账号启用状态无效')
    if priority is not None and (type(priority) is not int or not 0 <= priority <= MAX_PRIORITY):
        raise _AccountInputError('账号优先级必须是非负整数')


def _contains_secret(value, secrets):
    return any(secret == value or (len(secret) >= 4 and secret in value) for secret in secrets)


def _guard_label(label, *cookie_sets):
    if any(_contains_secret(label, cookies.values()) for cookies in cookie_sets):
        raise _AccountInputError('账号名称不能包含 Cookie 凭据，请更换名称')


def _public_handle(name, cookies, proxy=None):
    if not isinstance(name, str) or not HANDLE.fullmatch(name):
        return None
    secrets = list(cookies.values())
    if isinstance(proxy, str):
        try:
            parsed = urlsplit(proxy)
            secrets.extend(unquote(value) for value in (parsed.username, parsed.password) if value)
        except ValueError:
            pass
    return None if _contains_secret(name, secrets) else name


def _public(row):
    cookies = _cookies(_decode(row['cookies_json']))
    label = row['label']
    if _contains_secret(label, cookies.values()):
        label = '主账号' if row['id'] == PRIMARY else 'X 账号'
    return {
        'id': row['id'], 'label': label, 'is_primary': row['id'] == PRIMARY,
        'configured': bool(cookies), 'enabled': bool(row['enabled']), 'priority': row['priority'],
        'cooldown_until': row['cooldown_until'], 'auth_state': row['auth_state'],
        'last_error': row['last_error'] if row['last_error'] in AUTH_ERRORS else '',
        'last_ok_at': row['last_ok_at'], 'screen_name': _public_handle(row['screen_name'], cookies),
        'consecutive_failures': row['consecutive_failures'], 'credential_revision': row['credential_revision'],
        'created': row['created'], 'updated': row['updated'],
    }


def init_schema(db):
    """Initialize in the caller's transaction without committing other migrations."""
    if not db.in_transaction:
        db.execute('BEGIN IMMEDIATE')
    db.execute('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.execute('''CREATE TABLE IF NOT EXISTS x_accounts (
        id TEXT PRIMARY KEY, label TEXT NOT NULL, cookies_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 100,
        cooldown_until REAL NOT NULL DEFAULT 0, auth_state TEXT NOT NULL DEFAULT 'unknown',
        last_error TEXT NOT NULL DEFAULT '', last_ok_at REAL, screen_name TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0, credential_revision INTEGER NOT NULL DEFAULT 1,
        auth_version INTEGER NOT NULL DEFAULT 0,
        created REAL NOT NULL, updated REAL NOT NULL)''')
    if 'auth_version' not in {row[1] for row in db.execute('PRAGMA table_info(x_accounts)')}:
        db.execute('ALTER TABLE x_accounts ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0')
    if db.execute("SELECT 1 FROM settings WHERE key='x_accounts_v1'").fetchone():
        return
    if not db.execute("SELECT 1 FROM x_accounts WHERE id='primary'").fetchone():
        now = time.time()
        cookies = _cookies(_setting(db, 'x_cookies'))
        until = _deadline(_setting(db, 'x_rate_limit_until'))
        db.execute('''INSERT INTO x_accounts(id,label,priority,cookies_json,cooldown_until,auth_state,created,updated)
                      VALUES ('primary','主账号',10,?,?,?,?,?)''',
                   (json.dumps(cookies), until if until > now else 0,
                    'unknown' if cookies else 'unconfigured', now, now))
    _write_setting(db, 'x_accounts_v1', 1)


def _account(db, account_id):
    row = db.execute('SELECT * FROM x_accounts WHERE id=?', (account_id,)).fetchone()
    if row is None:
        raise AccountNotFound('X 账号不存在')
    return row


def _credentials(row, cookies):
    return {'account_id': row['id'], 'cookies': cookies, 'credential_revision': row['credential_revision'],
            'auth_version': row['auth_version']}


def _replace_cookies(db, account_id, cookies, now):
    changed = db.execute('''UPDATE x_accounts SET cookies_json=?, auth_state=?, last_error='', screen_name=NULL,
                            last_ok_at=NULL, consecutive_failures=0,
                            cooldown_until=CASE WHEN auth_state='invalid' THEN 0 ELSE cooldown_until END,
                            credential_revision=credential_revision+1, updated=? WHERE id=?''',
                         (json.dumps(cookies), 'ok' if cookies else 'unconfigured', now, account_id)).rowcount
    if not changed:
        raise AccountNotFound('X 账号不存在')
    # The old settings API and old engine can still read the primary account during rollout.
    if account_id == PRIMARY:
        _write_setting(db, 'x_cookies', cookies)
        db.execute("""INSERT INTO settings VALUES ('x_cookie_revision','1')
                      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1""")


class AccountPool:
    def __init__(self, store):
        self.store = store

    def list_accounts(self):
        return [_public(row) for row in self.store.query('SELECT * FROM x_accounts ORDER BY priority,created,id')]

    def primary_configured(self):
        rows = self.store.query("SELECT cookies_json FROM x_accounts WHERE id='primary'")
        return bool(rows and _cookies(_decode(rows[0]['cookies_json'])))

    def sync_primary_cookies(self, db, cookies_dict):
        """Replace the primary and legacy mirror in the caller's transaction, preserving 429 windows."""
        cookies = _cookies(cookies_dict)
        if not cookies and cookies_dict != {}:
            raise _AccountInputError(INVALID_COOKIE)
        if not db.in_transaction:
            db.execute('BEGIN IMMEDIATE')
        row = db.execute("SELECT label,cookies_json FROM x_accounts WHERE id='primary'").fetchone()
        if row:
            _guard_label(row[0], _cookies(_decode(row[1])), cookies)
        _replace_cookies(db, PRIMARY, cookies, time.time())

    def create_account(self, label, cookies_raw, *, enabled=True, priority=100):
        label, cookies = _label(label), _parse(cookies_raw)
        _guard_label(label, cookies)
        _flags(enabled, priority)
        if enabled is None or priority is None:
            raise _AccountInputError('账号启用状态与优先级不能为空')
        identifier = uuid.uuid4().hex
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if db.execute('SELECT count(*) FROM x_accounts').fetchone()[0] >= MAX_ACCOUNTS:
                raise _AccountInputError(f'最多只能配置 {MAX_ACCOUNTS} 个 X 账号')
            now = time.time()
            db.execute('''INSERT INTO x_accounts(id,label,cookies_json,enabled,priority,created,updated)
                          VALUES (?,?,?,?,?,?,?)''', (identifier, label, json.dumps(cookies), enabled, priority, now, now))
            return _public(_account(db, identifier))

    def update_account(self, account_id, *, label=None, cookies_raw=None, clear_cookies=False,
                       enabled=None, priority=None, clear_local_backoff=False):
        if type(clear_cookies) is not bool or type(clear_local_backoff) is not bool:
            raise _AccountInputError('清除选项必须为布尔值')
        if clear_cookies and cookies_raw is not None:
            raise _AccountInputError('不能同时更新和清除 Cookie')
        label = _label(label) if label is not None else None
        cookies = {} if clear_cookies else _parse(cookies_raw) if cookies_raw is not None else None
        _flags(enabled, priority)
        edit_metadata = label is not None or enabled is not None or priority is not None or clear_local_backoff
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = _account(db, account_id)
            if cookies is None and not edit_metadata:
                return _public(row)
            if label is not None or cookies is not None:
                _guard_label(label if label is not None else row['label'],
                             _cookies(_decode(row['cookies_json'])), cookies or {})
            now = time.time()
            if cookies is not None:
                _replace_cookies(db, account_id, cookies, now)
            if edit_metadata:
                db.execute('''UPDATE x_accounts SET label=COALESCE(?,label), enabled=COALESCE(?,enabled),
                              priority=COALESCE(?,priority),
                              consecutive_failures=CASE WHEN ? THEN 0 ELSE consecutive_failures END,
                              updated=? WHERE id=?''', (label, enabled, priority, clear_local_backoff, now, account_id))
                if clear_local_backoff:
                    # Reset is an explicit recovery: clear auth/risk failures so the account is retried again,
                    # while rate-limit cooldowns keep protecting the upstream.
                    db.execute('''UPDATE x_accounts SET last_error='',
                                  cooldown_until=CASE WHEN auth_state='invalid' THEN 0 ELSE cooldown_until END,
                                  auth_state=CASE WHEN auth_state='invalid' THEN
                                              CASE WHEN cookies_json='{}' THEN 'unconfigured' ELSE 'ok' END
                                          ELSE auth_state END
                                  WHERE id=?''', (account_id,))
            return _public(_account(db, account_id))

    def delete_account(self, account_id):
        if account_id == PRIMARY:
            raise _AccountInputError('不能删除主账号，可清除 Cookie')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            _account(db, account_id)
            # The task dispatcher owns this column and may not have been migrated yet.
            if any(col[1] == 'account_id' for col in db.execute('PRAGMA table_info(tasks)')) and db.execute('''
                SELECT 1 FROM tasks WHERE account_id=? AND status IN ('queued','running','retry','awaiting_confirmation') LIMIT 1
            ''', (account_id,)).fetchone():
                raise AccountConflict('该账号仍有活跃任务，暂时不能删除')
            db.execute('DELETE FROM x_accounts WHERE id=?', (account_id,))

    def select_account(self, preferred_id=None, now=None, *, db=None):
        """Return (private credential context, None) or (None, wait reason)."""
        now = time.time() if now is None else now
        with (self.store.connect() if db is None else nullcontext(db)) as db:
            if not db.in_transaction:
                db.execute('BEGIN')
            shared = _deadline(_setting(db, SHARED_COOLDOWN_KEY))
            if preferred_id is not None:
                try:
                    rows = [_account(db, preferred_id)]
                except AccountNotFound:
                    return None, 'unconfigured'
            else:
                rows = db.execute('''SELECT * FROM x_accounts ORDER BY priority,consecutive_failures,
                                     COALESCE(last_ok_at,0) DESC,id''')
            reasons = set()
            for row in rows:
                cookies = _cookies(_decode(row['cookies_json']))
                if not row['enabled']:
                    reasons.add('disabled')
                elif not cookies:
                    reasons.add('unconfigured')
                elif max(shared, row['cooldown_until']) > now:
                    # Cooldown covers both rate limits and auth/risk failures; the account is probed again once it ends.
                    reasons.add('cooldown')
                else:
                    return _credentials(row, cookies), None
            return None, next((reason for reason in ('cooldown', 'disabled') if reason in reasons), 'unconfigured')

    def record_rate_limit(self, account_id, credential_revision, retry_after, *, scope='account', now=None, db=None):
        now = time.time() if now is None else now
        try:
            delay = float(retry_after)
        except (TypeError, ValueError, OverflowError):
            delay = math.nan
        until = now + delay
        if delay < 0 or scope not in ('account', 'shared') or not math.isfinite(until):
            raise _AccountInputError('X 冷却类型或时长无效')
        with (self.store.connect() if db is None else nullcontext(db)) as db:
            changed = db.execute('''UPDATE x_accounts SET cooldown_until=MAX(cooldown_until,?),updated=?
                                    WHERE id=? AND credential_revision=?''',
                                 (until, now, account_id, credential_revision)).rowcount
            if changed and scope == 'shared':
                _write_setting(db, SHARED_COOLDOWN_KEY, max(until, _deadline(_setting(db, SHARED_COOLDOWN_KEY))))
            return bool(changed)

    def record_auth_failure(self, account_id, credential_revision, reason='auth_failed', *, auth_version=None, db=None):
        code = reason if reason in AUTH_ERRORS else 'auth_failed'
        now = time.time()
        # 403/risk-control and 401 both cool down, so the pool probes again later instead of banning the account.
        delay = PROBE_RETRY_AFTER if code == 'forbidden' else AUTH_RETRY_AFTER
        with (self.store.connect() if db is None else nullcontext(db)) as db:
            return bool(db.execute('''UPDATE x_accounts SET auth_state='invalid',last_error=?,
                             cooldown_until=MAX(cooldown_until,?),auth_version=auth_version+1,
                             consecutive_failures=consecutive_failures+1,updated=? WHERE id=? AND credential_revision=?
                             AND (? IS NULL OR auth_version=?)''',
                                   (code, now + delay, now, account_id, credential_revision,
                                    auth_version, auth_version)).rowcount)

    def record_success(self, account_id, credential_revision, screen_name=None, *, auth_version=None, db=None):
        with (self.store.connect() if db is None else nullcontext(db)) as db:
            if not db.in_transaction:
                db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT cookies_json,auth_state,auth_version FROM x_accounts WHERE id=? AND credential_revision=?',
                             (account_id, credential_revision)).fetchone()
            if not row or (row['auth_state'] == 'invalid' if auth_version is None else row['auth_version'] != auth_version):
                return False
            name = _public_handle(screen_name, _cookies(_decode(row['cookies_json'])), _setting(db, 'x_proxy'))
            now = time.time()
            db.execute('''UPDATE x_accounts SET auth_state='ok',last_error='',consecutive_failures=0,last_ok_at=?,
                          cooldown_until=CASE WHEN auth_state='invalid' THEN 0 ELSE cooldown_until END,
                          auth_version=auth_version+(auth_state='invalid'),
                          screen_name=CASE WHEN ? THEN ? ELSE screen_name END,updated=? WHERE id=? AND credential_revision=?''',
                       (now, screen_name is not None, name, now, account_id, credential_revision))
            return True

    def effective_cooldown_until(self, now=None, *, db=None):
        now = time.time() if now is None else now
        with (self.store.connect() if db is None else nullcontext(db)) as db:
            if not db.in_transaction:
                db.execute('BEGIN')
            shared = _deadline(_setting(db, SHARED_COOLDOWN_KEY))
            if shared > now:
                return shared
            # Invalid accounts count: the UI must show the same deadline the dispatcher honours.
            rows = db.execute("SELECT cookies_json,cooldown_until FROM x_accounts WHERE enabled=1")
            first = min((row['cooldown_until'] for row in rows if _cookies(_decode(row['cookies_json']))), default=0)
            return first if first > now else 0

    def _probe_context(self, account_id):
        with self.store.connect() as db:
            db.execute('BEGIN')
            row = _account(db, account_id)
            now = time.time()
            shared = _deadline(_setting(db, SHARED_COOLDOWN_KEY))
            # An explicit retest/reset must be able to recover an auth-invalid account; only shared limits still gate it.
            until = shared if shared > now else row['cooldown_until']
            if shared <= now and row['auth_state'] == 'invalid':
                until = 0
            return row, _cookies(_decode(row['cookies_json'])), _setting(db, 'x_proxy') or None, until


class _AccountRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def safe_response(request):
            try:
                return await handle(request)
            except RequestValidationError:
                # FastAPI otherwise includes untrusted input and extra field names in a 422 response.
                raise HTTPException(422, '账号请求格式无效，请检查字段和范围') from None
            except AccountNotFound as exc:
                raise HTTPException(404, str(exc)) from None
            except AccountConflict as exc:
                raise HTTPException(409, str(exc)) from None
            except _AccountInputError as exc:
                raise HTTPException(400, str(exc)) from None
            except ValueError:
                raise HTTPException(500, '无法处理 X 账号请求') from None

        return safe_response


class _Body(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class _Create(_Body):
    label: str = Field(min_length=1, max_length=100)
    cookies: SecretStr = Field(min_length=1, max_length=MAX_COOKIE_LENGTH)
    enabled: bool = True
    priority: int = Field(default=100, ge=0, le=MAX_PRIORITY)


class _Update(_Body):
    label: str | None = Field(default=None, min_length=1, max_length=100)
    cookies: SecretStr | None = Field(default=None, max_length=MAX_COOKIE_LENGTH)
    clear_cookies: bool = False
    enabled: bool | None = None
    priority: int | None = Field(default=None, ge=0, le=MAX_PRIORITY)
    clear_local_backoff: bool = False


def _cooling(retry_after):
    # The application's HTTPException handler does not copy response headers.
    return JSONResponse({'error': 'X 账号处于上游冷却中，请稍后再试'}, status_code=429,
                        headers={'Retry-After': str(max(1, math.ceil(retry_after)))})


def register_account_routes(app, pool, admin, probe_fn, *, probe_slots=None):
    """The injected probe uses the existing (cookies, proxy) -> (HTTP status, screen name) contract."""
    router = APIRouter(prefix='/api/v1/accounts', route_class=_AccountRoute, dependencies=[Depends(admin)])
    probe_slots = probe_slots if probe_slots is not None else threading.BoundedSemaphore(2)

    @router.get('')
    def list_accounts():
        return {'items': pool.list_accounts()}

    @router.post('', status_code=201)
    def create_account(body: _Create):
        return pool.create_account(body.label, body.cookies.get_secret_value(), enabled=body.enabled, priority=body.priority)

    @router.patch('/{account_id}')
    def update_account(account_id: str, body: _Update):
        return pool.update_account(account_id, label=body.label,
                                   cookies_raw=body.cookies.get_secret_value() if body.cookies is not None else None,
                                   clear_cookies=body.clear_cookies, enabled=body.enabled, priority=body.priority,
                                   clear_local_backoff=body.clear_local_backoff)

    @router.delete('/{account_id}')
    def delete_account(account_id: str):
        pool.delete_account(account_id)
        return {'ok': True}

    @router.post('/{account_id}/test')
    def test_account(account_id: str, body: _Body | None = None):
        if not probe_slots.acquire(blocking=False):
            raise HTTPException(429, '连接测试正在进行中，请稍候')
        try:
            row, cookies, proxy, until = pool._probe_context(account_id)
            remaining = until - time.time()
            if remaining > 0:
                return _cooling(remaining)
            if not row['enabled'] or not cookies:
                raise HTTPException(400, '请先启用账号并配置 X Cookie')
            revision = row['credential_revision']
            try:
                status, name = probe_fn(cookies, proxy)
            except TimeoutError:
                raise HTTPException(504, 'X 连接测试超时') from None
            except Exception:
                raise HTTPException(502, '无法验证 X 连接，请检查网络或代理') from None
            if status == 429:
                if pool.record_rate_limit(account_id, revision, PROBE_RETRY_AFTER):
                    return _cooling(PROBE_RETRY_AFTER)
            elif status in (401, 403):
                reason = 'forbidden' if status == 403 else 'unauthorized'
                if pool.record_auth_failure(account_id, revision, reason, auth_version=row['auth_version']):
                    raise HTTPException(400, 'X 登录未通过，请检查 Cookie 或账号状态')
            elif status == 200 and isinstance(name, str) and HANDLE.fullmatch(name):
                public_name = _public_handle(name, cookies, proxy)
                # An unsafe name remains opaque even if the proxy changed during the request.
                if pool.record_success(account_id, revision, name if public_name is not None else '',
                                       auth_version=row['auth_version']):
                    return {'ok': True, 'screen_name': public_name}
            else:
                raise HTTPException(502, '未能验证 X 登录，请检查网络或代理')
            raise HTTPException(409, '账号凭据已更新，请重新测试')
        finally:
            probe_slots.release()

    app.include_router(router)
