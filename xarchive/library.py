import json
import hashlib
import math
import os
import re
import sqlite3
import stat
import time
from collections import Counter
from datetime import date
from itertools import islice
from pathlib import Path
from contextlib import nullcontext
from typing import Literal

from .store import SEARCH_COLUMNS, target
from .avatars import avatar_url_ok
from .media_assets import decorate_media_item
from .profile_ledger import (attach_post_profiles, batch_blogger_profile_extra, build_post_view_conditions,
                             classify_post_metadata, upsert_post_profile)

KINDS = {'.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.webp': 'image',
         '.gif': 'image', '.avif': 'image', '.mp4': 'video', '.webm': 'video', '.mov': 'video'}
MEDIA_NAME = re.compile(r'([0-9]{1,25})_[0-9]+\.[A-Za-z0-9]+')
META_NAME = re.compile(r'(?:[A-Za-z0-9_]{1,50}_)?([0-9]{1,25})\.json')
TWEET_ID = re.compile(r'[0-9]{1,25}')
_BODY_RANK = {'unknown': 0, 'truncated': 1, 'complete': 2}
_BODY_REASON = {'unknown': 'body_missing', 'truncated': 'body_truncated', 'complete': ''}
_QUOTE_REASONS = {'quote_context_missing', 'quote_unavailable'}
_CONTINUATION = re.compile(r'(?:…|\.{3})(\s+https://t\.co/[A-Za-z0-9]+)?$')


def has_body_continuation(text):
    marker = _CONTINUATION.search(text.rstrip())
    return bool(marker and marker[1])


def _set_body_completeness(profile, completeness):
    profile['body_completeness'] = completeness
    if profile['missing_reason'] not in _QUOTE_REASONS:
        profile['missing_reason'] = _BODY_REASON[completeness]


def _merge_post_body(content, profile, previous):
    completeness = profile['body_completeness']
    trimmed = content.rstrip()
    marker = _CONTINUATION.search(trimmed)
    if marker and marker[1]:
        completeness = 'truncated'
    if previous:
        old_body, old_status = previous['content'], previous['body_completeness']
        if old_status not in _BODY_RANK:
            old_status = 'unknown'
        old_rank, new_rank = _BODY_RANK[old_status], _BODY_RANK[completeness]
        fragment = trimmed[:marker.start()].rstrip() if marker else trimmed
        old_fragment = _CONTINUATION.sub('', old_body.rstrip()).rstrip()
        if (old_rank > new_rank or (old_body and not content.strip())
                or (old_rank == new_rank < _BODY_RANK['complete'] and len(old_body) > len(content))
                or (old_rank >= new_rank and len(old_fragment) > len(fragment)
                    and (old_fragment.startswith(fragment) or (old_status == 'complete' and marker)))):
            content, completeness = old_body, old_status
    if completeness != profile['body_completeness']:
        _set_body_completeness(profile, completeness)
    return content


def file_has_data(path):
    try:
        info = path.stat()
    except (FileNotFoundError, NotADirectoryError):
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size > 0


def safe_file(store, relative, *, allow_empty=False):
    relative = str(relative)
    legacy = relative.startswith('@legacy/')
    root = store.legacy if legacy else store.downloads
    if root is None:
        raise ValueError('旧归档只读卷未挂载')
    path = (root / (relative[8:] if legacy else relative)).resolve()
    if not path.is_relative_to(root) or not (path.is_file() if allow_empty else file_has_data(path)):
        raise ValueError('归档文件不存在')
    return path


