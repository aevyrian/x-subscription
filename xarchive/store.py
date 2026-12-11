import json
import math
import os
import re
import sqlite3
import time
import uuid
import calendar
import random
from datetime import datetime, timedelta, timezone
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from .profile_ledger import ensure_profile_schema, record_coverage

RESERVED = set('home explore search settings i notifications messages compose intent login logout signup tos privacy jobs about download'.split())
ACTIVE = ('queued', 'running', 'retry')
SCHEDULES = ('once', 'daily', 'three_days', 'weekly', 'monthly', 'quarterly', 'yearly')
LOCAL_TIME = timezone(timedelta(hours=8))
TASK_FILTERS = {'all': (), 'active': ACTIVE, 'attention': ('failed', 'retry', 'awaiting_confirmation'),
                'done': ('succeeded',), 'confirmation': ('awaiting_confirmation',)}
TASK_LIST_SELECT = 'SELECT t.*,(SELECT COUNT(*) FROM posts p WHERE p.user=t.user) archive_posts FROM tasks t'
RANDOM_KEY = 'MAX(1, random() & 9223372036854775807)'
SEARCH_COLUMNS = ('content', 'display_name', 'user', 'tags', 'note')
FTS_TRIGGERS = ('posts_fts_insert', 'posts_fts_update', 'posts_fts_delete')
FAST_TASK_SQL = """source!='scheduled' AND (task_kind IN ('single','incremental')
                    OR (task_kind='legacy' AND post_id IS NOT NULL))"""
PROFILE_CHANNELS = {'posts': ('full', 'tweets'), 'media': ('media', 'media'),
                    'replies': ('replies', 'with_replies')}
SUSPENDED_RECHECK_SECONDS = 15 * 86400
SUSPENDED_MESSAGE = '博主账号已封禁，15 天后自动复查'
SUSPENDED_TASK_MESSAGE = '该博主账号已被 X 封禁，已暂停常规下载，预计 %s 自动复查'
BLOCKED_MESSAGES = {
    'unconfigured': '尚未填写可用的 X Cookie，请在设置中填写后重试',
    'disabled': 'X 账号已停用，请启用账号后重试',
    'cooldown': 'X 账号登录失效、受限或处于冷却中，请更新 Cookie，或在设置中重测重置',
}


def blocked_message(reason):
    return BLOCKED_MESSAGES.get(reason, 'X 账号登录失效或受限，请更新 Cookie 后重试')


def replies_backfill_user(value):
    """Return the user only for an explicit /with_replies profile URL."""
    if not isinstance(value, str) or len(value) > 2048:
        return None
    try:
        u = urlsplit(value.strip())
        if (u.scheme not in ('http', 'https') or u.hostname not in
                ('x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com')
                or u.username or u.password or u.port not in (None, 80, 443)):
            return None
        match = re.fullmatch(r'/([A-Za-z0-9_]{1,15})/with_replies/?', u.path)
        if not match or match.group(1).lower() in RESERVED:
            return None
        return match.group(1).lower()
    except (ValueError, IndexError):
        return None


def task_lane(task):
    task = dict(task)
    kind = task.get('task_kind', 'legacy')
    return 'fast' if task.get('source') != 'scheduled' and (
        kind in ('single', 'incremental') or kind == 'legacy' and task.get('post_id') is not None) else 'slow'


def _public_task_fields(task):
    item = dict(task)
    item.pop('_credentials', None)
    item['lane'] = task_lane(item)
    return item


def public_task(task):
    from .task_contracts import enrich_task_dto

    return enrich_task_dto(task)


def in_update_window(timestamp):
    return 8 <= datetime.fromtimestamp(timestamp, LOCAL_TIME).hour < 18


def work_minute(day):
    return day.replace(hour=8, minute=0, second=0, microsecond=0) + timedelta(minutes=random.randrange(600))


def next_work_window(timestamp):
    if in_update_window(timestamp):
        return timestamp
    current = datetime.fromtimestamp(timestamp, LOCAL_TIME)
    return work_minute(current + timedelta(days=current.hour >= 18)).timestamp()


