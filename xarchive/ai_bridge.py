"""Explicitly confirmed analysis runs and a direct, DNS-pinned HTTP transport."""

import hashlib
import hmac
import http.client
import ipaddress
import json
import queue
import re
import secrets
import socket
import ssl
import threading
import time
import uuid
import zlib
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import urlsplit

from .exports import EXPORT_INSTRUCTIONS, ExportError


MAX_RESPONSE_BYTES = 1024 * 1024
_MAX_WIRE_BYTES = MAX_RESPONSE_BYTES + 65_536
_TYPES = ('openai_compatible', 'local_webhook')
_CONNECTION = 'analysis_connection:'
_RUN = 'analysis_run:'
_IDEMPOTENCY = 'analysis_idempotency:'
_PROCESS = uuid.uuid4().hex
_ID = re.compile(r'[0-9a-f]{32}')
_HOST = re.compile(r'[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?')
_PUBLIC_HOSTS = frozenset(('api.openai.com', 'openrouter.ai', 'api.deepseek.com', 'generativelanguage.googleapis.com'))
_PATH = re.compile(r'/[A-Za-z0-9/._~-]{0,2047}')
_LOCAL_NETS = tuple(map(ipaddress.ip_network, (
    '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1/128', 'fc00::/7',
)))
_METADATA = frozenset(map(ipaddress.ip_address, (
    '169.254.169.254', '100.100.100.200', '168.63.129.16', 'fd00:ec2::254', 'fd20:ce::254',
)))
_IPV6_TUNNELS = tuple(map(ipaddress.ip_network, ('64:ff9b::/96', '64:ff9b:1::/48', '2001::/32', '2002::/16')))
_DNS_SLOTS = threading.BoundedSemaphore(4)
_MESSAGES = {
    'invalid_config': '分析连接配置无效',
    'invalid_key': '密钥格式无效',
    'connection_not_found': '分析连接不存在',
    'run_not_found': '分析任务不存在',
    'connection_disabled': '分析连接未启用',
    'connection_changed': '连接配置已变更，请重新确认',
    'target_blocked': '目标地址或端口不在允许范围',
    'public_host_blocked': '公网分析目标不在域名白名单，请在连接配置中显式批准该域名',
    'invalid_public_hosts': '公网域名白名单只能填写完整域名，不能使用通配符、IP 或 URL',
    'dns_failed': '目标域名无法解析',
    'redirect_blocked': '分析端口不允许重定向',
    'response_too_large': '目标响应超过 1 MiB',
    'invalid_response': '目标响应格式不受支持',
    'remote_error': '目标返回错误，请检查分析端口配置',
    'transport_error': '无法连接分析端口',
    'unknown_delivery': '连接中断，外发结果未知',
    'unknown_timeout': '分析端口响应超时，外发结果未知',
    'confirmation_invalid': '外发确认已失效，请重新确认',
    'idempotency_conflict': '幂等键已用于其他分析任务',
    'run_busy': '分析任务正在处理',
    'no_matches': '没有可外发的帖子',
    'export_unavailable': '导出文件已失效或缺失',
    'cancelled': '分析任务已取消',
}


class AnalysisError(ValueError):
    def __init__(self, code, status_code=400):
        self.code = code
        self.status_code = status_code
        super().__init__(_MESSAGES[code])


@dataclass(frozen=True)
class PinnedTarget:
    scheme: str
    host: str
    port: int
    path: str
    ips: tuple[str, ...] = ()

    @property
    def ip(self):
        return self.ips[0]

    @property
    def origin(self):
        host = f'[{self.host}]' if ':' in self.host else self.host
        suffix = '' if self.port == (443 if self.scheme == 'https' else 80) else f':{self.port}'
        return f'{self.scheme}://{host}{suffix}'

    @property
    def url(self):
        return self.origin + self.path


def _hostname(raw_host):
    host = raw_host.removesuffix('.').encode('idna').decode('ascii').lower()
    if not _HOST.fullmatch(host) or any(not label or label.startswith('-') or label.endswith('-')
                                        for label in host.split('.')):
        raise ValueError
    return host