def index_folder(store, user, legacy=False, db=None, *, snapshot=None, guard=None, on_batch=None):
    root = store.legacy if legacy else store.downloads
    if root is None:
        raise ValueError('旧归档只读卷未挂载')
    folder = root / user
    prefix = '@legacy/' if legacy else ''
    if not folder.resolve().is_relative_to(root):
        raise ValueError('无效的归档目录')
    if legacy and not folder.is_dir():
        return 0, 0
    new_posts = new_media = 0
    previous, current, processed = snapshot or {}, {}, {}
    metadata, media = [], []
    path_prefix = prefix + user + '/'
    try:
        entries = os.scandir(folder)
    except (FileNotFoundError, NotADirectoryError):
        entries = None
    if entries is not None:
        with entries:
            for entry in entries:
                if (match := META_NAME.fullmatch(entry.name)):
                    group, kind = metadata, None
                else:
                    kind = KINDS.get(os.path.splitext(entry.name)[1].lower())
                    if not kind or not (match := MEDIA_NAME.fullmatch(entry.name)):
                        continue
                    group = media
                try:
                    info = entry.stat(follow_symlinks=False)
                    if entry.is_symlink():
                        info = safe_file(store, path_prefix + entry.name, allow_empty=True).stat()
                except (ValueError, FileNotFoundError, NotADirectoryError):
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                key = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                current[entry.name] = key
                group.append((entry.name, match[1], kind, key))
    def parsed_metadata():
        for filename, identifier, _, key in metadata:
            if previous.get(filename) == key:
                processed[filename] = key
                continue
            try:
                meta = safe_file(store, path_prefix + filename)
                data = json.loads(meta.read_text(encoding='utf-8'))
                if str(data['tweet_id']) != identifier:
                    raise ValueError()
                author = data.get('author') or data.get('user') or {}
                handle = target(author.get('name') or user)['user']
                name = str(author.get('nick') or handle)[:100]
                content = str(data.get('content') or '')[:100000]
                date = str(data.get('date') or '')[:100]
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                continue
            avatar = next((url for key in ('profile_image', 'profile_image_url_https', 'profile_image_url')
                           if avatar_url_ok(url := author.get(key))), '')
            profile = classify_post_metadata(data, fallback_text=content)
            declared = data.get('body_completeness')
            if profile['body_completeness'] == 'complete' and declared in ('unknown', 'truncated'):
                _set_body_completeness(profile, declared)
            yield filename, identifier, key, handle, name, content, date, avatar, profile

    imported = set()

    def write_posts(connection, batch):
        added = 0
        for filename, identifier, key, handle, name, content, date, avatar, profile in batch:
            store.add_blogger(handle, connection)
            connection.execute("UPDATE bloggers SET display_name=CASE WHEN display_name='' THEN ? ELSE display_name END WHERE user=?", (name, handle))
            if avatar_url_ok(avatar):
                connection.execute('UPDATE bloggers SET avatar_url=? WHERE user=?', (avatar, handle))
            exists = connection.execute('''SELECT posts.content, pp.body_completeness FROM posts
                LEFT JOIN main.post_profile pp ON pp.post_id=posts.id WHERE posts.id=?''', (identifier,)).fetchone()
            content = _merge_post_body(content, profile, exists)
            connection.execute('''INSERT INTO posts(id,user,display_name,content,posted_at,url,added)
                          VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                          user=excluded.user,display_name=excluded.display_name,
                          content=excluded.content,posted_at=excluded.posted_at,url=excluded.url
                          WHERE posts.user IS NOT excluded.user OR posts.display_name IS NOT excluded.display_name
                             OR posts.content IS NOT excluded.content OR posts.posted_at IS NOT excluded.posted_at
                             OR posts.url IS NOT excluded.url''',
                       (identifier, handle, name, content, date, f'https://x.com/{handle}/status/{identifier}', time.time()))
            upsert_post_profile(connection, identifier, profile)
            added += not bool(exists)
            imported.add(identifier)
            processed[filename] = key
        return added, 0

    def changed_media():
        for entry in media:
            filename, identifier, _, key = entry
            if previous.get(filename) == key and identifier not in imported:
                processed[filename] = key
            else:
                yield entry

    def write_media(connection, batch):
        added = 0
        for filename, identifier, kind, key in batch:
            relative, size = path_prefix + filename, key[2]
            inserted = size > 0 and connection.execute('''INSERT OR IGNORE INTO media(post_id,path,kind,size)
                        SELECT id,?,?,? FROM posts WHERE id=?''', (relative, kind, size, identifier)).rowcount
            sig = ('legacy:' if legacy else 'native:') + ':'.join(map(str, key))
            confirmed = inserted or connection.execute('''UPDATE media SET size=?,width=NULL,height=NULL,duration=NULL,
                orientation=NULL,file_sig=NULL,sha256=NULL,health='unknown',checked_at=NULL,probe_error=NULL,retry_after=NULL
                WHERE path=? AND post_id=? AND (size<>? OR (file_sig IS NOT NULL AND file_sig<>?))''',
                (size, relative, identifier, size, sig)).rowcount
            if snapshot is not None and (confirmed or connection.execute(
                    'SELECT 1 FROM media WHERE path=? AND post_id=?', (relative, identifier)).fetchone()):
                processed[filename] = key
            added += inserted
        return 0, added

    def write_missing(connection, batch):
        connection.executemany('UPDATE media SET size=0 WHERE path=? AND size>0', ((path,) for path in batch))
        return 0, 0

    def missing_paths():
        if previous:
            return (path_prefix + name for name in previous.keys() - current.keys() if MEDIA_NAME.fullmatch(name))
        sql = 'SELECT path FROM media WHERE path>=? AND path<? AND size>0'
        args = (path_prefix, path_prefix[:-1] + '0')
        rows = store.query(sql, args) if db is None else db.execute(sql, args)
        return (row['path'] for row in rows if MEDIA_NAME.fullmatch(row['path'][len(path_prefix):])
                and row['path'][len(path_prefix):] not in current)

    def apply_batches(entries, write):
        nonlocal new_posts, new_media
        while batch := list(islice(entries, 64)):
            with (store.connect() if db is None else nullcontext(db)) as connection:
                if db is None:
                    connection.execute('BEGIN IMMEDIATE')
                if guard is not None and not guard(connection):
                    return False
                posts, files = write(connection, batch)
                if on_batch is not None:
                    on_batch(connection, posts, files)
            new_posts += posts
            new_media += files
        return True

    if not (apply_batches(parsed_metadata(), write_posts) and apply_batches(changed_media(), write_media)
            and apply_batches(missing_paths(), write_missing)):
        return new_posts, new_media
    if snapshot is not None:
        snapshot.clear()
        snapshot.update(processed)
    return new_posts, new_media


