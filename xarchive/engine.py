import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from pathlib import Path

from .library import index_folder
from .worker import BatchComplete, DownloadError, HistoryConfirmation, Interrupted

log = logging.getLogger(__name__)

# Public X web-client identifier; neither an account token nor a stored credential.
X_WEB_AUTH = ('Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejR'
              'COuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA')
PROBE_TIMEOUT = 10
WRITE_PATH_ERROR = '下载写入已拒绝：目标与只读旧库重叠、超出允许目录或无法安全解析'


class UnsafeWritePath(DownloadError):
    def __init__(self):
        super().__init__(WRITE_PATH_ERROR)


def _absolute_path(value):
    path = Path(value)
    if os.name == 'nt':
        # gallery-dl uses extended drive and UNC paths; compare them in the same namespace as Store.
        name = str(path)
        if name[:8].upper() == '\\\\?\\UNC\\':
            path = Path('\\\\' + name[8:])
        elif name.startswith('\\\\?\\') and name[5:7] == ':\\':
            path = Path(name[4:])
        elif name.startswith(('\\\\?\\', '\\\\.\\')):
            raise UnsafeWritePath()
    if '..' in path.parts:
        raise UnsafeWritePath()
    path = path.absolute()
    if not path.is_absolute() or (os.name == 'nt' and any(':' in part or Path(part).is_reserved()
                                                          for part in path.parts[1:])):
        raise UnsafeWritePath()
    return path


def _filesystem_path(path):
    if os.name != 'nt':
        return path
    name = str(path)
    # Resolve the same names as gallery-dl's Windows file operations, without Win32 trimming.
    return Path('\\\\?\\UNC\\' + name[2:] if name.startswith('\\\\') else '\\\\?\\' + name)


def _real_path(path):
    # Resolve every existing ancestor, but permit new files and directories. A dangling link is not missing.
    missing = []
    while True:
        try:
            return _absolute_path(os.path.realpath(_filesystem_path(path), strict=True)).joinpath(*reversed(missing))
        except FileNotFoundError:
            if path == path.parent:
                raise UnsafeWritePath() from None
            try:
                _filesystem_path(path).lstat()
            except FileNotFoundError:
                missing.append(path.name)
                path = path.parent
            else:
                raise UnsafeWritePath() from None


class WritePathGuard:
    def __init__(self, root, legacy):
        try:
            self.root = _absolute_path(root)
            resolved = _real_path(self.root)
            self.legacy = _real_path(_absolute_path(legacy)) if legacy else None
            if self.legacy and (resolved.is_relative_to(self.legacy) or self.legacy.is_relative_to(resolved)):
                raise UnsafeWritePath()
            if resolved != self.root:
                raise UnsafeWritePath()
        except (OSError, RuntimeError, ValueError):
            raise UnsafeWritePath() from None

    def check(self, value, *, write_file=False):
        try:
            path = _absolute_path(value)
            if not path.is_relative_to(self.root):
                raise UnsafeWritePath()
            # Check the entry's parent too: replace/unlink changes that directory, not the link's referent.
            for resolved in (_real_path(path), _real_path(path.parent) if path != self.root else self.root):
                if not resolved.is_relative_to(self.root) or self.legacy and resolved.is_relative_to(self.legacy):
                    raise UnsafeWritePath()
            if write_file:
                try:
                    if _filesystem_path(path).stat().st_nlink > 1:
                        raise UnsafeWritePath()
                except FileNotFoundError:
                    pass
            return path
        except (OSError, RuntimeError, ValueError):
            raise UnsafeWritePath() from None

    def check_sqlite(self, path):
        for suffix in ('', '-journal', '-wal', '-shm'):
            self.check(str(path) + suffix, write_file=True)


def probe_x_connection(cookies, proxy):
    # Socket read timeouts don't bound DNS or a slow-drip response. Killing the probe closes its sockets.
    try:
        result = subprocess.run([sys.executable, '-m', 'xarchive.engine'],
                                input=json.dumps([cookies, proxy]).encode(), stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=PROBE_TIMEOUT, check=True)
    except subprocess.TimeoutExpired:
        raise TimeoutError('连接测试超时') from None
    status, name = json.loads(result.stdout)
    return status, name


