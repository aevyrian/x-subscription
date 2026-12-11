import os
import json
import logging
import math
import sys
import tempfile
import time
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit

from gallery_dl import main, postprocessor, config, extractor, job, path as gallery_path
from gallery_dl.extractor.twitter import TwitterExtractor
from gallery_dl.postprocessor.metadata import MetadataPP

from .engine import UnsafeWritePath, WritePathGuard
from .library import file_has_data, has_body_continuation, safe_file
from .profile_ledger import classify_post_metadata


class AtomicMetadataPP(MetadataPP):
    def __init__(self, job, options):
        self.check_write_path = job.check_write_path
        super().__init__(job, options)

    @contextmanager
    def open(self, path):
        pending = path + '.part'
        self.check_write_path(path)
        self.check_write_path(pending, write_file=True)
        parent = Path(path).parent
        self.check_write_path(parent)
        opened = False
        try:
            parent.mkdir(parents=True, exist_ok=True)
            self.check_write_path(path)
            self.check_write_path(pending, write_file=True)
            with super().open(pending) as stream:
                opened = True
                yield stream
                stream.flush()
                os.fsync(stream.fileno())
            self.check_write_path(pending, write_file=True)
            self.check_write_path(path)
            os.replace(pending, path)
            opened = False
        except FileNotFoundError:
            # Do not let MetadataPP fall back to its own unguarded mkdir.
            raise SmartStop('unsafe_path') from None
        finally:
            if opened:
                self.check_write_path(pending)
                Path(pending).unlink(missing_ok=True)


def retry_delay(headers, now=None):
    now = time.time() if now is None else now
    values = []
    value = headers.get('Retry-After') or headers.get('retry-after')
    if value:
        try:
            values.append(float(value))
        except (TypeError, ValueError):
            try:
                values.append(parsedate_to_datetime(value).timestamp() - now)
            except (TypeError, ValueError, OverflowError):
                pass
    try:
        values.append(float(headers['x-rate-limit-reset']) - now)
    except (KeyError, TypeError, ValueError, OverflowError):
        pass
    values = [value for value in values if math.isfinite(value) and value > 0]
    return max(1, math.ceil(max(values))) if values else 900


def limit_scope(response, url=''):
    host = urlsplit(url).hostname
    if host in ('pbs.twimg.com', 'video.twimg.com'):
        return 'task'
    # Without an explicit account scope, pause the pool rather than assume another account is unaffected.
    scope = response.headers.get('x-rate-limit-scope') or response.headers.get('X-Rate-Limit-Scope', '')
    return 'account' if scope.lower() in ('account', 'user') else 'shared'


SUSPENDED_TEXT_MARKERS = ('account suspended', 'user has been suspended', 'has been suspended', '账户已被冻结')
SUSPENDED_LOOKUP_PATHS = ('userbyscreenname', 'userbyrestid', 'aboutaccountquery', 'users/show')


def _payload_suspended(payload):
    if isinstance(payload, dict):
        if str(payload.get('__typename') or '') == 'UserUnavailable':
            reason = str(payload.get('reason') or '')
            if reason.lower() == 'suspended' or is_account_suspended(payload.get('message') or ''):
                return True
        return any(_payload_suspended(value) for value in payload.values())
    if isinstance(payload, (list, tuple)):
        return any(_payload_suspended(value) for value in payload)
    return False


def is_account_suspended(text_or_payload):
    """Recognize a suspended account without confusing it with rate limits or expired cookies."""
    if text_or_payload is None:
        return False
    if isinstance(text_or_payload, (dict, list, tuple)):
        if _payload_suspended(text_or_payload):
            return True
        try:
            text = json.dumps(text_or_payload, ensure_ascii=False)
        except (TypeError, ValueError):
            text = str(text_or_payload)
    else:
        args = getattr(text_or_payload, 'args', None)
        text = ' '.join(str(value) for value in args) if isinstance(args, tuple) else str(text_or_payload)
    lowered = text.lower()
    return (any(marker in lowered for marker in SUSPENDED_TEXT_MARKERS)
            or 'userunavailable' in lowered and 'suspended' in lowered)