def search_terms(q):
    return dict.fromkeys(q.strip()[:200].lower().split())


def fts_phrase(term):
    return '"' + term.replace('"', '""') + '"'


def use_fts(store, term):
    return store.fts_enabled and len(term) >= 3 and '\0' not in term


def literal_match(column, term):
    return 'instr(' + (column if term == term.upper() else f'lower({column})') + ',?)>0'


def blogger_match(store, term, *, note=False):
    handle = term.removeprefix('@') or term
    tests = [literal_match('b.user', handle), literal_match('b.display_name', term)]
    args = [handle, term]
    if note:
        tests.append(literal_match('b.note', term))
        args.append(term)
    if use_fts(store, term):
        tests.append('''b.user IN (SELECT h.user FROM posts_fts JOIN posts h ON h.rowid=posts_fts.rowid
                                   WHERE posts_fts MATCH ?)''')
        args.append('display_name : ' + fts_phrase(term))
    else:
        tests.append('b.user IN (SELECT DISTINCT user FROM posts INDEXED BY posts_historical_names WHERE ' +
                     literal_match('display_name', term) + ')')
        args.append(term)
    return '(' + ' OR '.join(tests) + ')', args


BLOG_ORDERS = {
    'featured': 'featured DESC,created DESC,user', 'posts': 'post_count DESC,user',
    'media': 'media_count DESC,user', 'size': 'media_bytes DESC,user',
    'latest_post': 'last_post_at DESC,user', 'last_success': 'last_success_at DESC,user',
    'name': "COALESCE(NULLIF(display_name,''),user) COLLATE NOCASE,user",
    'next': 'CASE WHEN enabled=1 AND next_run>0 THEN 0 ELSE 1 END,next_run,user',
    'attention': 'needs_attention DESC,failed_tasks DESC,user',
}