def _request_x_connection(cookies, proxy):
    import requests  # Also used by the bundled gallery-dl.

    headers = {'Accept': 'application/json', 'Authorization': X_WEB_AUTH,
               'Referer': 'https://x.com/', 'User-Agent': 'Mozilla/5.0'}
    cookies = dict(cookies)
    if cookies:
        cookies.setdefault('ct0', os.urandom(16).hex())
        headers.update({'x-csrf-token': cookies['ct0'], 'x-twitter-auth-type': 'OAuth2Session',
                        'x-twitter-active-user': 'yes', 'x-twitter-client-language': 'en'})
    proxies = {'https': proxy} if proxy else {}
    with requests.Session() as session:
        session.trust_env = False
        with session.get('https://x.com/i/api/1.1/account/settings.json', headers=headers,
                         cookies=cookies, proxies=proxies, timeout=(4, 6),
                         allow_redirects=False, stream=True) as reply:
            if reply.status_code != 200 or not cookies:
                return reply.status_code, None
            data = bytearray()
            for chunk in reply.iter_content(chunk_size=1024):
                if len(data) + len(chunk) > 65536:
                    return reply.status_code, None
                data.extend(chunk)
            result = json.loads(data)
            return reply.status_code, result.get('screen_name') if isinstance(result, dict) else None


def parse_cookies(value):
    if not value.strip():
        return {}
    result = {}
    if '\t' in value:
        for line in value.splitlines():
            if line.startswith('#HttpOnly_'):
                line = line[10:]
            if not line or line.startswith('#'):
                continue
            fields = line.split('\t')
            if len(fields) == 7 and fields[0].lstrip('.').lower() in ('x.com', 'twitter.com'):
                if fields[5] in ('auth_token', 'ct0'):
                    result[fields[5]] = fields[6].strip()
    else:
        value = value.removeprefix('Cookie:').removeprefix('cookie:').strip()
        for item in value.split(';'):
            name, sep, content = item.strip().partition('=')
            if sep and name in ('auth_token', 'ct0'):
                result[name] = content.strip()
    if not result.get('auth_token') or any('\n' in v or '\r' in v for v in result.values()):
        raise ValueError('Cookie 中需要 auth_token；支持 Cookie 请求头或 Netscape 文件内容')
    return result


def rate_limited(text):
    return bool(re.search(r'^\[twitter\]\[error\]\s+Rate limit exceeded(?:\s|$)', text, re.IGNORECASE | re.MULTILINE))


def classify_error(text, code):
    text = text.lower()
    if rate_limited(text):
        return 'X 请求限流，稍后自动重试'
    if any(x in text for x in ('401', '403', 'authentication', 'login', 'cookies', 'unauthorized', 'locked')):
        return 'X 登录失效或访问受限，请在设置中更新 Cookie'
    if any(x in text for x in ('404', 'not found', 'not exist', 'unavailable', 'deleted', 'suspended')):
        return '帖子或博主不可用，可能已删除或无访问权限'
    if any(x in text for x in ('timeout', 'connection', 'proxy', 'network', 'resolve', 'ssl')):
        return '网络连接失败，请检查网络或代理后重试'
    if any(x in text for x in ('permission', 'space', 'disk', 'read-only')):
        return '存储不可写或空间不足，请检查 Volume'
    return f'gallery-dl 下载失败（退出码 {code}），可更新 Cookie 或引擎后重试'