def checked_response(response, url, limited, emit):
    if response.status_code == 429:
        limited(response, limit_scope(response, url))
    if response.status_code in (401, 403):
        parsed = urlsplit(url)
        api = (parsed.hostname in ('api.x.com', 'api.twitter.com') or
               parsed.hostname in ('x.com', 'twitter.com', 'www.x.com', 'www.twitter.com') and
               parsed.path.startswith('/i/api/'))
        if api:
            emit({'type': 'auth_failure', 'status': response.status_code})
            raise SmartStop('auth_failure')
    if response.status_code == 200 and any(key in urlsplit(url).path.lower() for key in SUSPENDED_LOOKUP_PATHS):
        try:
            payload = response.json()
        except (ValueError, AttributeError):
            payload = None
        if payload is not None:
            suspended = is_account_suspended(payload)
        else:
            suspended = is_account_suspended(getattr(response, 'text', ''))
        if suspended:
            emit({'type': 'account_suspended'})
            raise SmartStop('account_suspended')
    return response


def tweet_media(tweet):
    data = tweet.get('legacy', tweet)
    if data.get('retweeted_status_id_str') or data.get('quoted_by_id_str'):
        return False
    found = False
    for media in data.get('extended_entities', {}).get('media', ()):
        if media.get('ext_media_availability', {}).get('status') == 'Unavailable':
            continue
        kind = media.get('type')
        if kind == 'photo':
            available = media.get('media_url_https') or media.get('media_url')
        elif kind in ('video', 'animated_gif'):
            available = any(variant.get('url') for variant in media.get('video_info', {}).get('variants', ()))
        else:
            continue
        if not available:
            raise SmartStop('error')
        found = True
    return found


def media_identity(tweet):
    media = tweet.get('legacy', tweet).get('extended_entities', {}).get('media', ())
    items = [(item.get('type'), str(item.get('id_str') or item.get('id') or item.get('media_key') or ''))
             for item in media if item.get('type') in ('photo', 'video', 'animated_gif')
             and item.get('ext_media_availability', {}).get('status') != 'Unavailable']
    if not items or any(not identifier for _, identifier in items) or len(set(items)) != len(items):
        return None
    return items


class SmartStop(BaseException):
    # gallery-dl catches Exception around HTTP downloads; controls must escape it.
    def __init__(self, outcome):
        self.outcome = outcome