def list_bloggers(store, q='', user='', featured=False, limit=None, offset=0, sort=None, health='all',
                  *, subscriptions=False):
    terms, user = search_terms(q), user.strip().removeprefix('@').lower()
    where, args = [], []
    for term in terms:
        condition, values = blogger_match(store, term, note=True)
        where.append(condition)
        args.extend(values)
    if user:
        where.append('b.user=?')
        args.append(user)
    if featured:
        where.append('b.featured=1')
    if subscriptions:
        where.append('s.user IS NOT NULL')
    if health in ('active', 'paused'):
        where.append('s.enabled=?')
        args.append(int(health == 'active'))
    clause = ' WHERE ' + ' AND '.join(where) if where else ''
    ordering = BLOG_ORDERS[sort] if sort else ('user' if subscriptions else BLOG_ORDERS['featured'])
    order_args = []
    if not sort and terms and not subscriptions:
        ordering = 'CASE WHEN user=? THEN 0 ELSE 1 END,' + ordering
        order_args.append(q.strip()[:200].lower().removeprefix('@'))
    materialized = 'MATERIALIZED ' if sqlite3.sqlite_version_info >= (3, 35) else ''
    # Tweet IDs sort by length first; encode that prefix so MAX selects the same latest post in one pass.
    sql = f'''WITH selected AS {materialized}(
                SELECT b.*,COALESCE(s.enabled,0) subscribed,COALESCE(s.enabled,0) enabled,
                       s.schedule,s.next_run,s.interval_minutes,s.limit_count,s.last_task,s.include_replies
                FROM bloggers b LEFT JOIN subscriptions s ON s.user=b.user{clause}
              ), post_stats AS (
                SELECT p.user,COUNT(*) post_count,SUM(p.favorite=1) favorite_count,
                       MAX(char(length(p.id)+32)||p.id) latest
                FROM selected b JOIN posts p INDEXED BY posts_user_timeline ON p.user=b.user GROUP BY p.user
              ), media_stats AS (
                SELECT p.user,COUNT(*) media_count,SUM(m.size) media_bytes
                FROM selected b JOIN posts p INDEXED BY posts_user_timeline ON p.user=b.user
                JOIN media m ON m.post_id=p.id AND m.size>0 GROUP BY p.user
              ), ranked_tasks AS (
                SELECT t.id,t.user,t.status,t.error,t.source,t.next_run,t.created,
                       ROW_NUMBER() OVER (PARTITION BY t.user ORDER BY t.created DESC,t.id DESC) recent,
                       SUM(t.status='failed') OVER (PARTITION BY t.user) failed_tasks
                FROM selected b JOIN tasks t ON t.user=b.user AND t.post_id IS NULL
              ), active_tasks AS (
                SELECT *,ROW_NUMBER() OVER (PARTITION BY user ORDER BY
                         CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'retry' THEN 2 ELSE 3 END,
                         created,id) priority
                FROM ranked_tasks WHERE status IN ('queued','running','retry','awaiting_confirmation')
              ), results AS (
                SELECT b.*,COALESCE(p.post_count,0) post_count,COALESCE(p.favorite_count,0) favorite_count,
                       COALESCE(m.media_count,0) media_count,COALESCE(m.media_bytes,0) media_bytes,
                       latest.posted_at last_post_at,COALESCE(r.failed_tasks,0) failed_tasks,
                       r.status latest_task_status,r.error latest_task_error,
                       COALESCE(r.status IN ('failed','retry','awaiting_confirmation'),0) needs_attention,
                       a.id active_id,a.status active_status,a.next_run active_next_run,a.source active_source,a.error active_error
                FROM selected b LEFT JOIN post_stats p ON p.user=b.user
                LEFT JOIN posts latest ON latest.id=substr(p.latest,2)
                LEFT JOIN media_stats m ON m.user=b.user
                LEFT JOIN ranked_tasks r ON r.user=b.user AND r.recent=1
                LEFT JOIN active_tasks a ON a.user=b.user AND a.priority=1
              )'''
    filter_health = ' WHERE needs_attention=1' if health == 'attention' else ''
    with store.connect() as db:
        db.execute('BEGIN')
        rows = [dict(row) for row in db.execute(
            sql + ' SELECT *,COUNT(*) OVER () row_total FROM results' + filter_health +
            ' ORDER BY ' + ordering + ' LIMIT ? OFFSET ?',
            [*args, *order_args, max(1, limit) if limit is not None else -1, max(0, offset)])]
        total = rows[0]['row_total'] if rows else (
            db.execute(sql + ' SELECT COUNT(*) FROM results' + filter_health, args).fetchone()[0] if offset else 0)
        extras = batch_blogger_profile_extra(db, [row['user'] for row in rows])
    for row in rows:
        row.pop('row_total')
        row.update(extras[row['user'].strip().removeprefix('@').lower()])
        row['include_replies'] = bool(row.get('include_replies'))
        if subscriptions:
            row['display_name'] = row['display_name'] or row['user']
        else:
            for key in ('interval_minutes', 'limit_count', 'last_task'):
                row.pop(key)
        active = {key: row.pop('active_' + key) for key in ('id', 'status', 'next_run', 'source', 'error')}
        row['active_task'] = active if active['id'] else None
    return {'items': rows, 'total': total}