def spread_updates(rows, timestamp, days):
    rows = list(rows)
    random.shuffle(rows)
    tomorrow = datetime.fromtimestamp(timestamp, LOCAL_TIME).replace(hour=8, minute=0, second=0, microsecond=0) + timedelta(days=1)
    days = max(1, days)
    minutes = days * 600
    # Separate random draws into slots so the whole queue cannot land on one day.
    for index, row in enumerate(rows):
        if len(rows) >= days:
            offset = index * days // len(rows) * 600 + random.randrange(600)
        else:
            low, high = index * minutes // len(rows), (index + 1) * minutes // len(rows)
            offset = random.randrange(low, max(low + 1, high))
        yield row, (tomorrow + timedelta(days=offset // 600, minutes=offset % 600)).timestamp()


def task_selection(task_filter, q):
    if task_filter not in TASK_FILTERS or not isinstance(q, str):
        raise ValueError('无效的任务筛选条件')
    where, args = [], []
    if q.strip():
        query = q.strip().lower()
        if re.fullmatch(r'@[a-z0-9_]{1,15}', query):
            where.append('user=?')
            args.append(query[1:])
        else:
            where.append("instr(lower(user || ' ' || COALESCE(post_id,'') || ' ' || id),?)>0")
            args.append(query)
    statuses = TASK_FILTERS[task_filter]
    if statuses:
        where.append('status IN (' + ','.join('?' for _ in statuses) + ')')
        args.extend(statuses)
    return (' WHERE ' + ' AND '.join(where) if where else ''), args


def next_update(schedule, timestamp=None):
    if schedule not in SCHEDULES:
        raise ValueError('无效的更新频率')
    if schedule == 'once':
        return 0
    current = datetime.fromtimestamp(time.time() if timestamp is None else timestamp, LOCAL_TIME)
    if schedule in ('monthly', 'quarterly', 'yearly'):
        months = {'monthly': 1, 'quarterly': 3, 'yearly': 12}[schedule]
        year, month = divmod(current.year * 12 + current.month - 1 + months, 12)
        current = current.replace(year=year, month=month + 1,
                                  day=min(current.day, calendar.monthrange(year, month + 1)[1]))
    else:
        current += timedelta(days={'daily': 1, 'three_days': 3, 'weekly': 7}[schedule])
    return work_minute(current).timestamp()


def target(value):
    """Normalize the same X objects for the website and ScriptCat."""
    if not isinstance(value, str) or len(value) > 2048:
        raise ValueError('请输入 X 博主或帖子链接')
    value = value.strip()
    if re.fullmatch(r'@?[A-Za-z0-9_]{1,15}', value):
        value = 'https://x.com/' + value.lstrip('@')
    try:
        u = urlsplit(value)
        p = u.path.strip('/').split('/')
        if (u.scheme not in ('http', 'https') or u.hostname not in
                ('x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com')
                or u.username or u.password or u.port not in (None, 80, 443)
                or not re.fullmatch(r'[A-Za-z0-9_]{1,15}', p[0]) or p[0].lower() in RESERVED):
            raise ValueError()
        user = p[0].lower()
        if len(p) == 1 or (len(p) == 2 and p[1] in ('media', 'tweets', 'timeline', 'with_replies')):
            return dict(user=user, post_id=None, url=f'https://x.com/{user}/timeline')
        if (len(p) in (3, 5) and p[1] == 'status' and re.fullmatch(r'[0-9]{1,25}', p[2])
                and (len(p) == 3 or (p[3] in ('photo', 'video') and p[4].isdigit()))):
            return dict(user=user, post_id=p[2], url=f'https://x.com/{user}/status/{p[2]}')
    except (ValueError, IndexError):
        pass
    raise ValueError('仅支持 X / Twitter 博主主页或帖子链接')


class Store:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.config = self.root / 'config'
        self.downloads = self.root / 'downloads'
        self.path = self.config / 'archive.sqlite3'
        self.legacy = None
        if legacy := os.environ.get('XARCHIVE_LEGACY_MEDIA'):
            from .engine import UnsafeWritePath, WritePathGuard, _absolute_path, _real_path

            try:
                self.legacy = Path(legacy).resolve()
                config = _real_path(_absolute_path(self.config))
                downloads = _real_path(_absolute_path(self.downloads))
                WritePathGuard(downloads, self.legacy)
                WritePathGuard(config, self.legacy).check_sqlite(config / self.path.name)
            except (UnsafeWritePath, OSError, RuntimeError, ValueError):
                raise ValueError('拒绝启动：写入路径与只读旧库重叠或无法安全写入') from None
        for p in (self.config, self.downloads):
            p.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript('''
                CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS bloggers (
                    user TEXT PRIMARY KEY, display_name TEXT NOT NULL DEFAULT '',
                    note TEXT NOT NULL DEFAULT '', created REAL NOT NULL,
                    suspended_at REAL, suspend_check_at REAL);
                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY, user TEXT NOT NULL, post_id TEXT, url TEXT NOT NULL,
                    limit_count INTEGER NOT NULL, source TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
                    max_attempts INTEGER NOT NULL DEFAULT 3, next_run REAL NOT NULL,
                    created REAL NOT NULL, started REAL, finished REAL,
                    progress INTEGER NOT NULL DEFAULT 0, new_posts INTEGER NOT NULL DEFAULT 0,
                    new_media INTEGER NOT NULL DEFAULT 0, error TEXT);
                CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(status,next_run,created);
                CREATE UNIQUE INDEX IF NOT EXISTS tasks_active ON tasks(url)
                    WHERE status IN ('queued','running','retry');
                CREATE TABLE IF NOT EXISTS subscriptions (
                    user TEXT PRIMARY KEY REFERENCES bloggers(user), enabled INTEGER NOT NULL DEFAULT 1,
                    interval_minutes INTEGER NOT NULL DEFAULT 43200, limit_count INTEGER NOT NULL DEFAULT 0,
                    schedule TEXT NOT NULL DEFAULT 'quarterly', include_replies INTEGER NOT NULL DEFAULT 0,
                    next_run REAL NOT NULL, last_task TEXT);
                CREATE TABLE IF NOT EXISTS posts (
                    id TEXT PRIMARY KEY, user TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '',
                    content TEXT NOT NULL DEFAULT '', posted_at TEXT NOT NULL DEFAULT '', url TEXT NOT NULL,
                    favorite INTEGER NOT NULL DEFAULT 0, tags TEXT NOT NULL DEFAULT '',
                    note TEXT NOT NULL DEFAULT '', added REAL NOT NULL);
                CREATE INDEX IF NOT EXISTS posts_user ON posts(user);
                CREATE TABLE IF NOT EXISTS media (
                    id INTEGER PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id),
                    path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, size INTEGER NOT NULL);
                CREATE INDEX IF NOT EXISTS media_post ON media(post_id,kind);
                CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, expires REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS clients (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, created REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS shares (
                    post_id TEXT PRIMARY KEY REFERENCES posts(id), token TEXT NOT NULL UNIQUE, created REAL NOT NULL);
            ''')
            db.execute('BEGIN IMMEDIATE')
            columns = {r['name'] for r in db.execute('PRAGMA table_info(subscriptions)')}
            if 'schedule' not in columns:
                db.execute("ALTER TABLE subscriptions ADD COLUMN schedule TEXT NOT NULL DEFAULT 'monthly'")
                for row in db.execute('SELECT user,interval_minutes FROM subscriptions').fetchall():
                    cadence = {1440:'daily', 10080:'weekly'}.get(row['interval_minutes'], 'monthly')
                    db.execute('UPDATE subscriptions SET schedule=?,limit_count=0,next_run=? WHERE user=?',
                               (cadence, next_update(cadence), row['user']))
            if 'include_replies' not in {r['name'] for r in db.execute('PRAGMA table_info(subscriptions)')}:
                db.execute('ALTER TABLE subscriptions ADD COLUMN include_replies INTEGER NOT NULL DEFAULT 0')
            if 'scanned_posts' not in {r['name'] for r in db.execute('PRAGMA table_info(tasks)')}:
                db.execute('ALTER TABLE tasks ADD COLUMN scanned_posts INTEGER NOT NULL DEFAULT 0')
            if 'generation' not in {r['name'] for r in db.execute('PRAGMA table_info(tasks)')}:
                db.execute('ALTER TABLE tasks ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
            task_columns = {r['name'] for r in db.execute('PRAGMA table_info(tasks)')}
            for name, declaration in (
                ('task_kind', "TEXT NOT NULL DEFAULT 'legacy'"), ('crawl_mode', "TEXT NOT NULL DEFAULT 'auto'"),
                ('history_choice', "TEXT NOT NULL DEFAULT ''"), ('total_posts', 'INTEGER'),
                ('media_posts', 'INTEGER NOT NULL DEFAULT 0'), ('media_complete', 'INTEGER NOT NULL DEFAULT 0'),
                ('probe_complete', 'INTEGER NOT NULL DEFAULT 0'), ('cursor', 'TEXT'), ('since_id', 'TEXT'),
                ('cooldown_scope', "TEXT NOT NULL DEFAULT ''"), ('cooldown_reason', "TEXT NOT NULL DEFAULT ''"),
                ('cooldown_until', 'REAL NOT NULL DEFAULT 0'), ('account_id', 'TEXT'), ('repair_result', 'TEXT')):
                if name not in task_columns:
                    db.execute(f'ALTER TABLE tasks ADD COLUMN {name} {declaration}')
            if 'account_id' not in task_columns:
                db.execute("""UPDATE tasks SET account_id='primary' WHERE status IN ('running','retry','awaiting_confirmation')
                              OR (status='queued' AND started IS NOT NULL)""")
            from . import accounts, media_assets, media_maintenance
            media_assets.init_schema(db)
            media_maintenance.init_schema(db)
            accounts.init_schema(db)
            ensure_profile_schema(db)
            if 'task_kind' not in task_columns:
                db.execute('DROP INDEX tasks_active')
                db.execute("""CREATE UNIQUE INDEX tasks_active ON tasks(url,task_kind)
                              WHERE status IN ('queued','running','retry','awaiting_confirmation')""")
            db.execute('''CREATE TABLE IF NOT EXISTS crawl_posts (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                tweet_id TEXT NOT NULL, payload TEXT NOT NULL, has_media INTEGER NOT NULL,
                completed INTEGER NOT NULL DEFAULT 0, UNIQUE(task_id,tweet_id))''')
            for index in (
                'posts_timeline ON posts(length(id),id,added)',
                'posts_user_timeline ON posts(user,length(id),id,favorite)',
                'posts_favorite_timeline ON posts(length(id),id,added) WHERE favorite=1',
                'posts_historical_names ON posts(display_name,user)',
                'posts_added ON posts(added)',
                'posts_date ON posts(substr(posted_at,1,10))',
                'media_post_valid ON media(post_id,kind,size) WHERE size>0',
                'tasks_created ON tasks(created DESC,id DESC)',
                'tasks_status_created ON tasks(status,created DESC,id DESC)',
                'tasks_user_created ON tasks(user,created DESC,id DESC)',
                'tasks_user_status ON tasks(user,status,created DESC,id DESC)',
                'tasks_post_active ON tasks(post_id,status,created) WHERE post_id IS NOT NULL',
                'subscriptions_due ON subscriptions(enabled,next_run,user)',
            ):
                db.execute('CREATE INDEX IF NOT EXISTS ' + index)
            if 'rand_key' not in {r['name'] for r in db.execute('PRAGMA table_info(posts)')}:
                db.execute('ALTER TABLE posts ADD COLUMN rand_key INTEGER NOT NULL DEFAULT 0')
                db.execute('UPDATE posts SET rand_key=' + RANDOM_KEY)
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS posts_random_insert AFTER INSERT ON posts
                           WHEN new.rand_key=0 BEGIN
                               UPDATE posts SET rand_key={RANDOM_KEY} WHERE rowid=new.rowid;
                           END''')
            for index in ('posts_random ON posts(rand_key,id,added)',
                          'posts_user_random ON posts(user,rand_key,id,added)',
                          'posts_favorite_random ON posts(rand_key,id,added) WHERE favorite=1',
                          'posts_user_favorite_random ON posts(user,rand_key,id,added) WHERE favorite=1'):
                db.execute('CREATE INDEX IF NOT EXISTS ' + index)
            self.fts_enabled = self._init_search(db)
            blogger_columns = {r['name'] for r in db.execute('PRAGMA table_info(bloggers)')}
            for name, declaration in (('avatar_url', "TEXT NOT NULL DEFAULT ''"), ('featured', 'INTEGER NOT NULL DEFAULT 0'),
                                      ('suspended_at', 'REAL'), ('suspend_check_at', 'REAL')):
                if name not in blogger_columns:
                    db.execute(f'ALTER TABLE bloggers ADD COLUMN {name} {declaration}')
            if 'last_success_at' not in blogger_columns:
                db.execute('ALTER TABLE bloggers ADD COLUMN last_success_at REAL')
                db.execute("""UPDATE bloggers SET last_success_at=(SELECT MAX(t.finished) FROM tasks t
                              WHERE t.user=bloggers.user AND t.post_id IS NULL AND t.status='succeeded')""")
            for name, declaration in (('history_status', "TEXT NOT NULL DEFAULT 'legacy'"), ('high_water_id', 'TEXT')):
                if name not in blogger_columns:
                    db.execute(f'ALTER TABLE bloggers ADD COLUMN {name} {declaration}')
            if not db.execute("SELECT 1 FROM settings WHERE key='all_downloads_v2'").fetchone():
                db.execute("INSERT INTO settings VALUES ('all_downloads_v2','true')")
                db.execute("INSERT INTO settings VALUES ('timeout_minutes','0') ON CONFLICT(key) DO UPDATE SET value='0'")
            if not db.execute("SELECT 1 FROM settings WHERE key='quarterly_schedule_v1'").fetchone():
                now = time.time()
                current = datetime.fromtimestamp(now, LOCAL_TIME)
                end = datetime.fromtimestamp(next_update('quarterly', now), LOCAL_TIME)
                days = max(1, (end.date() - current.date()).days - 1)
                rows = db.execute('SELECT user FROM subscriptions').fetchall()
                for row, due in spread_updates(rows, now, days):
                    db.execute("UPDATE subscriptions SET schedule='quarterly',limit_count=0,next_run=? WHERE user=?", (due, row['user']))
                db.execute("INSERT INTO settings VALUES ('default_schedule','\"quarterly\"') ON CONFLICT(key) DO UPDATE SET value=excluded.value")
                db.execute("INSERT INTO settings VALUES ('quarterly_schedule_v1','true')")

    @staticmethod
    def _init_search(db):
        try:
            db.execute('CREATE VIRTUAL TABLE temp.trigram_probe USING fts5(value, tokenize=trigram)')
        except sqlite3.OperationalError as exc:
            if str(exc) not in ('no such module: fts5', 'no such tokenizer: trigram'):
                raise
            # A fallback writer cannot maintain this index. A later supported startup will rebuild it.
            for trigger in FTS_TRIGGERS:
                db.execute('DROP TRIGGER IF EXISTS ' + trigger)
            return False
        db.execute('DROP TABLE temp.trigram_probe')
        names = {r['name'] for r in db.execute("SELECT name FROM sqlite_master WHERE name LIKE 'posts_fts%'")}
        columns = ','.join(SEARCH_COLUMNS)
        old_values = ','.join('old.' + col for col in SEARCH_COLUMNS)
        new_values = ','.join('new.' + col for col in SEARCH_COLUMNS)
        changed = ' OR '.join(f'old.{col} IS NOT new.{col}' for col in SEARCH_COLUMNS)
        db.execute(f'''CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts
                       USING fts5({columns},content=posts,content_rowid=rowid,tokenize=trigram)''')
        insert = f'INSERT INTO posts_fts(rowid,{columns}) VALUES (new.rowid,{new_values});'
        delete = f"INSERT INTO posts_fts(posts_fts,rowid,{columns}) VALUES ('delete',old.rowid,{old_values});"
        db.execute(f'CREATE TRIGGER IF NOT EXISTS posts_fts_insert AFTER INSERT ON posts BEGIN {insert} END')
        db.execute(f'CREATE TRIGGER IF NOT EXISTS posts_fts_update AFTER UPDATE ON posts '
                   f'WHEN old.rowid IS NOT new.rowid OR {changed} BEGIN {delete} {insert} END')
        db.execute(f'CREATE TRIGGER IF NOT EXISTS posts_fts_delete AFTER DELETE ON posts BEGIN {delete} END')
        if not {'posts_fts', *FTS_TRIGGERS} <= names:
            db.execute("INSERT INTO posts_fts(posts_fts) VALUES ('rebuild')")
        return True

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('PRAGMA synchronous=FULL')
            db.execute('PRAGMA temp_store=MEMORY')
            db.execute('PRAGMA cache_size=-65536')
            db.execute('PRAGMA busy_timeout=15000')
            with db:
                yield db
        finally:
            db.close()

    def query(self, sql, args=()):
        with self.connect() as db:
            return [dict(r) for r in db.execute(sql, args)]

    def execute(self, sql, args=()):
        with self.connect() as db:
            return db.execute(sql, args).rowcount

    def setting(self, key, default=None):
        rows = self.query('SELECT value FROM settings WHERE key=?', (key,))
        return json.loads(rows[0]['value']) if rows else default

    def set_setting(self, key, value):
        self.execute('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                     (key, json.dumps(value)))

    @staticmethod
    def _cooldown_until(db):
        values = []
        for row in db.execute("SELECT value FROM settings WHERE key IN ('x_rate_limit_until','x_shared_rate_limit_until')"):
            try:
                value = float(json.loads(row['value']))
            except (TypeError, ValueError, OverflowError):
                continue
            if value > 0 and math.isfinite(value):
                values.append(value)
        return max(values, default=0)

    @staticmethod
    def _cookie_revision(db):
        row = db.execute("SELECT value FROM settings WHERE key='x_cookie_revision'").fetchone()
        return int(json.loads(row['value'])) if row else 0

    def add_blogger(self, user, db):
        db.execute("INSERT OR IGNORE INTO bloggers(user,created,history_status) VALUES (?,?,'new')", (user, time.time()))

    @staticmethod
    def _history_baseline(db, user, created):
        baseline = max(0, int(created * 1000 - 1288834974657)) << 22
        latest = db.execute('SELECT id FROM posts WHERE user=? ORDER BY LENGTH(id) DESC,id DESC LIMIT 1', (user,)).fetchone()
        return str(min(baseline, int(latest['id'])) if latest else baseline)

    def backfill_blogger(self, user, channel='posts', db=None):
        if not re.fullmatch(r'@?[A-Za-z0-9_]{1,15}', user):
            raise ValueError('请输入有效的 X 博主账号')
        user = target(user)['user']
        if channel not in PROFILE_CHANNELS:
            raise ValueError('无效的补采频道')
        if db is None:
            with self.connect() as connection:
                connection.execute('BEGIN IMMEDIATE')
                return self.backfill_blogger(user, channel, connection)
        mode, suffix = PROFILE_CHANNELS[channel]
        url = f'https://x.com/{user}/{suffix}'
        existing = db.execute("""SELECT * FROM tasks WHERE url=? AND task_kind='profile_backfill'
                               AND status IN ('queued','running','retry','awaiting_confirmation')""",
                              (url,)).fetchone()
        if existing:
            return dict(existing), True
        self.add_blogger(user, db)
        now, identifier = time.time(), uuid.uuid4().hex
        db.execute("""INSERT INTO tasks(id,user,url,limit_count,source,next_run,created,task_kind,crawl_mode)
                      VALUES (?,?,?,0,'profile_backfill',?,?,'profile_backfill',?)""",
                   (identifier, user, url, now, now, mode))
        record_coverage(db, user, channel=channel, mode='backfill', state='queued')
        return dict(db.execute('SELECT * FROM tasks WHERE id=?', (identifier,)).fetchone()), False

    @staticmethod
    def _backfill_coverage(db, row, state, *, reason=''):
        if row['task_kind'] != 'profile_backfill':
            return
        channel = next(key for key, (mode, _) in PROFILE_CHANNELS.items() if mode == row['crawl_mode'])
        if state == 'ok':
            if not row['probe_complete']:
                state, reason = 'incomplete', 'traversal_unverified'
            else:
                segment = db.execute("""SELECT COUNT(*) AS post_count,
                                        MIN(CAST(strftime('%s',p.posted_at) AS INTEGER)) AS earliest_at,
                                        MAX(CAST(strftime('%s',p.posted_at) AS INTEGER)) AS latest_at FROM crawl_posts c
                                        JOIN posts p ON p.id=c.tweet_id WHERE c.task_id=? AND c.completed=1""",
                                     (row['id'],)).fetchone()
                record_coverage(db, row['user'], channel=channel, mode='backfill', stop_reason='traversal_complete',
                                **dict(segment))
                return
        record_coverage(db, row['user'], channel=channel, mode='backfill', state=state, stop_reason=reason)

    def submit(self, value, limit=0, source='website', db=None, *, repair_targets=()):
        if type(limit) is not int or not 0 <= limit <= 10000:
            raise ValueError('无效的下载范围')
        replies_user = replies_backfill_user(value)
        if replies_user:
            return self.backfill_blogger(replies_user, 'replies', db)
        parsed = target(value)
        if db is None:
            with self.connect() as connection:
                connection.execute('BEGIN IMMEDIATE')
                return self.submit(value, limit, source, connection, repair_targets=repair_targets)
        self.add_blogger(parsed['user'], db)
        blogger = db.execute('SELECT * FROM bloggers WHERE user=?', (parsed['user'],)).fetchone()
        history = db.execute("SELECT MIN(created) created FROM tasks WHERE user=? AND task_kind='history'", (parsed['user'],)).fetchone()['created']
        has_history = history is not None
        kind = 'single' if parsed['post_id'] else 'incremental' if blogger['history_status'] != 'new' or source in ('scheduled', 'update') and has_history else 'history'
        existing = db.execute("""SELECT * FROM tasks WHERE user=? AND post_id IS ?
                              AND (task_kind=? OR task_kind='legacy')
                              AND status IN ('queued','running','retry','awaiting_confirmation')""",
                              (parsed['user'], parsed['post_id'], kind)).fetchone()
        if parsed['post_id']:
            same_post = db.execute("""SELECT * FROM tasks WHERE post_id=? AND status IN ('queued','running','retry')
                AND (? OR source='maintenance_repair' OR EXISTS (
                    SELECT 1 FROM task_repair_targets WHERE task_id=tasks.id AND outcome IS NULL))
                ORDER BY status='running' DESC,created LIMIT 1""",
                (parsed['post_id'], source == 'maintenance_repair')).fetchone()
            existing = same_post or existing
        if existing:
            if existing['status'] in ('queued', 'retry') and source != existing['source'] and (
                    source == 'maintenance_repair' or source != 'scheduled' and existing['source'] == 'scheduled'):
                due = existing['next_run'] if source == 'maintenance_repair' else time.time()
                db.execute('UPDATE tasks SET source=?,next_run=? WHERE id=?', (source, due, existing['id']))
                existing = db.execute('SELECT * FROM tasks WHERE id=?', (existing['id'],)).fetchone()
            if repair_targets:
                self._attach_repair(db, existing, repair_targets)
            if parsed['post_id'] is None:
                self._queue_subscription_replies(parsed['user'], source, db)
            return dict(existing), True
        identifier, now = uuid.uuid4().hex, time.time()
        since_id = None
        if kind == 'history' and not blogger['high_water_id']:
            db.execute('UPDATE bloggers SET high_water_id=? WHERE user=?',
                       (self._history_baseline(db, parsed['user'], history if has_history else now), parsed['user']))
        if kind == 'incremental':
            latest = db.execute('SELECT id FROM posts WHERE user=? ORDER BY LENGTH(id) DESC,id DESC LIMIT 1', (parsed['user'],)).fetchone()
            since_id = blogger['high_water_id'] or (self._history_baseline(db, parsed['user'], history) if has_history else
                latest['id'] if latest else str(max(0, int((blogger['created'] * 1000 - 1288834974657))) << 22))
            # Partial downloads must not move the next task past unfinished tweets.
            db.execute('UPDATE bloggers SET high_water_id=COALESCE(high_water_id,?) WHERE user=?', (since_id, parsed['user']))
        db.execute('''INSERT INTO tasks(id,user,post_id,url,limit_count,source,next_run,created,task_kind,since_id)
                      VALUES (?,?,?,?,?,?,?,?,?,?)''',
                   (identifier, parsed['user'], parsed['post_id'], parsed['url'], limit, source, now, now, kind, since_id))
        task = db.execute('SELECT * FROM tasks WHERE id=?', (identifier,)).fetchone()
        if repair_targets:
            self._attach_repair(db, task, repair_targets)
        if parsed['post_id'] is None:
            self._queue_subscription_replies(parsed['user'], source, db)
        return dict(task), False

    def _queue_subscription_replies(self, user, source, db):
        # Only automatic refreshes and manual updates carry the optional replies backfill.
        if source not in ('scheduled', 'update'):
            return None
        row = db.execute('SELECT include_replies FROM subscriptions WHERE user=?', (user,)).fetchone()
        if not row or not row['include_replies']:
            return None
        return self.backfill_blogger(user, 'replies', db)

    @staticmethod
    def _attach_repair(db, task, targets):
        db.executemany("""INSERT INTO task_repair_targets(task_id,media_id,post_id,path,first_generation)
            VALUES (?,?,?,?,?) ON CONFLICT(task_id,media_id,path) DO UPDATE SET
            first_generation=excluded.first_generation,outcome=NULL WHERE task_repair_targets.outcome IS NOT NULL""",
            ((task['id'], row['id'], row['post_id'], row['path'], task['generation'] + 1) for row in targets))

    def subscribe(self, value, schedule='quarterly', include_replies=None):
        parsed = target(value)
        if parsed['post_id']:
            raise ValueError('订阅需要博主主页')
        due = next_update(schedule)
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute("""UPDATE bloggers SET history_status='new' WHERE user=? AND history_status='legacy'
                          AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE user=bloggers.user)""", (parsed['user'],))
            task, duplicate = self.submit(parsed['url'], 0, 'subscription', db)
            db.execute('''INSERT INTO subscriptions(user,enabled,limit_count,next_run,last_task,schedule,include_replies)
                          VALUES (?,?,?,?,?,?,?) ON CONFLICT(user) DO UPDATE SET enabled=excluded.enabled,
                          limit_count=0,next_run=excluded.next_run,last_task=excluded.last_task,schedule=excluded.schedule,
                          include_replies=CASE WHEN ? IS NULL THEN subscriptions.include_replies ELSE excluded.include_replies END''',
                       (parsed['user'], schedule != 'once', 0, due, task['id'], schedule,
                        0 if include_replies is None else int(include_replies), include_replies))
        return task, duplicate

    def edit_subscription(self, user, schedule=None, enabled=None, include_replies=None):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM subscriptions WHERE user=?', (user,)).fetchone()
            if not row:
                return 0
            current_schedule = row['schedule'] if schedule is None else schedule
            base_enabled = row['enabled'] if enabled is None else int(bool(enabled))
            new_enabled = 0 if current_schedule == 'once' else base_enabled
            due = row['next_run'] if schedule is None else next_update(current_schedule)
            if include_replies is None:
                return db.execute('''UPDATE subscriptions SET schedule=?,enabled=?,limit_count=0,next_run=?
                                     WHERE user=?''', (current_schedule, new_enabled, due, user)).rowcount
            return db.execute('''UPDATE subscriptions SET schedule=?,enabled=?,limit_count=0,next_run=?,
                                 include_replies=? WHERE user=?''',
                              (current_schedule, new_enabled, due, int(include_replies), user)).rowcount

    def bulk_subscriptions(self, action, users, schedule=None):
        affected = 0
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            for user in dict.fromkeys(users):
                sub = db.execute('SELECT * FROM subscriptions WHERE user=?', (user,)).fetchone()
                if not sub:
                    continue
                if action == 'pause' and sub['enabled']:
                    affected += db.execute('UPDATE subscriptions SET enabled=0 WHERE user=?', (user,)).rowcount
                elif action == 'resume' and not sub['enabled'] and sub['schedule'] != 'once':
                    due = next_update(sub['schedule'])
                    affected += db.execute('UPDATE subscriptions SET enabled=1,next_run=? WHERE user=?', (due, user)).rowcount
                elif action == 'schedule' and sub['schedule'] != schedule:
                    due = next_update(schedule)
                    affected += db.execute('UPDATE subscriptions SET schedule=?,enabled=?,limit_count=0,next_run=? WHERE user=?',
                                           (schedule, sub['enabled'] and schedule != 'once', due, user)).rowcount
                elif action == 'update_now':
                    before = db.execute('SELECT source FROM tasks WHERE id=?', (sub['last_task'],)).fetchone()
                    task, duplicate = self.submit(user, source='update', db=db)
                    if not duplicate or task['id'] != sub['last_task'] or (before and before['source'] != task['source']):
                        affected += db.execute('UPDATE subscriptions SET last_task=? WHERE user=?', (task['id'], user)).rowcount
                elif action == 'delete':
                    affected += db.execute('DELETE FROM subscriptions WHERE user=?', (user,)).rowcount
        return {'affected': affected, 'skipped': len(users) - affected}

    def schedule(self, timestamp=None, *, pool=None):
        now = time.time() if timestamp is None else timestamp
        if not in_update_window(now):
            return 0
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if self._cooldown_until(db) > now or pool is not None and pool.effective_cooldown_until(now, db=db) > now:
                return 0
            self._spread_overdue(db, now)
            dispatch = db.execute("SELECT value FROM settings WHERE key IN ('scheduled_dispatch_after','scheduled_claim_after')").fetchall()
            if any(json.loads(row['value']) > now for row in dispatch):
                return 0
            sub = db.execute("""SELECT s.* FROM subscriptions s JOIN bloggers b ON b.user=s.user
                                WHERE s.enabled=1 AND s.schedule!='once'
                                  AND (s.next_run<=? OR (b.suspend_check_at IS NOT NULL AND b.suspend_check_at<=?))
                                  AND (b.suspend_check_at IS NULL OR b.suspend_check_at<=?)
                                ORDER BY s.next_run,s.user LIMIT 1""", (now, now, now)).fetchone()
            if not sub:
                return 0
            task, duplicate = self.submit(sub['user'], 0, 'scheduled', db)
            if not duplicate:
                db.execute('UPDATE tasks SET next_run=?,created=? WHERE id=?', (now, now, task['id']))
            db.execute('UPDATE subscriptions SET next_run=?,last_task=? WHERE user=?',
                       (next_update(sub['schedule'], now), task['id'], sub['user']))
            db.execute("INSERT INTO settings VALUES ('scheduled_dispatch_after',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                       (json.dumps(now + random.randint(15, 30) * 60),))
            return int(not duplicate)

    def recover(self, timestamp=None):
        now = time.time() if timestamp is None else timestamp
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute("""UPDATE tasks SET status='queued', started=NULL, finished=NULL, error=NULL,
                          generation=generation+1,attempts=MAX(attempts-1,0),
                          next_run=CASE WHEN source='scheduled' THEN ? ELSE ? END WHERE status='running'""",
                       (next_work_window(now), now))
            self._spread_overdue(db, now)

    def _spread_overdue(self, db, now):
        midnight = datetime.fromtimestamp(now, LOCAL_TIME).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        suspended = '''NOT EXISTS (SELECT 1 FROM bloggers b WHERE b.user=%s.user
                       AND b.suspend_check_at IS NOT NULL AND b.suspend_check_at>?)'''
        rows = [('subscription', row['user']) for row in db.execute(
            "SELECT user FROM subscriptions WHERE enabled=1 AND schedule!='once' AND next_run<? AND " +
            suspended % 'subscriptions', (midnight, now))]
        rows += [('task', row['id']) for row in db.execute(
            "SELECT id FROM tasks WHERE source='scheduled' AND status IN ('queued','retry') AND next_run<? AND " +
            suspended % 'tasks', (midnight, now))]
        for (kind, identifier), due in spread_updates(rows, now, 3):
            if kind == 'subscription':
                db.execute('UPDATE subscriptions SET next_run=? WHERE user=?', (due, identifier))
            else:
                db.execute('UPDATE tasks SET next_run=? WHERE id=?', (due, identifier))

    def claim(self, lane=None, exclude_users=(), pool=None, timestamp=None):
        # Older callers pass the timestamp positionally.
        if isinstance(lane, (float, int)) and timestamp is None:
            lane, timestamp = None, lane
        if lane not in (None, 'fast', 'slow'):
            raise ValueError('无效的下载通道')
        now = time.time() if timestamp is None else timestamp
        # Manual submissions and user subscriptions must start on demand around the
        # clock. Only scheduled background refreshes are confined to the update
        # window, through the automatic_allowed filter below.
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if self._cooldown_until(db) > now:
                return None
            dispatch = db.execute("SELECT value FROM settings WHERE key='scheduled_claim_after'").fetchone()
            automatic_allowed = in_update_window(now) and (not dispatch or json.loads(dispatch['value']) <= now)
            filters = ["status IN ('queued','retry')", 'next_run<=?', 'cooldown_until<=?', "(source!='scheduled' OR ?)"]
            filters.append("""(post_id IS NULL OR NOT EXISTS
                (SELECT 1 FROM tasks r WHERE r.post_id=tasks.post_id AND r.status='running'))""")
            args = [now, now, automatic_allowed]
            priority = "CASE task_kind WHEN 'incremental' THEN 0 WHEN 'single' THEN 1 ELSE 2 END"
            if lane:
                filters.extend((f'({FAST_TASK_SQL})' if lane == 'fast' else f'NOT ({FAST_TASK_SQL})',
                                "NOT EXISTS (SELECT 1 FROM tasks r WHERE r.user=tasks.user AND r.status='running')"))
                if lane == 'fast':
                    priority = 'post_id IS NULL'
            if exclude_users:
                filters.append('user NOT IN (' + ','.join('?' for _ in exclude_users) + ')')
                args.extend(exclude_users)
            matches = db.execute('SELECT * FROM tasks WHERE ' + ' AND '.join(filters) +
                                 f' ORDER BY {priority},next_run,created' + (' LIMIT 1' if pool is None else ''), args)
            row = credentials = None
            available = {}
            blocked = None
            for candidate in matches:
                if pool is not None:
                    preferred = candidate['account_id'] or None
                    if preferred not in available:
                        available[preferred] = pool.select_account(preferred, now, db=db)
                    credentials, reason = available[preferred]
                    if credentials is None:
                        # Remember the first silently unservable task so it can carry a visible reason.
                        if blocked is None and not candidate['error']:
                            blocked = (candidate['id'], reason)
                        continue
                row = candidate
                break
            matches.close()
            if not row:
                if blocked is not None:
                    identifier, reason = blocked
                    db.execute("""UPDATE tasks SET status='retry',error=?
                                  WHERE id=? AND status IN ('queued','retry')""",
                               (blocked_message(reason), identifier))
                return None
            repair = db.execute('SELECT 1 FROM task_repair_targets WHERE task_id=? AND outcome IS NULL',
                                (row['id'],)).fetchone()
            if repair:
                if not db.execute("""SELECT 1 FROM task_repair_targets r
                       JOIN media m ON m.id=r.media_id AND m.path=r.path AND m.post_id=r.post_id
                       JOIN posts p ON p.id=r.post_id WHERE r.task_id=? AND r.outcome IS NULL""",
                                  (row['id'],)).fetchone():
                    db.execute("UPDATE tasks SET status='cancelled',finished=?,error='修复目标已不存在' WHERE id=?",
                               (now, row['id']))
                    return None
                db.execute("UPDATE tasks SET source='maintenance_repair' WHERE id=?", (row['id'],))
            db.execute("""UPDATE tasks SET status='running',attempts=attempts+1,generation=generation+1,started=?,
                          finished=NULL,error=NULL,account_id=? WHERE id=?""",
                       (now, credentials['account_id'] if credentials else row['account_id'], row['id']))
            if row['source'] == 'scheduled':
                db.execute("INSERT INTO settings VALUES ('scheduled_claim_after',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                           (json.dumps(now + random.randint(15, 30) * 60),))
            task = dict(db.execute('SELECT * FROM tasks WHERE id=?', (row['id'],)).fetchone())
            task['cookie_revision'] = self._cookie_revision(db)
            if credentials:
                task['_credentials'] = credentials
            return task

    def cancel(self, identifier):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute("""SELECT * FROM tasks WHERE id=?
                              AND status IN ('queued','running','retry','failed','awaiting_confirmation')""",
                             (identifier,)).fetchone()
            return self._cancel_task(db, row) if row else 0

    def _cancel_task(self, db, row):
        changed = db.execute("UPDATE tasks SET status='cancelled',finished=? WHERE id=?",
                             (time.time(), row['id'])).rowcount
        if changed:
            self._backfill_coverage(db, row, 'cancelled', reason='cancelled')
        return changed

    def confirm_history(self, identifier, choice):
        if choice not in ('all', 'recent300', 'skip'):
            raise ValueError('无效的历史抓取选择')
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute("SELECT * FROM tasks WHERE id=? AND status='awaiting_confirmation' AND task_kind='history'", (identifier,)).fetchone()
            if not row:
                raise ValueError('任务不存在或已不再等待确认')
            now = time.time()
            db.execute('''UPDATE tasks SET history_choice=?,status=?,next_run=?,finished=?,error=NULL
                          WHERE id=?''', (choice, 'cancelled' if choice == 'skip' else 'queued',
                                          max(now, row['cooldown_until']), now if choice == 'skip' else None, identifier))
            if choice == 'skip':
                db.execute("UPDATE bloggers SET history_status='skipped' WHERE user=?", (row['user'],))
            return dict(db.execute('SELECT * FROM tasks WHERE id=?', (identifier,)).fetchone())

    def retry(self, identifier):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute("SELECT * FROM tasks WHERE id=? AND status IN ('failed','cancelled','retry')", (identifier,)).fetchone()
            if not row:
                raise ValueError('只能重试失败、取消或等待重试的任务')
            if not self._retry_task(db, row):
                raise ValueError('该对象已有活动任务')

    def _retry_task(self, db, row):
        if row['task_kind'] == 'history' and row['history_choice'] == 'skip':
            return 0
        if db.execute("""SELECT 1 FROM tasks WHERE id!=? AND status IN ('queued','running','retry','awaiting_confirmation')
                       AND ((url=? AND (task_kind=? OR task_kind='legacy' OR ?='legacy'))
                         OR (post_id=? AND (source='maintenance_repair' OR ?='maintenance_repair')))""",
                      (row['id'], row['url'], row['task_kind'], row['task_kind'], row['post_id'], row['source'])).fetchone():
            return 0
        db.execute("""UPDATE task_repair_targets SET outcome=NULL,first_generation=?
                      WHERE task_id=? AND outcome!='replaced'""", (row['generation'] + 1, row['id']))
        status = 'awaiting_confirmation' if row['task_kind'] == 'history' and row['media_posts'] > 1000 and not row['history_choice'] else 'queued'
        changed = db.execute("""UPDATE tasks SET status=?,source=CASE WHEN source IN ('maintenance_repair','profile_backfill') THEN source ELSE 'website' END,
                            attempts=0,next_run=?,finished=NULL,
                            started=NULL,error=NULL WHERE id=?""", (status, max(time.time(), row['cooldown_until']), row['id'])).rowcount
        if changed:
            self._backfill_coverage(db, row, status)
        return changed

    def delete_task(self, identifier):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT status FROM tasks WHERE id=?', (identifier,)).fetchone()
            if not row:
                return 0
            if row['status'] not in ('succeeded', 'failed', 'cancelled'):
                raise ValueError('活动任务请先取消，再删除记录')
            db.execute('UPDATE subscriptions SET last_task=NULL WHERE last_task=?', (identifier,))
            return db.execute('DELETE FROM tasks WHERE id=?', (identifier,)).rowcount

    @staticmethod
    def _task_counts(db, where='', args=()):
        grouped = {row['status']: row['n'] for row in db.execute(
            'SELECT status,COUNT(*) n FROM tasks' + where + ' GROUP BY status', args)}
        return {name: sum(grouped.get(status, 0) for status in statuses) if statuses else sum(grouped.values())
                for name, statuses in TASK_FILTERS.items()}

    def list_tasks(self, task_filter='all', q='', limit=100, offset=0):
        query_where, query_args = task_selection('all', q)
        where, args = task_selection(task_filter, q)
        with self.connect() as db:
            db.execute('BEGIN')
            counts = self._task_counts(db, query_where, query_args)
            items = [public_task(row) for row in db.execute(TASK_LIST_SELECT + where + ' ORDER BY created DESC,id DESC LIMIT ? OFFSET ?',
                                                     [*args, max(1, min(limit, 200)), max(0, offset)])]
            return {'items': items, 'total': counts[task_filter], 'counts': counts,
                    'cooldown_until': self._cooldown_until(db)}

    def task_overview(self, limit=12):
        tiers = (
            (('running',), 'started DESC,created DESC'),
            (('awaiting_confirmation',), 'created DESC'),
            (('queued',), 'next_run ASC,created DESC'),
            (('retry',), 'next_run ASC,created DESC'),
            (('failed',), 'finished DESC,created DESC'),
            (('succeeded', 'cancelled'), 'COALESCE(finished,created) DESC'),
        )
        with self.connect() as db:
            db.execute('BEGIN')
            counts = self._task_counts(db)
            items = []
            # Status tiers are disjoint and task IDs are unique within this snapshot.
            for statuses, order in tiers:
                remaining = limit - len(items)
                if remaining <= 0:
                    break
                slots = ','.join('?' for _ in statuses)
                items.extend(public_task(row) for row in db.execute(
                    f'{TASK_LIST_SELECT} WHERE status IN ({slots}) ORDER BY {order},id DESC LIMIT ?',
                    (*statuses, remaining)))
            return {'counts': counts, 'cooldown_until': self._cooldown_until(db), 'items': items}

    def bulk_tasks(self, action, task_filter='all', q=''):
        if action not in ('cancel', 'retry', 'delete'):
            raise ValueError('无效的批量操作')
        where, args = task_selection(task_filter, q)
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            rows = db.execute('SELECT * FROM tasks' + where + ' ORDER BY created DESC,id DESC', args).fetchall()
            affected = 0
            for row in rows:
                if action == 'cancel' and row['status'] in (*ACTIVE, 'failed', 'awaiting_confirmation'):
                    affected += self._cancel_task(db, row)
                elif action == 'retry' and row['status'] in ('failed', 'cancelled', 'retry'):
                    affected += self._retry_task(db, row)
                elif action == 'delete' and row['status'] in ('succeeded', 'failed', 'cancelled'):
                    db.execute('UPDATE subscriptions SET last_task=NULL WHERE last_task=?', (row['id'],))
                    affected += db.execute('DELETE FROM tasks WHERE id=?', (row['id'],)).rowcount
            return {'affected': affected, 'skipped': len(rows) - affected, 'matched': len(rows)}

    def finish(self, task, result=None, error=None, retry_after=None, cooldown_scope='shared', *, pool=None,
               auth_reason=None, account_suspended=False):
        from .media_maintenance import complete_repair, prepare_repair

        verified = prepare_repair(self, task) if not error and task['source'] == 'maintenance_repair' else ()
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            now = time.time()
            credential = task.get('_credentials') if pool is not None else None
            limited = retry_after is not None
            cooldown_delay = max(1, retry_after) if limited else 0
            account_limit = limited and cooldown_scope != 'task'
            same_account = True
            # An observed account limit outlives the task lease, but not its credential revision.
            if credential:
                account, revision = credential['account_id'], credential['credential_revision']
                if account_limit:
                    same_account = pool.record_rate_limit(account, revision, cooldown_delay,
                                                          scope=cooldown_scope, now=now, db=db)
            elif limited:
                same_account = task.get('cookie_revision') == self._cookie_revision(db)
                if account_limit and same_account:
                    until = max(self._cooldown_until(db), now + cooldown_delay)
                    db.execute("INSERT INTO settings VALUES ('x_rate_limit_until',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                               (json.dumps(until),))
            if not db.execute("SELECT 1 FROM tasks WHERE id=? AND status='running' AND generation=?",
                              (task['id'], task['generation'])).fetchone():
                return
            if credential and not account_limit:
                if auth_reason:
                    pool.record_auth_failure(account, revision, auth_reason, auth_version=credential.get('auth_version'), db=db)
                elif not error:
                    pool.record_success(account, revision, auth_version=credential.get('auth_version'), db=db)
            repair_result = complete_repair(self, db, task, verified) if not error and task['source'] == 'maintenance_repair' else None
            repair_pending = db.execute('SELECT 1 FROM task_repair_targets WHERE task_id=? AND outcome IS NULL',
                                        (task['id'],)).fetchone()
            if error:
                if account_suspended and task['post_id'] is None:
                    check_at = now + SUSPENDED_RECHECK_SECONDS
                    message = SUSPENDED_TASK_MESSAGE % datetime.fromtimestamp(check_at, LOCAL_TIME).strftime('%Y-%m-%d')
                    db.execute('''UPDATE tasks SET status='failed',error=?,attempts=0,next_run=?,finished=?,
                                  cooldown_scope='',cooldown_reason='',cooldown_until=0
                                  WHERE id=? AND status='running' AND generation=?''',
                               (message, now, now, task['id'], task['generation']))
                    db.execute('''UPDATE bloggers SET suspended_at=COALESCE(suspended_at,?),suspend_check_at=?
                                  WHERE user=?''', (now, check_at, task['user']))
                    db.execute('UPDATE subscriptions SET next_run=? WHERE user=?', (check_at, task['user']))
                    db.execute("""UPDATE tasks SET status='cancelled',finished=?,error=?
                                  WHERE user=? AND id!=? AND source='scheduled'
                                    AND status IN ('queued','retry')""",
                               (now, SUSPENDED_MESSAGE, task['user'], task['id']))
                    self._backfill_coverage(db, task, 'failed', reason='account_suspended')
                    return
                account_wait = bool(credential and auth_reason)
                status = 'retry' if limited or account_wait or task['attempts'] < task['max_attempts'] else 'failed'
                delay = cooldown_delay if limited else 1 if account_wait else 30 * 2 ** (task['attempts'] - 1)
                if limited and not same_account:
                    delay, error = 1, 'X 登录设置已更新，使用新设置重试'
                keep_cooldown = limited and same_account
                due = now + delay
                if task['source'] == 'scheduled':
                    due = next_work_window(due)
                db.execute('''UPDATE tasks SET status=?,error=?,attempts=MAX(attempts-?,0),next_run=?,finished=?,
                              cooldown_scope=?,cooldown_reason=?,cooldown_until=?
                              WHERE id=? AND status='running' AND generation=? ''',
                           (status, error, int(limited or account_wait), due,
                            now, cooldown_scope if limited else '', error if limited else '',
                            now + delay if keep_cooldown else 0, task['id'], task['generation']))
                self._backfill_coverage(db, task, status, reason=(
                    'rate_limit' if limited else 'auth_failure' if auth_reason else 'download_error'))
                if repair_pending and task['source'] != 'maintenance_repair':
                    db.execute("""UPDATE tasks SET source='maintenance_repair',
                        status=CASE WHEN status='failed' THEN 'queued' ELSE status END,
                        attempts=CASE WHEN status='failed' THEN 0 ELSE attempts END WHERE id=?""", (task['id'],))
            else:
                posts, media = result or (0, 0)
                failed = repair_result and any(r['status'] != 'replaced' for r in repair_result)
                status = 'queued' if repair_pending else 'failed' if failed else 'succeeded'
                changed = db.execute("""UPDATE tasks SET status=?,new_posts=new_posts+?,new_media=new_media+?,
                              finished=?,error=?,repair_result=?,next_run=CASE WHEN ? THEN ? ELSE next_run END,
                              attempts=CASE WHEN ? THEN 0 ELSE attempts END,
                              source=CASE WHEN ? THEN 'maintenance_repair' ELSE source END
                              WHERE id=? AND status='running' AND generation=?""",
                           (status, posts, media, None if repair_pending else now,
                            '部分或全部目标媒体未通过修复核验' if failed and not repair_pending else None,
                            json.dumps(repair_result, ensure_ascii=False) if repair_result else None,
                            bool(repair_pending), now, bool(repair_pending), bool(repair_pending),
                            task['id'], task['generation'])).rowcount
                if changed and task['post_id'] is None:
                    if status == 'succeeded':
                        previous = db.execute('SELECT suspend_check_at FROM bloggers WHERE user=?',
                                              (task['user'],)).fetchone()
                        db.execute('UPDATE bloggers SET suspended_at=NULL,suspend_check_at=NULL WHERE user=?',
                                   (task['user'],))
                        # An early manual recheck that succeeds restores the original cadence immediately.
                        if previous and previous['suspend_check_at'] and previous['suspend_check_at'] > now:
                            sub = db.execute('SELECT schedule,enabled FROM subscriptions WHERE user=?',
                                             (task['user'],)).fetchone()
                            if sub and sub['enabled'] and sub['schedule'] != 'once':
                                db.execute('UPDATE subscriptions SET next_run=? WHERE user=?',
                                           (next_update(sub['schedule'], now), task['user']))
                    current = db.execute('SELECT * FROM tasks WHERE id=?', (task['id'],)).fetchone()
                    if current['task_kind'] == 'profile_backfill':
                        self._backfill_coverage(db, current, 'ok')
                        return
                    db.execute('UPDATE bloggers SET last_success_at=? WHERE user=?', (now, task['user']))
                    if current['task_kind'] == 'history':
                        db.execute('UPDATE bloggers SET history_status=? WHERE user=?',
                                   ('recent300' if current['history_choice'] == 'recent300' else 'complete', task['user']))
                        db.execute('UPDATE bloggers SET high_water_id=COALESCE(high_water_id,?) WHERE user=?',
                                   (self._history_baseline(db, task['user'], current['created']), task['user']))
                    newest = db.execute('SELECT tweet_id FROM crawl_posts WHERE task_id=? AND completed=1 ORDER BY LENGTH(tweet_id) DESC,tweet_id DESC LIMIT 1', (task['id'],)).fetchone() if current['task_kind'] != 'history' else None
                    if newest:
                        old = db.execute('SELECT high_water_id FROM bloggers WHERE user=?', (task['user'],)).fetchone()['high_water_id']
                        if old is None or int(newest['tweet_id']) > int(old):
                            db.execute('UPDATE bloggers SET high_water_id=? WHERE user=?', (newest['tweet_id'], task['user']))