class VerifiedDownloadJob(job.DownloadJob):
    def run(self):
        extr = self.extractor
        if not isinstance(extr, TwitterExtractor):
            return super().run()
        transform = extr._transform_tweet

        def archive_metadata(tweet):
            metadata = transform(tweet)
            profile = classify_post_metadata(tweet)
            if profile['quote_ref']:
                metadata['quoted_tweet'] = profile['quote_ref']
            if profile['is_long']:
                metadata['is_long'] = True
            legacy = tweet.get('legacy', tweet)
            raw_body = legacy.get('full_text') or legacy.get('text') or ''
            if (profile['body_completeness'] == 'truncated'
                    or ('note_tweet' not in tweet and has_body_continuation(raw_body))):
                metadata['truncated'] = True
            return metadata

        extr._transform_tweet = archive_metadata
        try:
            return super().run()
        finally:
            extr._transform_tweet = transform

    def check_write_path(self, path, *, write_file=False):
        try:
            return self.write_guard.check(path, write_file=write_file)
        except UnsafeWritePath:
            raise SmartStop('unsafe_path') from None

    def initialize(self, keywords=None):
        store = getattr(getattr(self, 'owner', None), 'store', None)
        storage = self.extractor.config('xarchive-storage')
        if store is not None:
            storage = {'root': store.root, 'downloads': store.downloads, 'legacy': store.legacy}
        elif storage is None:
            base = Path(self.extractor.config('base-directory'))
            storage = {'root': base.parent, 'downloads': base, 'legacy': os.environ.get('XARCHIVE_LEGACY_MEDIA')}
        self.storage = storage
        try:
            self.write_guard = WritePathGuard(storage['downloads'], storage['legacy'])
            if archive := self.extractor.config('archive'):
                WritePathGuard(Path(storage['root']) / 'config', storage['legacy']).check_sqlite(archive)
        except UnsafeWritePath:
            raise SmartStop('unsafe_path') from None

        def checked_directory(pathfmt):
            # The display path still contains '..' if gallery-dl normalized its extended Windows path.
            self.check_write_path(pathfmt.directory)
            self.check_write_path(pathfmt.realdirectory)

        if keywords is not None:
            # gallery-dl opens its writable archive while initializing the job.
            preview = gallery_path.PathFormat(self.extractor)
            preview.set_directory(keywords)
            checked_directory(preview)
        super().initialize(keywords)
        pathfmt = self.pathfmt

        def guard_before(method, *paths):
            def guarded(*args, **kwargs):
                for name, write_file in paths:
                    if value := getattr(pathfmt, name):
                        self.check_write_path(value, write_file=write_file)
                return method(*args, **kwargs)
            return guarded

        def guard_after(method, validate):
            def guarded(*args, **kwargs):
                result = method(*args, **kwargs)
                validate()
                return result
            return guarded

        if keywords is not None:
            checked_directory(pathfmt)
        pathfmt.set_directory = guard_after(pathfmt.set_directory, lambda: checked_directory(pathfmt))
        pathfmt.build_path = guard_after(pathfmt.build_path, lambda: self.check_write_path(pathfmt.realpath))
        pathfmt.part_enable = guard_after(pathfmt.part_enable,
                                         lambda: self.check_write_path(pathfmt.temppath, write_file=True))
        pathfmt.open = guard_before(pathfmt.open, ('realdirectory', False), ('realpath', False), ('temppath', True))
        pathfmt.finalize = guard_before(pathfmt.finalize, ('realdirectory', False), ('realpath', True), ('temppath', True))
        set_mtime = pathfmt.set_mtime

        def checked_mtime(path=None):
            if pathfmt.kwdict.get('_mtime_meta') or pathfmt.kwdict.get('_mtime_http'):
                self.check_write_path(path if path is not None else pathfmt.realpath, write_file=True)
            return set_mtime(path)

        pathfmt.set_mtime = checked_mtime

        # Let gallery-dl replace empty files through its normal temporary-file flow.
        check_file = pathfmt.check_file
        pathfmt.check_file = lambda: file_has_data(Path(pathfmt.realpath)) and check_file()

    def archive_store(self):
        from .store import Store

        store = getattr(getattr(self, 'owner', None), 'store', None)
        if store is None:
            store = getattr(self, '_archive_store', None)
            if store is None:
                state_dir = Path(self.storage['root']) / 'config'
                try:
                    self.write_guard.check(self.write_guard.root)
                    WritePathGuard(state_dir.parent / 'downloads', self.storage['legacy'])
                    WritePathGuard(state_dir, self.storage['legacy']).check_sqlite(state_dir / 'archive.sqlite3')
                except UnsafeWritePath:
                    raise SmartStop('unsafe_path') from None
                store = self._archive_store = Store(self.storage['root'])
                store.downloads = self.write_guard.root
                store.legacy = self.write_guard.legacy
        return store

    def repair_media(self, url, keywords, target):
        from .media_assets import file_signature
        from .media_maintenance import _direct_path

        store, pathfmt = self.archive_store(), self.pathfmt
        original = pathfmt.check_file, pathfmt.part_enable, pathfmt.finalize, self.archive
        pending = None

        def controlled(path):
            path = self.check_write_path(path)
            relative = path.relative_to(store.downloads).as_posix()
            if _direct_path(store, relative, allow_missing=True) is None:
                raise SmartStop('unsafe_path')
            return relative

        def check_file():
            path = Path(pathfmt.realpath)
            relative = controlled(path)
            if not file_has_data(path):
                return False
            rows = store.query('SELECT health,file_sig FROM media WHERE path=? AND post_id=?',
                               (relative, str(keywords.get('tweet_id', ''))))
            return not (rows and rows[0]['health'] == 'corrupt' and
                        (not rows[0]['file_sig'] or rows[0]['file_sig'] == file_signature(path)))

        def enable_part(_directory=None):
            nonlocal pending
            if pending is None:
                controlled(target)
                parent = target.parent
                self.check_write_path(parent)
                parent.mkdir(parents=True, exist_ok=True)
                self.check_write_path(parent)
                fd, name = tempfile.mkstemp(prefix='.repair-', suffix='.part', dir=parent)
                os.close(fd)
                pending = Path(name)
            pathfmt.temppath, pathfmt.part = str(pending), True

        def publish():
            destination = Path(pathfmt.realpath)
            controlled(destination)
            if (pending is None or self.check_write_path(pending, write_file=True).parent !=
                    self.check_write_path(destination).parent or
                    pathfmt.delete or not file_has_data(pending)):
                raise SmartStop('error')
            pathfmt.set_mtime(pending)
            os.replace(pending, destination)
            pathfmt.part = False

        try:
            pathfmt.check_file, pathfmt.part_enable, pathfmt.finalize, self.archive = check_file, enable_part, publish, None
            return super().handle_url(url, keywords)
        finally:
            pathfmt.check_file, pathfmt.part_enable, pathfmt.finalize, self.archive = original
            if pending is not None:
                self.check_write_path(pending)
                pending.unlink(missing_ok=True)

    def handle_url(self, url, keywords):
        target = Path(self.pathfmt.realdirectory) / self.pathfmt.build_filename(keywords)
        self.check_write_path(target)
        if self.extractor.config('xarchive-repair', False):
            return self.repair_media(url, keywords, target)
        if file_has_data(target):
            return super().handle_url(url, keywords)
        store = self.archive_store()
        tweet_id, num = str(keywords.get('tweet_id', '')), str(keywords.get('num', ''))
        if tweet_id.isdigit() and num.isdigit():
            for row in store.query("SELECT path,size FROM media WHERE post_id=? AND path LIKE '@legacy/%'", (tweet_id,)):
                if not Path(row['path']).name.startswith(tweet_id + '_' + num + '.'):
                    continue
                if store.legacy is None or not store.legacy.is_dir():
                    raise SmartStop('error')
                try:
                    size = safe_file(store, row['path'], allow_empty=True).stat().st_size
                except (ValueError, FileNotFoundError):
                    size = 0
                if size != row['size']:
                    store.execute('UPDATE media SET size=? WHERE path=?', (size, row['path']))
                if not size:
                    continue
                self.pathfmt.set_filename(keywords)
                self.pathfmt.fix_extension()
                self.handle_skip()
                return
        if self.archive is None:
            return super().handle_url(url, keywords)
        check = self.archive.check
        self.archive.check = lambda kw: bool(check(kw) and file_has_data(target))
        try:
            return super().handle_url(url, keywords)
        finally:
            self.archive.check = check