def random_pivot(seed):
    return int.from_bytes(hashlib.blake2b(seed[:64].encode(), digest_size=8).digest(), 'big') >> 1


def filtered_random_page(db, clause, args, limit, offset, seed):
    # Filter once, then count and page the same small set of IDs, even past the last page.
    rows = db.execute('''WITH matched AS MATERIALIZED (
                          SELECT id,rand_key FROM posts''' + clause + '''
                        ), page AS MATERIALIZED (
                          SELECT id,rand_key,rand_key<? AS wrapped FROM matched
                          ORDER BY wrapped,rand_key,id LIMIT ? OFFSET ?
                        )
                        SELECT p.*,(SELECT COUNT(*) FROM matched) AS matched_total
                        FROM (SELECT 1) LEFT JOIN page ON 1 LEFT JOIN posts p ON p.id=page.id
                        ORDER BY page.wrapped,page.rand_key,page.id''',
                      [*args, random_pivot(seed), limit, offset]).fetchall()
    page = [dict(row) for row in rows if row['id'] is not None]
    for row in page:
        del row['matched_total']
    return rows[0]['matched_total'], page


def random_page(db, clause, args, limit, offset, seed, index):
    pivot = random_pivot(seed)
    source = ' FROM posts INDEXED BY ' + index + clause
    ordering = ' ORDER BY rand_key,id LIMIT ? OFFSET ?'
    first = db.execute('SELECT *' + source + ' AND rand_key>=?' + ordering,
                       [*args, pivot, limit, offset]).fetchall()
    if len(first) == limit:
        return first
    if first or not offset:
        offset = 0
    else:
        offset -= db.execute('SELECT COUNT(*)' + source + ' AND rand_key>=?', [*args, pivot]).fetchone()[0]
    return first + db.execute('SELECT *' + source + ' AND rand_key<?' + ordering,
                              [*args, pivot, limit - len(first), offset]).fetchall()


def tag_values(tags):
    return (value for part in tags.split(',') if (value := part.strip()))


def has_tag(tags, key):
    return any(tag.lower() == key for tag in tag_values(tags))