class Engine:
    def __init__(self, store):
        self.store = store
        # Remove only our own interrupted per-job snapshots, never user configuration.
        try:
            guard = WritePathGuard(store.config, store.legacy)
            guard.check(store.config)
            for path in store.config.glob('.run-*.json'):
                guard.check(path).unlink(missing_ok=True)
        except UnsafeWritePath:
            pass  # Report an unsafe configuration on task start, without modifying it here.

    def config(self, task):
        credential = task.get('_credentials')
        if credential:
            cookies = credential['cookies']
        else:
            account = {row['key']: json.loads(row['value']) for row in self.store.query(
                "SELECT key,value FROM settings WHERE key IN ('x_cookies','x_cookie_revision')")}
            task['cookie_revision'] = account.get('x_cookie_revision', 0)
            cookies = account.get('x_cookies', {})
        return {
            'cache': {'file': str(self.store.config / 'gallery-cache.sqlite3')},
            'downloader': {'http': {'part': True}},
            'extractor': {
                'base-directory': str(self.store.downloads), 'directory': [task['user']],
                'filename': '{tweet_id}_{num}.{extension}',
                'archive': str(self.store.config / 'gallery-history.sqlite3'),
                'proxy': self.store.setting('x_proxy'),
                'retries': 2, 'timeout': 30,
                'postprocessors': [{'name': 'metadata', 'event': 'post', 'filename': '{tweet_id}.json'}],
                'xarchive-repair': task.get('source') == 'maintenance_repair' and bool(task.get('post_id')),
                'xarchive-storage': {'root': str(self.store.root), 'downloads': str(self.store.downloads),
                                     'legacy': str(self.store.legacy) if self.store.legacy else None},
                'twitter': {'cookies': cookies, 'text-tweets': True,
                            'retweets': False, 'quoted': False, 'ratelimit': 'abort', 'retries-api': 2,
                            'videos': True, 'articles': False,
                            **({'replies': 'self'} if task.get('post_id') else {})}},
            'output': {'mode': 'null', 'progress': False},
        }

    def __call__(self, task, interrupted, progress):
        folder = self.store.downloads / task['user']
        WritePathGuard(self.store.downloads, self.store.legacy).check(folder)
        config_guard = WritePathGuard(self.store.config, self.store.legacy)
        config_guard.check_sqlite(self.store.path)
        settings = self.config(task)
        smart = task.get('task_kind') in ('history', 'incremental', 'profile_backfill')
        if smart:
            settings['_xarchive'] = {'root': str(self.store.root), 'task_id': task['id'], 'generation': task['generation']}
        if not settings['extractor']['twitter']['cookies']:
            raise DownloadError('尚未填写 X Cookie，请打开网站设置')
        config_guard.check_sqlite(settings['extractor']['archive'])
        config_guard.check_sqlite(settings['cache']['file'])
        config_guard.check(self.store.config)
        fd, filename = tempfile.mkstemp(prefix='.run-', suffix='.json', dir=self.store.config)
        process = reader = None
        lines = deque(maxlen=40)
        count, scanned = [task.get('progress', 0) if smart else 0], [task.get('scanned_posts', 0) if smart else 0]
        outcome, saved_ids, scanned_ids = {}, set(), set()
        timed_out = False
        index_snapshot = {}

        def index_saved(*, reconcile=False):
            nonlocal index_snapshot
            candidate = None if reconcile else index_snapshot.copy()

            def live(db):
                return db.execute('SELECT 1 FROM tasks WHERE id=? AND generation=?',
                                  (task['id'], task['generation'])).fetchone() is not None

            def count_batch(db, posts, media):
                if smart:
                    db.execute('''UPDATE tasks SET new_posts=new_posts+?,new_media=new_media+?
                                  WHERE id=? AND generation=? AND status='running' ''',
                               (posts, media, task['id'], task['generation']))
                else:
                    db.execute('''UPDATE tasks SET new_posts=new_posts+?,new_media=new_media+?,scanned_posts=?
                                  WHERE id=? AND generation=?''',
                               (posts, media, scanned[0], task['id'], task['generation']))
            index_folder(self.store, task['user'], snapshot=candidate, guard=live, on_batch=count_batch)
            if candidate is not None:
                index_snapshot = candidate

        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                os.chmod(filename, 0o600)
                json.dump(settings, stream)
            # Flush progress markers through the pipe while downloads are still running.
            command = [sys.executable, '-u', '-m', 'xarchive.gallery_runner']
            if smart:
                command += ['--smart', filename]
            else:
                command += ['--config-ignore', '-c', filename, '--no-input', '--no-colors', '--windows-filenames',
                            '--Print', 'post-after:XARCHIVE_SAVED {tweet_id}', '--Print', 'post:XARCHIVE_POST {tweet_id}']
                if task['limit_count']:
                    command += ['--post-range', '1-' + str(task['limit_count'])]
                command.append(task['url'])
            if interrupted():
                raise Interrupted()
            process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')

            def read_output():
                for line in iter(lambda: process.stdout.readline(8192), ''):
                    value = line.strip()
                    if value.startswith('XARCHIVE_EVENT '):
                        try:
                            event = json.loads(value[15:])
                        except (ValueError, TypeError):
                            continue
                        if not isinstance(event, dict):
                            continue
                        if event.get('type') == 'progress':
                            if type(event.get('completed')) is int and type(event.get('scanned')) is int:
                                count[0], scanned[0] = max(0, event['completed']), max(0, event['scanned'])
                        else:
                            outcome.clear()
                            outcome.update(event)
                    elif value == 'XARCHIVE_SAVED':
                        count[0] += 1
                    elif value.startswith('XARCHIVE_SAVED ') and value[15:].isdigit():
                        saved_ids.add(value[15:])
                        count[0] = len(saved_ids)
                    elif value == 'XARCHIVE_POST':
                        scanned[0] += 1
                    elif value.startswith('XARCHIVE_POST ') and value[14:].isdigit():
                        scanned_ids.add(value[14:])
                        scanned[0] = len(scanned_ids)
                    else:
                        lines.append(line)

            reader = threading.Thread(target=read_output, daemon=True)
            reader.start()
            minutes = self.store.setting('timeout_minutes', 0)
            deadline = time.monotonic() + minutes * 60 if minutes else None
            last_index_check = time.monotonic()
            indexed_state = None
            reported = -1
            while process.poll() is None:
                if interrupted():
                    raise Interrupted()
                if deadline and time.monotonic() >= deadline:
                    timed_out = True
                    break
                if (count[0], scanned[0]) != reported:
                    progress(count[0])
                    if not smart:
                        self.store.execute('UPDATE tasks SET scanned_posts=? WHERE id=? AND generation=?',
                                           (scanned[0], task['id'], task['generation']))
                    reported = (count[0], scanned[0])
                if time.monotonic() - last_index_check >= 5:
                    try:
                        info = folder.stat()
                        folder_state = (info.st_dev, info.st_ino, info.st_mtime_ns)
                    except (FileNotFoundError, NotADirectoryError):
                        folder_state = None
                    state = (folder_state, count[0])
                    if state != indexed_state:
                        # Keep the pre-scan state so writes during indexing are seen on the next check.
                        index_saved()
                        indexed_state = state
                    last_index_check = time.monotonic()
                time.sleep(0.25)
            if timed_out:
                raise DownloadError('任务超过设置的运行时限，稍后重试；已保存内容会保留')
            reader.join(timeout=5)
            progress(count[0])
            if interrupted():
                raise Interrupted()
            if outcome.get('type') == 'unsafe_path':
                raise UnsafeWritePath()
            if outcome.get('type') == 'account_suspended':
                raise DownloadError('该博主账号已被 X 封禁，已暂停常规下载，15 天后自动复查',
                                    account_suspended=True)
            if smart:
                kind = outcome.get('type')
                if kind == 'confirmation':
                    raise HistoryConfirmation()
                if kind == 'batch':
                    raise BatchComplete()
                if kind == 'interrupted':
                    raise Interrupted()
                if kind != 'completed' or process.returncode:
                    raise DownloadError('读取或保存未完成，稍后从已确认进度重试')
            output = ''.join(lines)
            from .gallery_runner import is_account_suspended
            if is_account_suspended(output):
                raise DownloadError('该博主账号已被 X 封禁，已暂停常规下载，15 天后自动复查',
                                    account_suspended=True)
            if rate_limited(output):
                raise DownloadError('X 请求限流，15 分钟后自动重试', retry_after=900)
            if process.returncode:
                raise DownloadError(classify_error(output, process.returncode))
            if not smart and not scanned[0]:
                raise DownloadError('没有读取到帖子。博主可能没有内容、访问受限，或 Cookie 已失效')
            if not smart:
                self.store.execute('UPDATE tasks SET scanned_posts=? WHERE id=? AND generation=?',
                                   (scanned[0], task['id'], task['generation']))
        finally:
            if process and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            if reader:
                reader.join(timeout=5)
            if process and process.stdout:
                process.stdout.close()
            config_guard.check(filename).unlink(missing_ok=True)
            index_failed = False
            try:
                # Also reconcile partial saves and in-place changes that do not touch the directory.
                if outcome.get('type') != 'unsafe_path':
                    index_saved(reconcile=True)
            except Exception:
                if outcome.get('type') not in ('rate_limit', 'auth_failure'):
                    raise
                index_failed = True
                log.error('Task media indexing failed after an upstream rejection; task=%s', task['id'])
            if outcome.get('type') == 'auth_failure':
                reason = 'unauthorized' if outcome.get('status') == 401 else 'forbidden'
                raise DownloadError('X 登录失效或访问受限，请在设置中更新 Cookie', auth_reason=reason)
            if outcome.get('type') == 'rate_limit':
                delay = outcome.get('retry_after')
                scope = outcome.get('scope')
                message = ('X 请求限流，且内容索引失败；请检查存储目录权限和可用空间' if index_failed
                           else 'X 请求限流，冷却后自动继续；已保存进度保留')
                raise DownloadError(message,
                                    retry_after=delay if type(delay) is int and delay > 0 else 900,
                                    cooldown_scope=scope if scope in ('task', 'account') else 'shared')
        return 0, 0


if __name__ == '__main__':
    try:
        print(json.dumps(_request_x_connection(*json.load(sys.stdin))))
    except Exception:
        raise SystemExit(1) from None
