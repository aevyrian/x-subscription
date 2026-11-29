"""HTTP validators and opt-in compression for archive reads."""

import gzip
import hashlib
import os
import re
import stat
import zlib
from pathlib import Path

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import FileResponse, Response

_ETAG = r'(?:W/)?"[\x21\x23-\x7e\x80-\xff]*"'
_ETAG_ITEM = re.compile(rf'(?:[ \t]*,)*[ \t]*({_ETAG})[ \t]*(?=,|$)')
_JSON_PATHS = frozenset('/api/v1/' + name for name in (
    'posts', 'bloggers', 'subscriptions', 'tasks', 'tasks/overview', 'tags', 'storage/summary',
    'media/videos', 'media/feed', 'collections',
))
_JS_TYPES = ('application/javascript', 'application/x-javascript', 'text/javascript')
_MINIMUM_SIZE = 1024
_FILE_DIGEST_LIMIT = 256 * 1024
_GZIP_LEVEL = 3
_QVALUE = re.compile(r'(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)', re.ASCII)


if os.name == 'nt':
    import ctypes
    import msvcrt
    from ctypes import wintypes

    class _FileBasicInfo(ctypes.Structure):
        _fields_ = [(name, ctypes.c_longlong) for name in ('created', 'accessed', 'written', 'changed')]
        _fields_ += [('attributes', wintypes.DWORD)]

    _file_info = ctypes.WinDLL('kernel32', use_last_error=True).GetFileInformationByHandleEx
    _file_info.argtypes = (wintypes.HANDLE, wintypes.INT, ctypes.POINTER(_FileBasicInfo), wintypes.DWORD)
    _file_info.restype = wintypes.BOOL

    def _windows_change_time(path):
        # Windows still exposes creation time as st_ctime, not NTFS ChangeTime.
        info = _FileBasicInfo()
        with path.open('rb') as stream:
            if _file_info(msvcrt.get_osfhandle(stream.fileno()), 0, ctypes.byref(info), ctypes.sizeof(info)):
                return info.changed or None
        return None


def weak_etag(mtime_ns, size, extra=''):
    suffix = '-' + hashlib.sha256(extra.encode()).hexdigest() if extra else ''
    return f'W/"{mtime_ns:x}-{size:x}{suffix}"'


def strong_etag(digest):
    tag = f'"{digest.hex() if isinstance(digest, bytes) else digest}"'
    if not re.fullmatch(_ETAG, tag):
        raise ValueError('无效的 ETag 摘要')
    return tag


def etag_matches(header_value, etag):
    if not header_value or not etag or not re.fullmatch(_ETAG, etag):
        return False
    if header_value.strip(' \t') == '*':
        return True
    expected = etag.removeprefix('W/')
    pos, matched = 0, False
    while item := _ETAG_ITEM.match(header_value, pos):
        matched |= item[1].removeprefix('W/') == expected
        pos = item.end()
    return matched and not header_value[pos:].strip(' \t,')


def _cache_headers(etag, cache_control, vary):
    headers = {'ETag': etag, 'Cache-Control': cache_control}
    if vary:
        headers['Vary'] = vary
    return headers


def _not_modified(request, etag):
    headers = request.headers
    return (request.method in ('GET', 'HEAD') and 'if-match' not in headers
            and 'if-unmodified-since' not in headers
            and not ('range' in headers and 'if-range' in headers)
            and etag_matches(','.join(headers.getlist('if-none-match')), etag))


def _file_digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _file_etag(path, info):
    fingerprint = ''
    if info.st_size <= _FILE_DIGEST_LIMIT:
        fingerprint = _file_digest(path)
    elif os.name == 'nt':
        fingerprint = _windows_change_time(path)
    identity = (info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mode,
                getattr(info, 'st_file_attributes', 0), fingerprint)
    return weak_etag(info.st_mtime_ns, info.st_size, repr(identity)), fingerprint is not None


class _CachedFileResponse(FileResponse):
    async def __call__(self, scope, receive, send):
        async def send_with_cache_headers(message):
            if message['type'] == 'http.response.start' and message['status'] == 416:
                # Starlette builds a fresh 416 response and drops the file headers.
                headers = MutableHeaders(scope=message)
                for name in ('etag', 'cache-control', 'vary', 'accept-ranges'):
                    if name in self.headers:
                        headers[name] = self.headers[name]
            await send(message)

        await super().__call__(scope, receive, send_with_cache_headers)


def cached_file_response(request, path, *, media_type=None, filename=None,
                         cache_control='private, no-cache', etag=None, vary=None, content_etag=False):
    path = Path(path)
    result = path.stat()
    if not stat.S_ISREG(result.st_mode):
        raise FileNotFoundError('缓存资源不是常规文件')
    can_revalidate = True
    if not etag:
        if content_etag:
            etag = strong_etag(_file_digest(path))
        else:
            etag, can_revalidate = _file_etag(path, result)
    headers = _cache_headers(etag, cache_control, vary)
    # A Windows volume without ChangeTime cannot validate a large file from stat alone.
    if _not_modified(request, etag) and (can_revalidate or request.headers.get('if-none-match', '').strip() == '*'):
        return Response(status_code=304, headers=headers)
    return _CachedFileResponse(path, media_type=media_type, filename=filename, stat_result=result, headers=headers)