class SmartDownloadJob(VerifiedDownloadJob):
    def __init__(self, extr, owner):
        super().__init__(extr)
        self.owner, self.current, self.failed = owner, None, False

    def handle_directory(self, keywords):
        self.finish_current()
        self.current, self.failed = str(keywords['tweet_id']), False
        rows = self.owner.store.query('SELECT payload FROM crawl_posts WHERE task_id=? AND tweet_id=?',
                                      (self.owner.task['id'], self.current))
        if rows:
            raw = json.loads(rows[0]['payload'])
            expected = sum(media.get('type') in ('photo', 'video', 'animated_gif')
                           for media in raw.get('legacy', raw).get('extended_entities', {}).get('media', ())
                           if media.get('ext_media_availability', {}).get('status') != 'Unavailable')
            if keywords.get('count', 0) < expected:
                self.failed = self.owner.failed = True
                raise SmartStop('error')
        try:
            super().handle_directory(keywords)
        except BaseException:
            self.failed = self.owner.failed = True
            raise

    def handle_url(self, url, keywords):
        previous, self.status = self.status, 0
        try:
            super().handle_url(url, keywords)
        except BaseException:
            self.failed = self.owner.failed = True
            raise
        finally:
            if self.status:
                self.failed = self.owner.failed = True
                if self.current is not None:
                    self.owner.failed_media.add(self.current)
            self.status |= previous

    def finish_current(self):
        if self.current is not None:
            if not self.failed:
                self.owner.complete(self.current)
            self.current = None

    def handle_finalize(self):
        try:
            super().handle_finalize()
        finally:
            self.finish_current()


