"""Keyset pagination over archived video attachments, not over posts."""

import base64
import hashlib
import json
import re
import uuid
from datetime import date

from .library import blogger_match, fts_phrase, literal_match, search_terms, tag_values, use_fts
from .media_assets import decorate_media_item
from .media_maintenance import SQLITE_MAX, build_media_filter
from .profile_ledger import build_post_view_conditions
from .store import SEARCH_COLUMNS


_VIDEO = "m.kind='video' AND m.size>0"
_FROM = ' FROM media m JOIN posts ON posts.id=m.post_id WHERE '
_PUBLISHED = 'COALESCE(julianday(posts.posted_at),0)'
_POST_KEY = f'({_PUBLISHED},length(posts.id),posts.id)'


def _json(value):
    return json.dumps(value, separators=(',', ':')).encode()


def _encode_cursor(fingerprint, seed, position):
    return base64.urlsafe_b64encode(_json([fingerprint, seed, position])).decode().rstrip('=')


def _decode_cursor(cursor, order):
    try:
        if not isinstance(cursor, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,4096}', cursor):
            raise ValueError
        fingerprint, seed, position = json.loads(base64.urlsafe_b64decode(cursor + '=' * (-len(cursor) % 4)))
        if (not isinstance(fingerprint, str) or not re.fullmatch(r'[0-9a-f]{64}', fingerprint)
                or not isinstance(seed, str) or len(seed) > 256 or not isinstance(position, list)
                or len(position) != (2 if order == 'random' else 3)
                or type(position[-1]) is not int or not 1 <= position[-1] <= SQLITE_MAX):
            raise ValueError
        if order == 'random':
            if not seed or not isinstance(position[0], str) or not re.fullmatch(r'[0-9a-f]{32}', position[0]):
                raise ValueError
        elif (type(position[0]) not in (int, float) or not 0 <= position[0] <= 5373484.5
              or not isinstance(position[1], str) or not 1 <= len(position[1]) <= 25):
            raise ValueError
        return fingerprint, seed, position
    except (ValueError, TypeError, RecursionError):
        raise ValueError('无效的视频分页游标，请重新加载') from None


def _search_conditions(store, terms):
    where, args = [], []
    for term in terms:
        author, values = blogger_match(store, term)
        users = 'SELECT b.user FROM bloggers b WHERE ' + author
        handle = term.removeprefix('@') or term
        if use_fts(store, term) and len(handle) >= 3:
            phrase = fts_phrase(term)
            if handle != term:
                phrase += ' OR user : ' + fts_phrase(handle)
            where.append('posts.rowid IN (SELECT rowid FROM posts_fts WHERE posts_fts MATCH ? '
                         'UNION SELECT h.rowid FROM posts h WHERE h.user IN (' + users + '))')
            args.extend([phrase, *values])
        else:
            checks = [literal_match('posts.' + column, handle if column == 'user' else term)
                      for column in SEARCH_COLUMNS]
            where.append('(' + ' OR '.join([*checks, 'posts.user IN (' + users + ')']) + ')')
            args.extend([handle if column == 'user' else term for column in SEARCH_COLUMNS] + values)
    return where, args