def _target_parts(url):
    if (not isinstance(url, str) or not 1 <= len(url) <= 2500
            or any(ord(c) <= 32 or ord(c) == 127 or c in '\\?#' for c in url)):
        raise AnalysisError('target_blocked')
    try:
        parsed = urlsplit(url)
        raw_host = parsed.hostname
        if parsed.scheme not in ('http', 'https') or not raw_host or '@' in parsed.netloc or '%' in parsed.netloc:
            raise ValueError
        try:
            host = str(ipaddress.ip_address(raw_host))
        except ValueError:
            host = _hostname(raw_host)
        port = parsed.port if parsed.port is not None else (443 if parsed.scheme == 'https' else 80)
        path = parsed.path or '/'
        if (port < 1 or not _PATH.fullmatch(path) or '//' in path
                or any(segment in ('.', '..') for segment in path.split('/'))):
            raise ValueError
        return PinnedTarget(parsed.scheme, host, port, path)
    except (ValueError, UnicodeError):
        raise AnalysisError('target_blocked') from None


def _local_entry(raw):
    if not isinstance(raw, str):
        raise AnalysisError('invalid_config')
    implicit_scheme = '://' not in raw
    url = 'http://' + raw if implicit_scheme else raw
    target = _target_parts(url)
    # Local policy entries always name an explicit port, even under the default scheme/port.
    parts = urlsplit(url)
    if parts.port is None or not parts.path:
        raise AnalysisError('invalid_config')
    return target, implicit_scheme


def _public_hosts(values):
    if not isinstance(values, (list, tuple)) or len(values) > 32:
        raise AnalysisError('invalid_public_hosts')
    hosts = {}
    for raw in values:
        try:
            if not isinstance(raw, str) or not 1 <= len(raw) <= 254:
                raise ValueError
            host = _hostname(raw)
            if '.' not in host or host.rsplit('.', 1)[-1].isdigit():
                raise ValueError
        except (ValueError, UnicodeError):
            raise AnalysisError('invalid_public_hosts') from None
        hosts[host] = None
    return list(hosts)


def _policy(target, conn_type, local_allowlist, blocked_ports, public_hosts=()):
    if target.port == 8787 or target.port in blocked_ports:
        raise AnalysisError('target_blocked')
    if conn_type == 'openai_compatible':
        if target.scheme != 'https':
            raise AnalysisError('target_blocked')
        if target.host not in _PUBLIC_HOSTS and target.host not in _public_hosts(public_hosts):
            raise AnalysisError('public_host_blocked')
    elif conn_type == 'local_webhook':
        if not isinstance(local_allowlist, (tuple, list)):
            raise AnalysisError('invalid_config')
        for raw in local_allowlist:
            allowed, implicit_scheme = _local_entry(raw)
            prefix = allowed.path.rstrip('/')
            if ((implicit_scheme or target.scheme == allowed.scheme)
                    and (target.host, target.port) == (allowed.host, allowed.port)
                    and (target.path == prefix or target.path.startswith(prefix + '/'))):
                return
        raise AnalysisError('target_blocked')
    else:
        raise AnalysisError('invalid_config')


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    return remaining


def _resolve(host, port, deadline):
    # A blocked OS resolver cannot hold the request thread or spawn unbounded helper threads.
    if not _DNS_SLOTS.acquire(blocking=False):
        raise AnalysisError('dns_failed')
    results = queue.Queue(maxsize=1)

    def work():
        try:
            found = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
            results.put([result[4][0] for result in found])
        except (OSError, ValueError):
            results.put(None)
        finally:
            _DNS_SLOTS.release()

    thread = threading.Thread(target=work, daemon=True, name='analysis-dns')
    try:
        thread.start()
    except RuntimeError:
        _DNS_SLOTS.release()
        raise AnalysisError('dns_failed') from None
    try:
        addresses = results.get(timeout=_remaining(deadline))
    except queue.Empty:
        raise TimeoutError from None
    if not addresses:
        raise AnalysisError('dns_failed')
    return addresses


def _allowed_ip(ip, conn_type):
    if ip in _METADATA or ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return False
    if conn_type == 'local_webhook':
        return any(ip in net for net in _LOCAL_NETS)
    return (ip.is_global and not (ip.is_private or ip.is_loopback or ip.is_reserved)
            and not any(ip in net for net in _IPV6_TUNNELS))