class SmartRunner:
    def __init__(self, store, task, emit=None, batch_size=200):
        self.store, self.task = store, dict(task)
        self.emit = emit or (lambda event: print('XARCHIVE_EVENT ' + json.dumps(event), flush=True))
        self.batch_size, self.processed = batch_size, 0
        self.active_job, self.failed, self.boundary = None, False, False
        self.failed_media = set()

    def guard(self, db):
        row = db.execute("SELECT 1 FROM tasks WHERE id=? AND generation=? AND status='running'",
                         (self.task['id'], self.task['generation'])).fetchone()
        if row is None:
            raise SmartStop('interrupted')

    def update(self, **values):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self.guard(db)
            fields = ','.join(key + '=?' for key in values)
            db.execute('UPDATE tasks SET ' + fields + ' WHERE id=? AND generation=? AND status=\'running\'',
                       (*values.values(), self.task['id'], self.task['generation']))
        self.task.update(values)

    def counts(self, db):
        return db.execute('''SELECT COUNT(*) scanned,COALESCE(SUM(has_media),0) media,
                             COALESCE(SUM(completed),0) completed,
                             COALESCE(SUM(has_media*completed),0) media_complete
                             FROM crawl_posts WHERE task_id=?''', (self.task['id'],)).fetchone()

    def save_tweet(self, tweet, has_media):
        identifier = str(tweet.get('rest_id') or tweet.get('legacy', tweet).get('id_str', ''))
        if not identifier.isdigit() or len(identifier) > 25:
            raise SmartStop('error')
        payload = json.dumps(tweet, separators=(',', ':'), ensure_ascii=False)
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self.guard(db)
            inserted = db.execute('''INSERT OR IGNORE INTO crawl_posts(task_id,tweet_id,payload,has_media)
                                     VALUES (?,?,?,?)''',
                                  (self.task['id'], identifier, payload, int(has_media))).rowcount
            counts = self.counts(db)
            db.execute('''UPDATE tasks SET scanned_posts=?,media_posts=?
                          WHERE id=? AND generation=? AND status='running' ''',
                       (counts['scanned'], counts['media'], self.task['id'], self.task['generation']))
            completed = db.execute('SELECT completed FROM crawl_posts WHERE task_id=? AND tweet_id=?',
                                   (self.task['id'], identifier)).fetchone()['completed']
        self.task['media_posts'] = counts['media']
        self.emit({'type': 'progress', 'completed': counts['completed'], 'scanned': counts['scanned']})
        return bool(inserted), bool(completed)

    def complete(self, identifier):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self.guard(db)
            changed = db.execute('''UPDATE crawl_posts SET completed=1
                                    WHERE task_id=? AND tweet_id=? AND completed=0''',
                                 (self.task['id'], identifier)).rowcount
            counts = self.counts(db)
            db.execute('''UPDATE tasks SET progress=?,scanned_posts=?
                          WHERE id=? AND generation=? AND status='running' ''',
                       (counts['completed'], counts['scanned'],
                        self.task['id'], self.task['generation']))
        self.processed += changed
        self.emit({'type': 'progress', 'completed': counts['completed'], 'scanned': counts['scanned']})

    def limited(self, response, scope='shared'):
        self.emit({'type': 'rate_limit', 'scope': scope, 'retry_after': retry_delay(response.headers)})
        raise SmartStop('rate_limit')

    def ensure_media_saved(self):
        if self.store.query('SELECT 1 FROM crawl_posts WHERE task_id=? AND has_media=1 AND completed=0 LIMIT 1',
                            (self.task['id'],)):
            raise SmartStop('error')

    def make_extractor(self, mode, cursor=None, post_id=None):
        suffix = '/status/' + post_id if post_id else {'media': '/media', 'replies': '/with_replies'}.get(mode, '/tweets')
        extr = extractor.find('https://x.com/' + self.task['user'] + suffix)
        original_config = extr.config
        def options(key, default=None):
            if key == 'cursor':
                return cursor or True
            if key == 'text-tweets':
                return mode != 'media'
            return original_config(key, default)
        extr.config = options
        extr.initialize()
        request = extr.session.request
        def checked_request(method, url, *args, **kwargs):
            response = request(method, url, *args, **kwargs)
            return checked_response(response, url, self.limited, self.emit)
        extr.session.request = checked_request
        extr.api._handle_ratelimit = lambda response: self.limited(response, limit_scope(response, getattr(response, 'url', '')))
        update_cursor = extr._update_cursor
        def checkpoint(value):
            result = update_cursor(value)
            if self.active_job is not None:
                self.active_job.finish_current()
                self.ensure_media_saved()
            if self.failed:
                raise SmartStop('error')
            if self.boundary or value is None:
                self.update(cursor=None, probe_complete=1, media_complete=1)
            else:
                self.update(cursor=value)
            if self.boundary:
                raise SmartStop('completed')
            if value is not None and self.processed >= self.batch_size:
                raise SmartStop('batch')
            return result
        extr._update_cursor = checkpoint
        return extr

    def probe(self, tweets):
        skipped = 0
        for tweet in tweets:
            has_media = tweet_media(tweet)
            inserted, _ = self.save_tweet(tweet, has_media)
            if not inserted or not has_media:
                skipped += 1
                # Stop a broken media listing instead of scanning it indefinitely.
                if skipped >= self.batch_size:
                    raise SmartStop('error')
            else:
                skipped = 0
            if not has_media:
                continue
            self.processed += inserted
            if self.task['media_posts'] > 1000 and not self.task.get('history_choice'):
                raise SmartStop('confirmation')
        self.update(probe_complete=1, media_complete=1, cursor=None)

    def cached_posts(self):
        recent = self.task.get('history_choice') == 'recent300'
        limit = ' LIMIT 300' if recent else ''
        media_only = ' AND has_media=1' if self.task['crawl_mode'] == 'media' else ''
        return self.store.query('''SELECT tweet_id,payload FROM (SELECT tweet_id,payload,completed FROM crawl_posts WHERE task_id=?
                                  ''' + media_only + ''' ORDER BY length(tweet_id) DESC,tweet_id DESC''' + limit + ''')
                                  WHERE completed=0 ORDER BY length(tweet_id) DESC,tweet_id DESC LIMIT ?''',
                                (self.task['id'], self.batch_size))

    def download(self, extr, tweets):
        extr.tweets = lambda: tweets
        self.active_job = SmartDownloadJob(extr, self)
        try:
            status = self.active_job.run()
        finally:
            self.active_job = None
        if status or self.failed:
            raise SmartStop('error')

    def download_cached(self):
        selected = self.cached_posts()
        if selected:
            # Cached raw tweets contain everything needed; replay performs no X listing request.
            extr = self.make_extractor(self.task['crawl_mode'])
            extr.login = lambda: None
            extr.metadata = lambda: {}
            try:
                self.download(extr, (json.loads(row['payload']) for row in selected))
            except SmartStop as stop:
                if stop.outcome != 'error' or not self.failed_media:
                    raise
                original = {row['tweet_id']: json.loads(row['payload']) for row in selected}
                for identifier in self.failed_media:
                    with self.store.connect() as db:
                        self.guard(db)
                    fresh = self.make_extractor(self.task['crawl_mode'], post_id=identifier)
                    fresh.login()
                    tweet = next((item for item in fresh.tweets()
                                  if str(item.get('rest_id') or item.get('legacy', item).get('id_str', '')) == identifier), None)
                    expected = media_identity(original[identifier])
                    if tweet is None or not tweet_media(tweet) or not expected or media_identity(tweet) != expected:
                        raise SmartStop('error')
                    with self.store.connect() as db:
                        db.execute('BEGIN IMMEDIATE')
                        self.guard(db)
                        db.execute('UPDATE crawl_posts SET payload=? WHERE task_id=? AND tweet_id=? AND completed=0',
                                   (json.dumps(tweet, separators=(',', ':'), ensure_ascii=False), self.task['id'], identifier))
                selected_ids = {row['tweet_id'] for row in selected}
                selected = [row for row in self.cached_posts() if row['tweet_id'] in selected_ids]
                self.failed = False
                self.failed_media.clear()
                extr = self.make_extractor(self.task['crawl_mode'])
                extr.login = lambda: None
                extr.metadata = lambda: {}
                self.download(extr, (json.loads(row['payload']) for row in selected))
            pending = {row['tweet_id'] for row in self.cached_posts()}
            if any(row['tweet_id'] in pending for row in selected):
                raise SmartStop('error')
            if pending:
                raise SmartStop('batch')

    def stream(self, tweets, media_only=False):
        since = self.task.get('since_id') if self.task['task_kind'] == 'incremental' else None
        for tweet in tweets:
            data = tweet.get('legacy', tweet)
            if data.get('retweeted_status_id_str') or data.get('quoted_by_id_str'):
                continue
            identifier = str(tweet.get('rest_id') or data.get('id_str', ''))
            if since and identifier.isdigit() and int(identifier) <= int(since):
                if not tweet.get('pinned'):
                    self.boundary = True
                continue
            has_media = tweet_media(tweet)
            if media_only and not has_media:
                continue
            _, completed = self.save_tweet(tweet, has_media)
            if not completed:
                yield tweet

    def work(self):
        kind, mode = self.task['task_kind'], self.task['crawl_mode']
        if kind == 'history' and mode == 'auto':
            extr = self.make_extractor('full')
            try:
                extr._assign_user(extr.api.user_by_screen_name(self.task['user']))
            except Exception as exc:
                if is_account_suspended(exc):
                    raise SmartStop('account_suspended') from None
                raise
            total = extr._user.get('statuses_count')
            total = total if type(total) is int and total >= 0 else None
            mode = 'full' if total is not None and total <= 300 else 'media'
            self.update(crawl_mode=mode, total_posts=total)
        if kind == 'history' and mode == 'media':
            choice = self.task.get('history_choice')
            if choice == 'skip':
                return
            if choice != 'recent300' and not self.task['probe_complete'] and choice != 'all':
                self.processed = 0
                extr = self.make_extractor('media', self.task.get('cursor'))
                self.probe(extr.tweets())
            self.processed = 0
            self.download_cached()
            if choice != 'all' or self.task['probe_complete']:
                return
        else:
            self.download_cached()
            if self.task['probe_complete']:
                # A recovered task may only need the parent process to index files already saved.
                return
        self.processed = 0
        if kind != 'profile_backfill':
            mode = 'media' if kind == 'history' and mode == 'media' else 'full'
        extr = self.make_extractor(mode, self.task.get('cursor'))
        tweets = extr.tweets()
        self.download(extr, self.stream(tweets, mode == 'media'))
        self.ensure_media_saved()
        self.update(probe_complete=1, media_complete=1, cursor=None)

    def run(self):
        try:
            WritePathGuard(self.store.downloads, self.store.legacy).check(self.store.downloads / self.task['user'])
            self.work()
        except UnsafeWritePath:
            self.emit({'type': 'unsafe_path'})
            return 1
        except SmartStop as stop:
            if stop.outcome == 'account_suspended':
                self.emit({'type': 'account_suspended'})
            elif stop.outcome not in ('rate_limit', 'auth_failure'):
                self.emit({'type': stop.outcome})
            return 1 if stop.outcome in ('error', 'unsafe_path', 'account_suspended') else 0
        except Exception as exc:
            if is_account_suspended(exc):
                self.emit({'type': 'account_suspended'})
                return 1
            self.emit({'type': 'error'})
            return 1
        self.emit({'type': 'completed'})
        return 0