def list_posts(store, q='', user='', post='', favorite=False, tag='', kind='', limit=30, offset=0,
               order='timeline', seed='', snapshot=0, *, has_note=False, date_from='', date_to='',
               tags='', include_bloggers=True, orientation='', min_duration=None, max_duration=None, min_size=None,
               view='', include_replies=False, post_kinds='', tags_mode: Literal['any', 'all'] = 'any',
               collection_id: int | None = None):
    from .media_maintenance import build_media_filter

    q, user = q.strip()[:200], user.strip().removeprefix('@').lower()
    tag_keys = dict.fromkeys(value.lower() for value in tag_values(tags.replace('，', ',')))
    legacy_tag = tag.strip().lower()
    if legacy_tag:
        tag_keys.pop(legacy_tag, None)
    if len(tag_keys) + bool(legacy_tag) > 20:
        raise ValueError('最多筛选 20 个标签')
    if tags_mode not in ('any', 'all'):
        raise ValueError('标签模式只能为任一或全部')
    if view not in ('', 'all', 'profile', 'long_quote', 'images'):
        raise ValueError('无效的帖子视图')
    if collection_id is not None and (type(collection_id) is not int or not 1 <= collection_id <= 2**63-1):
        raise ValueError('无效的合集编号')
    where, args = [], []
    for term in search_terms(q):
        author, values = blogger_match(store, term)
        users = 'SELECT b.user FROM bloggers b WHERE ' + author
        handle = term.removeprefix('@') or term
        if use_fts(store, term) and len(handle) >= 3:
            phrase = fts_phrase(term)
            if handle != term:
                phrase += ' OR user : ' + fts_phrase(handle)
            where.append('''rowid IN (SELECT rowid FROM posts_fts WHERE posts_fts MATCH ?
                            UNION SELECT p.rowid FROM posts p WHERE p.user IN (''' + users + '))')
            args.extend([phrase, *values])
        else:
            checks = ' OR '.join(literal_match(column, handle if column == 'user' else term)
                                 for column in SEARCH_COLUMNS)
            where.append('(' + checks + ' OR user IN (' + users + '))')
            args.extend([handle if column == 'user' else term for column in SEARCH_COLUMNS] + values)
    for field, value in (('user', user), ('id', post)):
        if value:
            where.append(field + '=?')
            args.append(value)
    if favorite:
        where.append('favorite=1')
    if tags_mode == 'all' and (tag or tag_keys):
        where.append("tags<>'' AND has_all_selected_tags(posts.tags)")
    elif tag or tag_keys:
        checks = []
        if tag:
            checks.append('has_tag(tags,?)')
            args.append(legacy_tag)
        checks.extend("instr(',' || lower(posts.tags) || ',', ',' || lower(?) || ',') > 0" for _ in tag_keys)
        if tag_keys:
            # Only non-ASCII tag rows need a fallback for SQLite's ASCII-only lower().
            checks.append('(length(CAST(posts.tags AS BLOB))>length(posts.tags) AND has_selected_tag(posts.tags))')
        args.extend(tag_keys)
        where.append("tags<>'' AND (" + ' OR '.join(checks) + ')')
    media_clause, media_args = build_media_filter(kind, orientation, min_duration, max_duration, min_size)
    if media_clause:
        where.append(media_clause)
        args.extend(media_args)
    if has_note:
        where.append("note<>''")
    if date_from or date_to:
        where.append("substr(posted_at,1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'")
    for op, value in (('>=', date_from), ('<=', date_to)):
        if value:
            try:
                if not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
                    raise ValueError()
                date.fromisoformat(value)
            except ValueError:
                raise ValueError('日期需要有效的 YYYY-MM-DD 格式') from None
            where.append("substr(posted_at,1,10)" + op + '?')
            args.append(value)
    if date_from and date_to and date_from > date_to:
        raise ValueError('开始日期不能晚于结束日期')
    view_where, view_args = build_post_view_conditions(view=view, include_replies=include_replies,
                                                       post_kinds=post_kinds, collection_id=collection_id)
    where.extend(view_where)
    args.extend(view_args)
    where.append('added<=?')
    clause = ' WHERE ' + ' AND '.join(where) if where else ''
    limit, offset = max(1, min(limit, 100)), max(0, offset)
    with store.connect() as db:
        if tags_mode == 'all' and (tag or tag_keys):
            required_tags = set(tag_keys) | ({legacy_tag} if tag else set())
            db.create_function('has_all_selected_tags', 1,
                               lambda value: required_tags.issubset(label.lower() for label in tag_values(value)),
                               deterministic=True)
        if tag:
            db.create_function('has_tag', 2, has_tag, deterministic=True)
        if tag_keys:
            db.create_function('has_selected_tag', 1,
                               lambda value: any(label.lower() in tag_keys for label in tag_values(value)),
                               deterministic=True)
        db.execute('BEGIN')
        if not math.isfinite(snapshot) or snapshot <= 0:
            # Use the latest committed timestamp so an in-flight writer does not slip into later pages.
            latest = db.execute('SELECT MAX(added) FROM posts WHERE added<=?', (time.time(),)).fetchone()[0]
            snapshot = max(1e-9, latest or 0)
        args.append(snapshot)
        randomized = order == 'random' and not post
        if randomized and any((q, tag, tag_keys, media_clause, has_note, date_from, date_to, view_where)):
            total, rows = filtered_random_page(db, clause, args, limit, offset, seed)
        else:
            total = db.execute('SELECT COUNT(*) FROM posts' + clause, args).fetchone()[0]
            if offset >= total:
                page = []
            elif randomized:
                index = 'posts' + ('_user' if user else '') + ('_favorite' if favorite else '') + '_random'
                page = random_page(db, clause, args, limit, offset, seed, index)
            else:
                ordering = 'length(id),id' if order == 'oldest' else 'length(id) DESC,id DESC'
                page = db.execute('SELECT * FROM posts' + clause + ' ORDER BY ' + ordering + ' LIMIT ? OFFSET ?',
                                  [*args, limit, offset])
            rows = [dict(r) for r in page]
        rows = attach_post_profiles(db, rows)
        media = [dict(r) for r in db.execute(
            'SELECT id,post_id,path,kind,size,width,height,duration,orientation,file_sig FROM media WHERE post_id IN ('
            + ','.join('?' for _ in rows) + ') AND size>0 ORDER BY id',
            [r['id'] for r in rows])] if rows else []
    if rows:
        grouped = {}
        for item in media:
            item['url'] = '/api/v1/media/' + str(item['id'])
            grouped.setdefault(item['post_id'], []).append(decorate_media_item(item))
        for row in rows:
            row.pop('rand_key', None)
            row['media'] = grouped.get(row['id'], [])
    result = {'items': rows, 'total': total, 'snapshot': snapshot}
    if include_bloggers and (q or user):
        bloggers = list_bloggers(store, q=q, user=user, limit=20)
        result.update(bloggers=bloggers['items'], blogger_total=bloggers['total'])
    return result