def list_video_feed(store, *, q='', user='', favorite=False, tag='', tags='', tags_mode='any',
                    has_note=False, date_from='', date_to='', orientation='', min_duration=None,
                    max_duration=None, min_size=None, collection_id=None, order='timeline',
                    seed='', cursor='', limit=24, view: str = '', include_replies: bool = False) -> dict:
    """Return one page of matching videos and a cursor bound to the normalized query."""
    if order not in ('timeline', 'oldest', 'random'):
        raise ValueError('无效的视频排序')
    if tags_mode not in ('any', 'all'):
        raise ValueError('标签模式只能为任一或全部')
    if not isinstance(seed, str) or len(seed) > 256:
        raise ValueError('无效的视频随机种子')
    if collection_id is not None and (type(collection_id) is not int or not 1 <= collection_id <= SQLITE_MAX):
        raise ValueError('无效的合集编号')
    # Reuse the existing validation, but apply the filter to the selected attachment itself.
    build_media_filter('video', orientation, min_duration, max_duration, min_size)
    min_duration = None if min_duration is None else float(min_duration)
    max_duration = None if max_duration is None else float(max_duration)
    terms = sorted(search_terms(q))
    user = user.strip().removeprefix('@').lower()
    tag_keys = {key.lower() for key in tag_values(tags.replace('，', ','))}
    if tag.strip():
        tag_keys.add(tag.strip().lower())
    if len(tag_keys) > 20:
        raise ValueError('最多筛选 20 个标签')

    decoded = _decode_cursor(cursor, order) if cursor != '' else None
    if order == 'random' and not seed:
        seed = decoded[1] if decoded else uuid.uuid4().hex
    fingerprint = hashlib.sha256(_json([
        terms, user, bool(favorite), sorted(tag_keys), tags_mode, bool(has_note), date_from, date_to,
        orientation, min_duration, max_duration, min_size, collection_id, order, seed, view, bool(include_replies),
    ])).hexdigest()
    if decoded and decoded[:2] != (fingerprint, seed):
        raise ValueError('视频筛选已改变，分页游标已失效，请重新加载')

    where, args = _search_conditions(store, terms)
    where.insert(0, _VIDEO)
    view_where, view_args = build_post_view_conditions(view=view, include_replies=include_replies)
    where.extend(view_where)
    args.extend(view_args)
    for value, condition in (
        (user, 'posts.user=?'), (orientation, 'm.orientation=?'),
        (min_duration, 'm.duration>=?'), (max_duration, 'm.duration<=?'),
        (collection_id, 'EXISTS (SELECT 1 FROM collection_posts cp WHERE cp.post_id=posts.id AND cp.collection_id=?)'),
    ):
        if value is not None and value != '':
            where.append(condition)
            args.append(value)
    if min_size is not None:
        where.append('m.size>=?' if min_size <= SQLITE_MAX else '0')
        if min_size <= SQLITE_MAX:
            args.append(min_size)
    if favorite:
        where.append('posts.favorite=1')
    if has_note:
        where.append("posts.note<>''")
    if tag_keys:
        where.append("posts.tags<>'' AND video_tags_match(posts.tags)")
    if date_from or date_to:
        where.append("substr(posts.posted_at,1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'")
    for op, value in (('>=', date_from), ('<=', date_to)):
        if value:
            try:
                if not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
                    raise ValueError
                date.fromisoformat(value)
            except (ValueError, TypeError):
                raise ValueError('日期需要有效的 YYYY-MM-DD 格式') from None
            where.append(f'substr(posts.posted_at,1,10){op}?')
            args.append(value)
    if date_from and date_to and date_from > date_to:
        raise ValueError('开始日期不能晚于结束日期')
    base = _FROM + ' AND '.join(where)

    boundary, after = '', ()
    if order == 'random':
        sort_key = 'video_rank(m.id) AS rank'
        sort = 'rank,media_id'
        if decoded:
            boundary = ' AND (video_rank(m.id),m.id)>(?,?)'
            after = decoded[2]
    else:
        sort_key = _PUBLISHED + ' AS published_key'
        direction = 'DESC' if order == 'timeline' else 'ASC'
        sort = f'published_key {direction},length(post_id) {direction},post_id {direction},media_id ASC'
        if decoded:
            published, post_id, media_id = decoded[2]
            post_key = (published, len(post_id), post_id)
            op = '<' if order == 'timeline' else '>'
            boundary = f' AND ({_POST_KEY}{op}(?,?,?) OR ({_POST_KEY}=(?,?,?) AND m.id>?))'
            after = (*post_key, *post_key, media_id)

    limit = max(1, min(limit, 100))
    with store.connect() as db:
        db.execute('BEGIN')
        if collection_id is not None and not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collection_posts'"
        ).fetchone():
            raise ValueError('合集筛选尚未启用')
        if tag_keys:
            def matches(value):
                labels = {label.lower() for label in tag_values(value)}
                return tag_keys <= labels if tags_mode == 'all' else not tag_keys.isdisjoint(labels)

            db.create_function('video_tags_match', 1, matches, deterministic=True)
        if order == 'random':
            seeded = hashlib.blake2b(_json(seed), digest_size=16)

            def rank(media_id):
                digest = seeded.copy()
                digest.update(str(media_id).encode())
                return digest.hexdigest()

            db.create_function('video_rank', 1, rank, deterministic=True)
        total = db.execute('SELECT COUNT(*)' + base, args).fetchone()[0]
        rows = db.execute(
            f'''WITH page AS (
                  SELECT m.id AS media_id,m.post_id,m.path,m.kind,m.size,m.width,m.height,m.duration,m.orientation,m.file_sig,
                         posts.user,posts.display_name,posts.content AS text,posts.posted_at AS published_at,
                         posts.url AS source_url,posts.favorite,posts.note,posts.tags,{sort_key}
                  {base}{boundary} ORDER BY {sort} LIMIT ?
                )
                SELECT page.*,
                       COALESCE((SELECT pp.kind FROM main.post_profile pp WHERE pp.post_id=page.post_id),'unknown')
                           AS post_kind,
                       (SELECT COUNT(*) FROM media m WHERE m.post_id=page.post_id AND {_VIDEO} AND m.id<=page.media_id)
                           AS video_index,
                       (SELECT COUNT(*) FROM media m WHERE m.post_id=page.post_id AND {_VIDEO}) AS video_count
                FROM page ORDER BY {sort}''',
            (*args, *after, limit + 1),
        ).fetchall()

    items = []
    for row in rows[:limit]:
        media = decorate_media_item(dict(row, id=row['media_id']))
        items.append({
            **{key: media[key] for key in (
                'post_id', 'user', 'display_name', 'text', 'published_at', 'source_url', 'note', 'tags',
                'width', 'height', 'duration', 'size', 'video_index', 'video_count',
            )},
            'media_id': row['media_id'], 'url': f"/api/v1/media/{row['media_id']}", 'favorite': bool(row['favorite']),
            'poster_url': media.get('poster_url'), 'orientation': media['orientation'] or row['orientation'],
            'kind': row['post_kind'],
        })
    has_more = len(rows) > limit
    next_cursor = None
    if has_more:
        last = rows[limit - 1]
        position = [last['rank']] if order == 'random' else [last['published_key'], last['post_id']]
        next_cursor = _encode_cursor(fingerprint, seed, [*position, last['media_id']])
    return dict(items=items, next_cursor=next_cursor, has_more=has_more, total=total, seed=seed,
                query_fingerprint=fingerprint)