def smart_main(filename):
    from .store import Store
    logging.disable(logging.CRITICAL)
    with open(filename, encoding='utf-8') as stream:
        settings = json.load(stream)
    context = settings.pop('_xarchive')
    root = Path(context['root']).resolve()
    storage = settings['extractor'].get('xarchive-storage', {})
    legacy = storage.get('legacy', os.environ.get('XARCHIVE_LEGACY_MEDIA'))
    downloads = Path(storage.get('downloads', root / 'downloads'))
    try:
        WritePathGuard(root / 'downloads', legacy)
        WritePathGuard(downloads, legacy)
        WritePathGuard(root / 'config', legacy).check_sqlite(root / 'config' / 'archive.sqlite3')
    except UnsafeWritePath:
        print('XARCHIVE_EVENT {"type":"unsafe_path"}', flush=True)
        return 1
    config.clear()
    config.load((filename,), strict=True)
    store = Store(root)
    store.downloads, store.legacy = downloads, Path(legacy).resolve() if legacy else None
    rows = store.query('SELECT * FROM tasks WHERE id=? AND generation=? AND status=\'running\'',
                       (context['task_id'], context['generation']))
    if not rows:
        print('XARCHIVE_EVENT {"type":"interrupted"}', flush=True)
        return 0
    return SmartRunner(store, rows[0]).run()