def validate_and_pin_target(url, *, conn_type, local_allowlist=(), public_hosts=(),
                            blocked_ports=(8787,), deadline=None):
    """Validate every DNS answer. The caller must use the returned literal IP for the socket."""
    target = _target_parts(url)
    _policy(target, conn_type, local_allowlist, blocked_ports, public_hosts)
    deadline = time.monotonic() + 60 if deadline is None else deadline
    try:
        literal = ipaddress.ip_address(target.host)
    except ValueError:
        addresses = _resolve(target.host, target.port, deadline)
    else:
        addresses = [str(literal)]
    ips = set()
    for value in addresses:
        try:
            ip = ipaddress.ip_address(value)
        except ValueError:
            raise AnalysisError('target_blocked') from None
        if getattr(ip, 'scope_id', None):
            raise AnalysisError('target_blocked')
        ip = getattr(ip, 'ipv4_mapped', None) or ip
        if not _allowed_ip(ip, conn_type):
            raise AnalysisError('target_blocked')
        ips.add(ip)
    _remaining(deadline)
    pinned = tuple(str(ip) for ip in sorted(ips, key=lambda ip: (ip.version, int(ip))))
    return PinnedTarget(target.scheme, target.host, target.port, target.path, pinned)


class _PinnedConnection(http.client.HTTPConnection):
    def __init__(self, target, deadline):
        self.default_port = 443 if target.scheme == 'https' else 80
        super().__init__(target.host, target.port, timeout=_remaining(deadline))
        self.target, self.deadline = target, deadline
        self.active_socket = None
        self.wrote = False

    def connect(self):
        ip = ipaddress.ip_address(self.target.ip)
        raw = socket.socket(socket.AF_INET6 if ip.version == 6 else socket.AF_INET, socket.SOCK_STREAM)
        self.active_socket = self.sock = raw
        raw.settimeout(_remaining(self.deadline))
        raw.connect((str(ip), self.port))
        if self.target.scheme == 'https':
            raw = ssl.create_default_context().wrap_socket(raw, server_hostname=self.target.host,
                                                            do_handshake_on_connect=False)
            self.active_socket = self.sock = raw
            raw.settimeout(_remaining(self.deadline))
            raw.do_handshake()

    def send(self, data):
        if self.sock is None:
            self.connect()
        self.sock.settimeout(_remaining(self.deadline))
        self.wrote = True
        super().send(data)

    def interrupt(self):
        if self.active_socket is not None:
            try:
                self.active_socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def _response_status(status):
    if 300 <= status < 400:
        raise AnalysisError('redirect_blocked')
    if not 200 <= status < 300:
        raise AnalysisError('remote_error')


def _limited_body(headers, iterable):
    encoding = next((str(v).strip().lower() for k, v in headers.items() if k.lower() == 'content-encoding'), '')
    if encoding not in ('', 'identity', 'gzip'):
        raise AnalysisError('invalid_response')
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == 'gzip' else None
    wire = 0
    body = bytearray()
    try:
        for chunk in iterable:
            if not isinstance(chunk, bytes):
                raise AnalysisError('invalid_response')
            wire += len(chunk)
            if wire > _MAX_WIRE_BYTES:
                raise AnalysisError('response_too_large')
            data = decoder.decompress(chunk, MAX_RESPONSE_BYTES + 1 - len(body)) if decoder else chunk
            if len(body) + len(data) > MAX_RESPONSE_BYTES or (decoder and decoder.unconsumed_tail):
                raise AnalysisError('response_too_large')
            if decoder and decoder.unused_data:
                raise AnalysisError('invalid_response')
            body.extend(data)
        if decoder and not decoder.eof:
            raise AnalysisError('invalid_response')
    except zlib.error:
        raise AnalysisError('invalid_response') from None
    return bytes(body)