def list_tags(store, favorite=False, user='', limit=100):
    where, args = ["tags<>''"], []
    if favorite:
        where.append('favorite=1')
    if user:
        where.append('user=?')
        args.append(user.strip().removeprefix('@').lower())
    counts, names = Counter(), {}
    with store.connect() as db:
        for (tags,) in db.execute('SELECT tags FROM posts WHERE ' + ' AND '.join(where), args):
            keys = set()
            for tag in tag_values(tags):
                key = tag.lower()
                names.setdefault(key, tag)
                keys.add(key)
            counts.update(keys)
    entries = sorted(counts.items(), key=lambda item: (-item[1], item[0]))[:limit]
    return {'items': [{'tag': names[key], 'count': count} for key, count in entries], 'total': len(counts)}


def storage_summary(store):
    with store.connect() as db:
        db.execute('BEGIN')
        totals = dict(db.execute('''SELECT COALESCE(SUM(size),0) total_bytes,COUNT(*) total_media,
                            COALESCE(SUM(CASE WHEN path GLOB '@legacy/*' THEN size ELSE 0 END),0) legacy_bytes,
                            COALESCE(SUM(path GLOB '@legacy/*'),0) legacy_media FROM media WHERE size>0''').fetchone())
        top = db.execute('''WITH post_stats AS (SELECT user,COUNT(*) post_count FROM posts GROUP BY user),
                            breakdown AS (
                                SELECT p.user,COUNT(*) media_count,SUM(m.size) media_bytes,
                                       SUM(CASE WHEN m.path GLOB '@legacy/*' THEN m.size ELSE 0 END) legacy_bytes
                                FROM media m JOIN posts p ON p.id=m.post_id WHERE m.size>0 GROUP BY p.user
                            )
                            SELECT a.user,COALESCE(NULLIF(b.display_name,''),a.user) display_name,
                                   p.post_count,a.media_count,a.media_bytes,a.legacy_bytes
                            FROM breakdown a JOIN post_stats p ON p.user=a.user LEFT JOIN bloggers b ON b.user=a.user
                            ORDER BY a.media_bytes DESC,a.user LIMIT 20''')
        return dict(totals, downloads_bytes=totals['total_bytes'] - totals['legacy_bytes'],
                    top_bloggers=[dict(r) for r in top])