def legacy_main():
    from gallery_dl.extractor.twitter import TwitterAPI
    from requests import Session
    request, handle_limit, download_job = Session.request, TwitterAPI._handle_ratelimit, job.DownloadJob
    def emit(event):
        print('XARCHIVE_EVENT ' + json.dumps(event), flush=True)
    def limited(response, scope='shared'):
        emit({'type': 'rate_limit', 'scope': scope, 'retry_after': retry_delay(response.headers)})
        raise SmartStop('rate_limit')
    def checked_request(session, method, url, *args, **kwargs):
        response = request(session, method, url, *args, **kwargs)
        return checked_response(response, url, limited, emit)
    Session.request = checked_request
    TwitterAPI._handle_ratelimit = lambda api, response: limited(response, limit_scope(response, getattr(response, 'url', '')))
    job.DownloadJob = VerifiedDownloadJob
    try:
        return main()
    except SmartStop as stop:
        if stop.outcome == 'unsafe_path':
            emit({'type': 'unsafe_path'})
        elif stop.outcome == 'account_suspended':
            emit({'type': 'account_suspended'})
        return 1 if stop.outcome in ('error', 'unsafe_path', 'account_suspended') else 0
    finally:
        Session.request, TwitterAPI._handle_ratelimit = request, handle_limit
        job.DownloadJob = download_job


if __name__ == '__main__':
    # Keep gallery-dl's metadata format; replace only its file publishing step.
    postprocessor._cache['metadata'] = AtomicMetadataPP
    raise SystemExit(smart_main(sys.argv[2]) if len(sys.argv) == 3 and sys.argv[1] == '--smart' else legacy_main())