def _direct_http(target, payload, headers, timeout_seconds):
    # Raw IP socket. No requests proxy handling, URL re-resolution or redirect machinery.
    deadline = time.monotonic() + timeout_seconds
    client = _PinnedConnection(target, deadline)
    watchdog = threading.Timer(timeout_seconds, client.interrupt)
    watchdog.daemon = True
    watchdog.start()
    try:
        client.request('POST', target.path, body=payload, headers=headers)
        with client.getresponse() as response:
            _remaining(deadline)
            _response_status(response.status)
            response_headers = dict(response.getheaders())

            def chunks():
                while True:
                    _remaining(deadline)
                    chunk = response.read1(65_536)
                    if not chunk:
                        break
                    yield chunk

            body = _limited_body(response_headers, chunks())
            _remaining(deadline)
            return response.status, {}, body
    except TimeoutError:
        raise
    except (OSError, http.client.HTTPException):
        _remaining(deadline)
        raise AnalysisError('unknown_delivery' if client.wrote else 'transport_error') from None
    finally:
        watchdog.cancel()
        client.close()


def _read(db, key):
    row = db.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else None


def _write(db, key, value):
    db.execute('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
               (key, json.dumps(value, ensure_ascii=False, separators=(',', ':'))))


def _records(db, prefix):
    return [json.loads(row[0]) for row in db.execute(
        'SELECT value FROM settings WHERE key>=? AND key<? ORDER BY key', (prefix, prefix + '~'))]


def _identifier(value, error):
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise AnalysisError(error, 404)
    return value


def _public_connection(connection):
    # An explicit allowlist keeps credential-like fields out even as settings evolve.
    fields = ('id', 'name', 'type', 'endpoint', 'model', 'enabled', 'timeout_seconds', 'retention_days',
              'allowed_local_targets', 'config_version')
    public = {field: connection[field] for field in fields}
    return {**public, 'allowed_local_targets': list(public['allowed_local_targets']),
            'allowed_public_hosts': list(connection.get('allowed_public_hosts', [])),
            'key_configured': bool(connection.get('key'))}


def _status(run):
    states = {volume['status'] for volume in run['volumes']}
    if states == {'succeeded'}:
        return 'succeeded'
    if run['cancel_requested'] and not states.intersection(('pending', 'running')):
        return 'cancelled'
    if 'running' in states:
        return 'running'
    if 'pending' in states:
        return 'pending'
    if 'succeeded' in states:
        return 'partial'
    if 'unknown_timeout' in states:
        return 'unknown_timeout'
    return 'failed'


def _public_run(run):
    return {key: run[key] for key in ('id', 'connection_id', 'status', 'export_id', 'volumes',
                                    'created_at', 'expires_at', 'cancel_requested')} | {'run_id': run['id']}