def cached_bytes_response(request, content, *, media_type, cache_control='private, no-cache', vary=None):
    etag = strong_etag(hashlib.sha256(content).hexdigest())
    headers = _cache_headers(etag, cache_control, vary)
    if _not_modified(request, etag):
        return Response(status_code=304, headers=headers)
    if request.method == 'HEAD':
        headers['Content-Length'] = str(len(content))
        content = b''
    return Response(content, media_type=media_type, headers=headers)


def _media_types(path):
    if path in _JSON_PATHS:
        return ('application/json',)
    if path == '/':
        return ('text/html',)
    if re.fullmatch(r'/static/[^/]+\.js', path):
        return _JS_TYPES
    if re.fullmatch(r'/static/[^/]+\.css', path):
        return ('text/css',)
    return ()


def _accepts_gzip(headers):
    accepted = False
    for value in headers.getlist('accept-encoding'):
        for coding in value.split(','):
            name, *parameters = coding.split(';')
            if name.strip().lower() != 'gzip':
                continue
            if parameters:
                key, _, q = parameters[0].lower().partition('=')
                q = q.strip()
                if len(parameters) != 1 or key.strip() != 'q' or not _QVALUE.fullmatch(q) or float(q) == 0:
                    return False
            accepted = True
    return accepted


def _vary_accept_encoding(headers):
    vary = ', '.join(headers.getlist('vary'))
    tokens = {part.strip().lower() for part in vary.split(',')}
    if not tokens.intersection({'*', 'accept-encoding'}):
        headers['Vary'] = f'{vary}, Accept-Encoding' if vary else 'Accept-Encoding'


def _weaken_etag(headers):
    if (tag := headers.get('etag', '')).startswith('"'):
        headers['ETag'] = 'W/' + tag


class SelectiveGZipMiddleware:
    def __init__(self, app, *, compress_index=True):
        self.app = app
        self.compress_index = compress_index

    async def __call__(self, scope, receive, send):
        media_types = _media_types(scope['path']) if scope['type'] == 'http' else ()
        if not media_types or scope['method'] not in ('GET', 'HEAD') or scope['path'] == '/' and not self.compress_index:
            await self.app(scope, receive, send)
            return

        request_headers = Headers(scope=scope)
        use_gzip = 'range' not in request_headers and _accepts_gzip(request_headers)
        head = scope['method'] == 'HEAD'
        if use_gzip and not head and 'http.response.pathsend' in scope.get('extensions', {}):
            # Force FileResponse to send chunks rather than a server-side path.
            scope = {**scope, 'extensions': {k: v for k, v in scope['extensions'].items()
                                            if k != 'http.response.pathsend'}}

        start = None
        pending = bytearray()
        compressor = None

        async def send_compressed(message):
            nonlocal start, compressor
            kind = message['type']
            if kind == 'http.response.start':
                headers = MutableHeaders(scope=message)
                status = message['status']
                content_type = headers.get('content-type', '').split(';', 1)[0].strip().lower()
                if status == 304:
                    _vary_accept_encoding(headers)
                    if use_gzip and 'content-encoding' not in headers:
                        _weaken_etag(headers)
                elif status in (200, 206) and content_type in media_types:
                    _vary_accept_encoding(headers)
                    if status == 200 and use_gzip and 'content-encoding' not in headers and 'content-range' not in headers:
                        if not head:
                            start = message
                            return
                        length = headers.get('content-length', '')
                        if length.isascii() and length.isdecimal() and int(length) >= _MINIMUM_SIZE:
                            headers['Content-Encoding'] = 'gzip'
                            del headers['Content-Length']
                            _weaken_etag(headers)
                await send(message)
                return

            if start is None and compressor is None:
                await send(message)
                return
            if kind != 'http.response.body':
                if start is not None:
                    await send(start)
                    start = None
                await send(message)
                return

            body = message.get('body', b'')
            more = message.get('more_body', False)
            if start is not None:
                if more and len(pending) + len(body) < _MINIMUM_SIZE:
                    pending.extend(body)
                    return
                if pending:
                    body = bytes(pending) + body
                    pending.clear()
                if len(body) >= _MINIMUM_SIZE:
                    headers = MutableHeaders(scope=start)
                    headers['Content-Encoding'] = 'gzip'
                    _weaken_etag(headers)
                    if more:
                        del headers['Content-Length']
                        compressor = zlib.compressobj(level=_GZIP_LEVEL, wbits=31)
                    else:
                        body = gzip.compress(body, compresslevel=_GZIP_LEVEL, mtime=0)
                        headers['Content-Length'] = str(len(body))
                await send(start)
                start = None
            if compressor is not None:
                body = compressor.compress(body)
                if not more:
                    body += compressor.flush()
                    compressor = None
            await send({**message, 'body': body})

        await self.app(scope, receive, send_compressed)