class AnalysisBridge:
    """Use one instance per service worker. Inject a four-argument transport for offline tests."""

    def __init__(self, store, export_manager, *, transport=None, background=True, blocked_ports=(8787,),
                 confirm_ttl=5 * 60):
        self.store, self.exports, self.transport = store, export_manager, transport or _direct_http
        self.blocked_ports = tuple(set(blocked_ports) | {8787})
        self.confirm_ttl = confirm_ttl
        self._lock = threading.RLock()
        self._confirmations = {}
        self._pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix='analysis') if background else None
        self._next_cleanup = 0
        self.cleanup_expired()

    def close(self):
        if self._pool is not None:
            self._pool.shutdown()

    def _connection(self, db, connection_id):
        identifier = _identifier(connection_id, 'connection_not_found')
        connection = _read(db, _CONNECTION + identifier)
        if connection is None:
            raise AnalysisError('connection_not_found', 404)
        return connection

    def _validated(self, values, prior):
        allowed = {'name', 'type', 'endpoint', 'model', 'enabled', 'timeout_seconds', 'retention_days',
                   'allowed_local_targets', 'allowed_public_hosts', 'key', 'api_key', 'clear_key'}
        if not isinstance(values, dict) or set(values) - allowed:
            raise AnalysisError('invalid_config')
        defaults = {'type': 'openai_compatible', 'model': '', 'enabled': False, 'timeout_seconds': 30,
                    'retention_days': 7, 'allowed_local_targets': [], 'allowed_public_hosts': [],
                    'name': '', 'endpoint': ''}
        data = {**defaults, **(prior or {}), **{k: v for k, v in values.items() if k in defaults}}
        name, model = data['name'], data['model']
        if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 100
                or not isinstance(model, str) or len(model) > 200 or data['type'] not in _TYPES
                or type(data['enabled']) is not bool or type(data['timeout_seconds']) is not int
                or not 5 <= data['timeout_seconds'] <= 60 or type(data['retention_days']) is not int
                or not 1 <= data['retention_days'] <= 365):
            raise AnalysisError('invalid_config')
        for value in (name, model):
            if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
                raise AnalysisError('invalid_config')
        data['name'], data['model'] = name.strip(), model.strip()
        allowlist = data['allowed_local_targets']
        if not isinstance(allowlist, (list, tuple)) or len(allowlist) > 32:
            raise AnalysisError('invalid_config')
        if data['type'] == 'openai_compatible':
            if not data['model']:
                raise AnalysisError('invalid_config')
            allowlist = []
        for raw in allowlist:
            allowed_target, _ = _local_entry(raw)
            if allowed_target.port in self.blocked_ports:
                raise AnalysisError('target_blocked')
        data['allowed_local_targets'] = list(dict.fromkeys(allowlist))
        data['allowed_public_hosts'] = _public_hosts(data['allowed_public_hosts'])
        target = _target_parts(data['endpoint'])
        _policy(target, data['type'], data['allowed_local_targets'], self.blocked_ports, data['allowed_public_hosts'])
        try:
            literal = ipaddress.ip_address(target.host)
        except ValueError:
            pass
        else:
            if not _allowed_ip(getattr(literal, 'ipv4_mapped', None) or literal, data['type']):
                raise AnalysisError('target_blocked')
        data['endpoint'] = target.url
        clear = values.get('clear_key', False)
        secret = values.get('key', values.get('api_key', ''))
        if (type(clear) is not bool or not isinstance(secret, str) or len(secret) > 4096
                or ('key' in values and 'api_key' in values)
                or (secret.strip() and any(not 33 <= ord(ch) <= 126 for ch in secret.strip()))
                or (clear and secret.strip())):
            raise AnalysisError('invalid_key')
        old_key = (prior or {}).get('key', '')
        secret = secret.strip()
        data['key'] = '' if clear else secret or old_key
        # Misplaced credentials in otherwise public text must not become readable fields.
        for credential in {old_key, secret, data['key']} - {''}:
            if any(credential in val for val in (data['name'], data['model'], data['endpoint'], *allowlist,
                                                 *data['allowed_public_hosts'])):
                raise AnalysisError('invalid_key')
        data['config_version'] = (prior or {}).get('config_version', 0) + 1
        return data

    def list_connections(self):
        with self.store.connect() as db:
            return [_public_connection(value) for value in _records(db, _CONNECTION)]

    def get_connection(self, connection_id):
        with self.store.connect() as db:
            return _public_connection(self._connection(db, connection_id))

    def create_connection(self, values=None, **fields):
        if values is not None and fields:
            raise AnalysisError('invalid_config')
        connection = self._validated(values if values is not None else fields, None)
        connection['id'] = uuid.uuid4().hex
        with self.store.connect() as db:
            _write(db, _CONNECTION + connection['id'], connection)
        return _public_connection(connection)

    def update_connection(self, connection_id, values=None, **fields):
        if values is not None and fields:
            raise AnalysisError('invalid_config')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            prior = self._connection(db, connection_id)
            connection = self._validated(values if values is not None else fields, prior)
            _write(db, _CONNECTION + connection_id, connection)
        return _public_connection(connection)

    def delete_connection(self, connection_id):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self._connection(db, connection_id)
            db.execute('DELETE FROM settings WHERE key=?', (_CONNECTION + connection_id,))
        return {'ok': True}

    def _enabled(self, db, connection_id, *, version=None):
        connection = self._connection(db, connection_id)
        if not connection['enabled']:
            raise AnalysisError('connection_disabled', 409)
        if version is not None and version != connection['config_version']:
            raise AnalysisError('connection_changed', 409)
        if connection['type'] == 'openai_compatible':
            _policy(_target_parts(connection['endpoint']), connection['type'], (), self.blocked_ports,
                    connection.get('allowed_public_hosts', ()))
        return connection

    def _target(self, connection, deadline):
        endpoint = connection['endpoint']
        if connection['type'] == 'openai_compatible':
            parts = _target_parts(endpoint)
            base = parts.path.rstrip('/')
            if not base.endswith('/chat/completions'):
                endpoint = parts.origin + (base or '/v1') + '/chat/completions'
        return validate_and_pin_target(endpoint, conn_type=connection['type'],
                                       local_allowlist=connection['allowed_local_targets'],
                                       public_hosts=connection.get('allowed_public_hosts', ()),
                                       blocked_ports=self.blocked_ports, deadline=deadline)

    def _request(self, connection, *, data=None, run_id='', index=0, idem='', before_send=None):
        deadline = time.monotonic() + connection['timeout_seconds']
        target = self._target(connection, deadline)
        test = data is None
        headers = {'Content-Type': 'application/json', 'Accept': 'application/json', 'Accept-Encoding': 'identity'}
        key = connection['key']
        if idem:
            headers['Idempotency-Key'] = idem
        if connection['type'] == 'openai_compatible':
            if key:
                headers['Authorization'] = 'Bearer ' + key
            value = {'model': connection['model'], 'stream': False, 'messages': [
                {'role': 'system', 'content': EXPORT_INSTRUCTIONS},
                {'role': 'user', 'content': '这是合成连通性测试。请回复 OK。' if test else data},
            ]}
            if test:
                value['max_tokens'] = 8
        else:
            value = {'version': 1, 'run_id': run_id, 'volume_index': index, 'idempotency_key': idem}
            if test:
                value.update(test=True, content='synthetic-test')
            else:
                value['content'] = data
        payload = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        if connection['type'] == 'local_webhook' and key:
            headers['X-XArchive-Signature'] = 'sha256=' + hmac.digest(key.encode('ascii'), payload, 'sha256').hex()
        try:
            if before_send is not None:
                before_send()
            status, response_headers, body = self.transport(target, payload, headers, _remaining(deadline))
            _remaining(deadline)
            if type(status) is not int or not 100 <= status <= 599:
                raise AnalysisError('invalid_response')
            _response_status(status)
            if not isinstance(response_headers, dict) or not isinstance(body, bytes):
                raise AnalysisError('invalid_response')
            return _limited_body(response_headers, (body,))
        except (AnalysisError, TimeoutError):
            raise
        except Exception:
            raise AnalysisError('unknown_delivery') from None

    def test_connection(self, connection_id):
        try:
            with self.store.connect() as db:
                connection = self._enabled(db, connection_id)
            raw = self._request(connection)
            if connection['type'] == 'openai_compatible':
                _result_text(raw, connection)
            return {'ok': True, 'message': '合成连通性测试通过'}
        except TimeoutError:
            code = 'unknown_timeout'
        except AnalysisError as exc:
            code = exc.code
        return {'ok': False, 'error_code': code, 'message': _MESSAGES[code]}

    def _prune_confirmations(self, now):
        for token, grant in list(self._confirmations.items()):
            if grant['expires'] <= now:
                self._confirmations.pop(token, None)

    def prepare_run(self, snapshot_id, connection_id, *, template_version='v1'):
        if template_version != 'v1':
            raise ExportError('导出模板版本不支持')
        with self.store.connect() as db:
            connection = self._enabled(db, connection_id)
        preview = self.exports.inspect_snapshot(snapshot_id)
        if not preview['matched']:
            raise AnalysisError('no_matches')
        try:
            target = self._target(connection, time.monotonic() + connection['timeout_seconds'])
        except TimeoutError:
            raise AnalysisError('dns_failed') from None
        token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
        now = time.time()
        expires = min(now + self.confirm_ttl, datetime.fromisoformat(preview['expires_at']).timestamp())
        with self._lock:
            self._prune_confirmations(now)
            if len(self._confirmations) >= 256:
                self._confirmations.pop(next(iter(self._confirmations)))
            self._confirmations[token_hash] = {
                'snapshot_id': snapshot_id, 'connection_id': connection_id, 'version': connection['config_version'],
                'format': preview['format'], 'template_version': template_version, 'expires': expires,
            }
        return {'snapshot_id': snapshot_id, 'connection_id': connection_id, 'confirm_token': token,
                'destination': {'name': connection['name'], 'type': connection['type'], 'endpoint': target.origin},
                'fields_included': preview['fields_included'], 'volume_count': len(preview['volume_plan']),
                'matched': preview['matched'], 'expires_at': expires}

    def _grant(self, token_hash, snapshot_id, connection_id):
        grant = self._confirmations.get(token_hash)
        if (grant is None or grant['expires'] <= time.time()
                or (grant['snapshot_id'], grant['connection_id']) != (snapshot_id, connection_id)):
            raise AnalysisError('confirmation_invalid', 409)
        return grant

    def _replay(self, db, key, contract):
        prior = _read(db, key) if key else None
        if prior is None:
            return None
        if prior['contract'] != contract:
            raise AnalysisError('idempotency_conflict', 409)
        return _public_run(self._load_run(db, prior['id']))

    def start_run(self, snapshot_id, connection_id, confirm_token, *, idempotency_key=''):
        if (not isinstance(confirm_token, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', confirm_token)):
            raise AnalysisError('confirmation_invalid', 409)
        if not isinstance(idempotency_key, str) or len(idempotency_key) > 256:
            raise AnalysisError('idempotency_conflict', 409)
        token_hash = hashlib.sha256(confirm_token.encode('ascii')).hexdigest()
        key = _IDEMPOTENCY + hashlib.sha256(idempotency_key.encode('utf-8')).hexdigest() if idempotency_key else ''
        contract = [snapshot_id, connection_id, token_hash]
        with self._lock, self.store.connect() as db:
            if (prior := self._replay(db, key, contract)) is not None:
                return prior
            grant = self._grant(token_hash, snapshot_id, connection_id)
            self._enabled(db, connection_id, version=grant['version'])
        export = self.exports.create_export(snapshot_id, fmt=grant['format'], template_version=grant['template_version'],
                                            idempotency_key='analysis-confirm-' + token_hash, wait=True)
        if export['status'] != 'succeeded':
            raise AnalysisError('run_busy', 409)
        now, identifier = time.time(), uuid.uuid4().hex
        with self._lock, self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if (prior := self._replay(db, key, contract)) is not None:
                return prior
            self._grant(token_hash, snapshot_id, connection_id)
            connection = self._enabled(db, connection_id, version=grant['version'])
            run = {'id': identifier, 'status': 'pending', 'connection_id': connection_id,
                   'version': grant['version'], 'export_id': export['id'], 'owner': _PROCESS,
                   'created_at': now, 'expires_at': now + connection['retention_days'] * 86_400,
                   'cancel_requested': False, 'idem_key': key,
                   'volumes': [{'index': volume['index'], 'bytes': volume['bytes'], 'sha256': volume['sha256'],
                                'status': 'pending', 'attempts': 0}
                               for volume in export['manifest']['volumes']]}
            _write(db, _RUN + identifier, run)
            if key:
                _write(db, key, {'id': identifier, 'contract': contract})
            self._confirmations.pop(token_hash, None)
        self._dispatch(identifier)
        return self.get_run(identifier)

    def _load_run(self, db, run_id):
        identifier = _identifier(run_id, 'run_not_found')
        run = _read(db, _RUN + identifier)
        if run is None or run['expires_at'] <= time.time():
            raise AnalysisError('run_not_found', 404)
        if run['owner'] != _PROCESS and run['status'] in ('pending', 'running'):
            for volume in run['volumes']:
                if volume['status'] == 'running':
                    volume.update(status='unknown_timeout', error_code='unknown_delivery')
                if volume['status'] == 'pending':
                    volume.update(status='failed', error_code='transport_error')
            run['status'] = _status(run)
        return run

    def cleanup_expired(self):
        with self._lock:
            now = time.time()
            self._prune_confirmations(now)
            with self.store.connect() as db:
                db.execute('BEGIN IMMEDIATE')
                for run in _records(db, _RUN):
                    if run['expires_at'] <= now and (run['owner'] != _PROCESS
                                                    or run['status'] not in ('pending', 'running')):
                        db.execute('DELETE FROM settings WHERE key IN (?,?)', (_RUN + run['id'], run['idem_key']))
            self._next_cleanup = now + 3600

    def get_run(self, run_id):
        if time.time() >= self._next_cleanup:
            self.cleanup_expired()
        with self.store.connect() as db:
            return _public_run(self._load_run(db, run_id))

    def cancel_run(self, run_id):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            run = self._load_run(db, run_id)
            run['cancel_requested'] = True
            for volume in run['volumes']:
                if volume['status'] == 'pending':
                    volume['status'] = 'cancelled'
            run['status'] = _status(run)
            _write(db, _RUN + run_id, run)
        return _public_run(run)

    def retry_run(self, run_id):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            run = self._load_run(db, run_id)
            if run['status'] in ('running', 'pending'):
                raise AnalysisError('run_busy', 409)
            if run['cancel_requested'] or not any(v['status'] == 'failed' for v in run['volumes']):
                return _public_run(run)
            self._enabled(db, run['connection_id'], version=run['version'])
            for volume in run['volumes']:
                if volume['status'] == 'failed':
                    volume.update(status='pending')
                    volume.pop('error_code', None)
            run.update(status='pending', owner=_PROCESS)
            _write(db, _RUN + run_id, run)
        self._dispatch(run_id)
        return self.get_run(run_id)

    def _dispatch(self, run_id):
        if self._pool is None:
            self._run(run_id)
        else:
            self._pool.submit(self._run, run_id)

    def _before_send(self, run_id):
        with self.store.connect() as db:
            run = self._load_run(db, run_id)
            if run['cancel_requested']:
                raise AnalysisError('cancelled')
            self._enabled(db, run['connection_id'], version=run['version'])

    def _run(self, run_id):
        # Claim a volume before opening the socket. A crash after claiming is treated as unknown.
        while True:
            with self.store.connect() as db:
                db.execute('BEGIN IMMEDIATE')
                run = self._load_run(db, run_id)
                volume = next((v for v in run['volumes'] if v['status'] == 'pending'), None)
                if volume is None or run['cancel_requested']:
                    return
                try:
                    connection = self._enabled(db, run['connection_id'], version=run['version'])
                except AnalysisError as exc:
                    for item in run['volumes']:
                        if item['status'] == 'pending':
                            item.update(status='failed', error_code=exc.code)
                    run['status'] = _status(run)
                    _write(db, _RUN + run_id, run)
                    return
                index = volume['index']
                volume.update(status='running', attempts=volume['attempts'] + 1)
                run['status'] = 'running'
                _write(db, _RUN + run_id, run)
            status, error, result = 'succeeded', None, None
            try:
                with self.exports.open_download(run['export_id'], index) as path:
                    with path.open('rb') as source:
                        raw = source.read(volume['bytes'] + 1)
                    if len(raw) != volume['bytes'] or hashlib.sha256(raw).hexdigest() != volume['sha256']:
                        raise AnalysisError('export_unavailable')
                    data = raw.decode('utf-8')
                    idem = f'{run_id}:{index}'
                    response = self._request(connection, data=data, run_id=run_id, index=index, idem=idem,
                                             before_send=lambda: self._before_send(run_id))
                result = _result_text(response, connection)
            except TimeoutError:
                status, error = 'unknown_timeout', 'unknown_timeout'
            except AnalysisError as exc:
                status = {'unknown_delivery': 'unknown_timeout', 'cancelled': 'cancelled'}.get(exc.code, 'failed')
                error = exc.code
            except (ExportError, OSError, UnicodeError):
                status, error = 'failed', 'export_unavailable'
            with self.store.connect() as db:
                db.execute('BEGIN IMMEDIATE')
                run = self._load_run(db, run_id)
                volume = run['volumes'][index - 1]
                volume['status'] = status
                if error:
                    volume['error_code'] = error
                if result is not None:
                    volume['result'] = result
                run['status'] = _status(run)
                _write(db, _RUN + run_id, run)


def _result_text(raw, connection):
    chat = connection['type'] == 'openai_compatible'
    try:
        data = json.loads(raw)
        if chat:
            value = data['choices'][0]['message']['content']
        else:
            value = data.get('result')
        if not isinstance(value, str):
            raise ValueError
    except (ValueError, AttributeError, KeyError, TypeError, IndexError, RecursionError):
        if chat:
            raise AnalysisError('invalid_response') from None
        return None
    if connection['key']:
        value = value.replace(connection['key'], '[已隐藏]')
    return value[:16_384].encode('utf-8', 'replace').decode('utf-8')
