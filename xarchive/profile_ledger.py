"""Additive profile and collection storage on the caller's archive connection.

Initialize once alongside the base schema. Writers leave commit/rollback to
the caller, so a successful coverage update can share the page transaction.
"""

import json
import math
import re
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit


_KINDS = {'original', 'long', 'quote', 'reply', 'repost', 'unknown'}
_COMPLETENESS = {'complete', 'truncated', 'unknown'}
_CHANNELS = {'posts', 'media', 'replies'}
_PROFILE_DEFAULTS = {
    'kind': 'unknown', 'is_long': 0, 'has_quote': 0, 'author_id': '', 'parent_id': '',
    'quote_ref': None, 'body_completeness': 'unknown', 'missing_reason': '',
}
_ARCHIVE_BODY_LIMIT = 100_000
_CHUNK = 500
_URL = re.compile(r'https?://\S+')
# Qualify the main schema so a caller's TEMP tables or ATTACH cannot redirect writes.
_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS main.post_profile (
        post_id TEXT PRIMARY KEY, author_id TEXT DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'unknown', is_long INTEGER NOT NULL DEFAULT 0,
        has_quote INTEGER NOT NULL DEFAULT 0, parent_id TEXT DEFAULT '',
        quote_ref TEXT DEFAULT '', body_completeness TEXT NOT NULL DEFAULT 'unknown',
        missing_reason TEXT DEFAULT '', updated_at REAL NOT NULL DEFAULT 0
    )""",
    'CREATE INDEX IF NOT EXISTS main.post_profile_kind ON post_profile(kind)',
    'CREATE INDEX IF NOT EXISTS main.post_profile_author ON post_profile(author_id)',
    'CREATE INDEX IF NOT EXISTS main.post_profile_long ON post_profile(is_long) WHERE is_long=1',
    'CREATE INDEX IF NOT EXISTS main.post_profile_quote ON post_profile(has_quote) WHERE has_quote=1',
    """CREATE TABLE IF NOT EXISTS main.author_aliases (
        author_id TEXT NOT NULL, handle TEXT NOT NULL, display_name TEXT DEFAULT '',
        bio TEXT DEFAULT '', first_seen REAL NOT NULL, last_seen REAL NOT NULL,
        PRIMARY KEY(author_id,handle)
    )""",
    'CREATE INDEX IF NOT EXISTS main.author_aliases_handle ON author_aliases(handle,last_seen DESC,author_id)',
    """CREATE TABLE IF NOT EXISTS main.coverage_ledger (
        user TEXT NOT NULL, channel TEXT NOT NULL, strategy TEXT NOT NULL, mode TEXT NOT NULL,
        earliest_at REAL, latest_at REAL, cursor TEXT NOT NULL DEFAULT '', last_success_at REAL,
        state TEXT NOT NULL DEFAULT 'ok', stop_reason TEXT NOT NULL DEFAULT '',
        gap_note TEXT NOT NULL DEFAULT '', post_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(user,channel,strategy,mode)
    )""",
    """CREATE TABLE IF NOT EXISTS main.collections (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
        created REAL NOT NULL, updated REAL NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS main.collection_posts (
        collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, added_at REAL NOT NULL,
        PRIMARY KEY(collection_id,post_id)
    )""",
    'CREATE INDEX IF NOT EXISTS main.collection_posts_post ON collection_posts(post_id,collection_id)',
)


def ensure_profile_schema(db):
    """Install the five side tables without altering or backfilling archive rows."""
    # executescript() would implicitly commit the caller's pending transaction.
    for statement in _SCHEMA:
        db.execute(statement)


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _string(value):
    return value if isinstance(value, str) else ''


def _id(*values):
    for value in values:
        if isinstance(value, (str, int)) and not isinstance(value, bool):
            identifier = str(value).strip()
            if identifier and identifier != '0':
                return identifier
    return ''


def _handle(value):
    return _string(value).strip().removeprefix('@').lower()


def _unwrap(value):
    value = _mapping(value)
    value = _mapping(value['result']) if 'result' in value else value
    return _mapping(value['tweet']) if 'tweet' in value else value


def _author(data, *, repost=False):
    legacy = _mapping(data.get('legacy'))
    core = _mapping(data.get('core'))
    native = _unwrap(core.get('user_results'))
    # For flattened retweets gallery-dl supplies the original author's identity
    # and the timeline owner, neither of which proves the reposter's identity.
    author = native or ({} if repost else _mapping(data.get('author', data.get('user'))))
    author_core = _mapping(author.get('core'))
    author_legacy = _mapping(author.get('legacy'))
    screen_name = (author_core.get('screen_name') or author.get('screen_name')
                   or author_legacy.get('screen_name'))
    handle = screen_name or author.get('handle') or author.get('username') or author.get('name')
    display = (author_core.get('name') or author.get('nick') or author.get('display_name')
               or author_legacy.get('name') or (author.get('name') if screen_name else ''))
    return {
        'author_id': _id(legacy.get('user_id_str'), legacy.get('user_id'), data.get('author_id'),
                         data.get('user_id_str'), data.get('user_id'),
                         author.get('rest_id'), author.get('id_str'), author.get('id')),
        'author_handle': _handle(data.get('author_handle') or handle),
        'display_name': _string(data.get('display_name') or display),
        'bio': _string(data.get('bio') or author.get('bio') or author_legacy.get('description')
                       or author.get('description')),
    }


def _body(data):
    """Return source text (None if absent), explicit long and partial evidence."""
    legacy = _mapping(data.get('legacy'))
    note = data.get('note_tweet', legacy.get('note_tweet'))
    article = data.get('article', legacy.get('article'))
    has_note = isinstance(note, dict) or bool(note)
    has_article = isinstance(article, dict) or bool(article)
    if has_note:
        note_data = _mapping(note)
        inner = _unwrap(note_data.get('note_tweet_results')) or note_data
        if isinstance(inner.get('text'), str):
            return inner['text'], True, bool(inner.get('truncated'))
    if has_article:
        article_data = _mapping(article)
        inner = _unwrap(article_data.get('article_results')) or article_data
        for field in ('full_text', 'plain_text'):
            if isinstance(inner.get(field), str):
                return inner[field], True, bool(inner.get('truncated'))
        if isinstance(inner.get('preview_text'), str):
            return inner['preview_text'], True, True
    is_long = has_note or has_article
    truncated = bool(data.get('truncated') or legacy.get('truncated') or
                     data.get('body_completeness') == 'truncated' or is_long)
    for source, field in ((data, 'full_text'), (legacy, 'full_text'), (data, 'content'),
                          (data, 'text'), (legacy, 'text')):
        if isinstance(source.get(field), str):
            return source[field], is_long, truncated
    return None, is_long, truncated


def _quote_url(url, tweet_id, handle):
    if isinstance(url, str):
        try:
            parts = urlsplit(url)
            if (parts.scheme == 'https' and parts.netloc.lower() in
                    {'x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'}):
                return url
        except ValueError:
            pass
    if tweet_id.isascii() and tweet_id.isdigit():
        account = handle if re.fullmatch(r'[a-z0-9_]+', handle) else 'i/web'
        return f'https://x.com/{account}/status/{tweet_id}'
    return ''


def _quote(data, legacy):
    raw = (data.get('quote_ref') or data.get('quoted_status_result') or legacy.get('quoted_status_result')
           or data.get('quoted_status') or legacy.get('quoted_status') or data.get('quoted_tweet'))
    quote = _unwrap(raw)
    original = _mapping(quote.get('legacy'))
    permalink = _mapping(data.get('quoted_status_permalink') or legacy.get('quoted_status_permalink'))
    tweet_id = _id(data.get('quoted_id'), data.get('quoted_status_id_str'), data.get('quoted_status_id'),
                   legacy.get('quoted_status_id_str'), legacy.get('quoted_status_id'),
                   quote.get('tweet_id'), quote.get('rest_id'), quote.get('id_str'), quote.get('id'),
                   original.get('id_str'), original.get('id'))
    unavailable = bool(quote.get('unavailable') or data.get('quote_unavailable')
                       or data.get('quoted_status_unavailable') or legacy.get('quoted_status_unavailable')
                       or quote.get('__typename') in ('TweetUnavailable', 'TweetTombstone')
                       or _mapping(raw).get('__typename') in ('TweetUnavailable', 'TweetTombstone'))
    if not (tweet_id or raw or permalink or unavailable or data.get('is_quote_status') or legacy.get('is_quote_status')):
        return None, ''
    author = _author(quote) if not unavailable else {}
    user = author.get('author_handle') or ('' if unavailable else _handle(quote.get('user')))
    text, _, _ = _body(quote) if not unavailable else (None, False, False)
    url = _quote_url(quote.get('url') or permalink.get('expanded') or permalink.get('expanded_url'), tweet_id, user)
    reason = 'quote_unavailable' if unavailable else ('quote_context_missing' if text is None and not user else '')
    return dict(tweet_id=tweet_id, user=user, display_name=author.get('display_name', ''),
                text=text or '', url=url, unavailable=unavailable), reason


def classify_post_metadata(raw_meta: dict, *, fallback_text: str = '') -> dict:
    """Read native Tweet structure or gallery-dl's flattened Tweet dictionary.

    Text from an old archive alone never proves type or completeness.
    """
    data = _unwrap(raw_meta)
    legacy = _mapping(data.get('legacy'))
    parent = _id(data.get('reply_id'), data.get('in_reply_to_status_id_str'), data.get('in_reply_to_status_id'),
                 legacy.get('in_reply_to_status_id_str'), legacy.get('in_reply_to_status_id'))
    retweet = _unwrap(legacy.get('retweeted_status_result') or data.get('retweeted_status_result')
                      or data.get('retweeted_status'))
    is_retweet = bool(_id(data.get('retweet_id'), data.get('retweeted_status_id_str'),
                         data.get('retweeted_status_id'), legacy.get('retweeted_status_id_str'),
                         legacy.get('retweeted_status_id'), data.get('_retweet_id_str'),
                         retweet.get('rest_id'), retweet.get('id_str'), retweet.get('id')) or retweet)
    quote, quote_reason = _quote(data, legacy)
    body, long_source, partial = _body(data)
    # gallery-dl prefixes flattened retweets, while its native API may copy
    # the original author's body verbatim into the native repost wrapper.
    added_quote = bool(quote and body and body.strip() and not body.lstrip().startswith('RT @')
                       and not retweet and not data.get('_retweet_id_str'))
    repost = is_retweet and not added_quote
    flattened = bool(_id(data.get('tweet_id')) and {'retweet_id', 'quoted_id', 'reply_id'} <= data.keys())
    native_id = _id(data.get('rest_id'), data.get('id_str'), legacy.get('id_str'))
    native = bool(native_id and (data.get('__typename') == 'Tweet' or
                                {'full_text', 'text', 'entities', 'is_quote_status'} & (data.keys() | legacy.keys())))
    if repost:
        parent, quote, quote_reason = '', None, ''
    is_long = not repost and bool(long_source or data.get('is_long')
                                  or (body and (native or flattened or quote or parent)
                                      and len(_URL.sub('x' * 23, body)) > 280))
    if repost:
        kind = 'repost'
    elif parent or data.get('reply_to') or _id(data.get('in_reply_to_user_id_str'), data.get('in_reply_to_user_id'),
                                              legacy.get('in_reply_to_user_id_str'), legacy.get('in_reply_to_user_id')):
        kind = 'reply'
    elif quote:
        kind = 'quote'
    elif is_long:
        kind = 'long'
    else:
        kind = 'original' if native or flattened else 'unknown'

    archived_at_cap = len(fallback_text) == _ARCHIVE_BODY_LIMIT or (
        not long_source and body is not None and len(body) == _ARCHIVE_BODY_LIMIT)
    if archived_at_cap or (partial and body):
        completeness, reason = 'truncated', 'body_truncated'
    elif body is not None and kind != 'unknown' and not partial:
        completeness, reason = 'complete', ''
    else:
        completeness, reason = 'unknown', 'body_missing'
    return {
        **_author(data, repost=repost), 'kind': kind, 'parent_id': parent,
        'is_long': int(is_long), 'has_quote': int(quote is not None), 'quote_ref': quote,
        'body_completeness': completeness, 'missing_reason': quote_reason or reason,
    }


def _timestamp(value):
    if value is None:
        return None
    try:
        timestamp = float(value)
    except (TypeError, ValueError, OverflowError):
        if not isinstance(value, str):
            raise ValueError('时间必须是 Unix 秒或 ISO 日期') from None
        date = datetime.fromisoformat(value)
        timestamp = (date if date.tzinfo else date.replace(tzinfo=timezone.utc)).timestamp()
    if not math.isfinite(timestamp):
        raise ValueError('时间必须是有限值')
    return timestamp


def _now(value):
    return time.time() if value is None else _timestamp(value)


def _load_quote(value):
    if isinstance(value, str) and value:
        try:
            value = json.loads(value)
        except ValueError:
            return None
    return _mapping(value) or None


# An ID-only replay is not evidence that previously captured context vanished.
_KEEP_QUOTE = """(excluded.quote_ref='' OR
    (excluded.missing_reason='quote_context_missing' AND post_profile.quote_ref<>''
     AND post_profile.missing_reason<>'quote_context_missing'))"""
_QUOTE_REASONS = "('quote_context_missing','quote_unavailable')"


def upsert_post_profile(db, post_id, profile_data, *, author_handle='', display_name='', bio='', now=None):
    """Upsert by post ID and observe the stable author's normalized handle."""
    post_id = _id(post_id)
    if not post_id:
        raise ValueError('缺少帖子 ID')
    stamp = _now(now)
    kind = profile_data.get('kind', 'unknown')
    if kind not in _KINDS:
        kind = 'unknown'
    completeness = profile_data.get('body_completeness', 'unknown')
    if completeness not in _COMPLETENESS:
        completeness = 'unknown'
    author_id = _id(profile_data.get('author_id'))
    quote = _load_quote(profile_data.get('quote_ref'))
    db.execute(f"""INSERT INTO main.post_profile
        (post_id, author_id, kind, is_long, has_quote, parent_id, quote_ref,
         body_completeness, missing_reason, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(post_id) DO UPDATE SET
            author_id=COALESCE(NULLIF(excluded.author_id,''),post_profile.author_id),
            kind=CASE WHEN excluded.kind='unknown' OR
                          (excluded.kind='original' AND post_profile.kind<>'unknown')
                      THEN post_profile.kind ELSE excluded.kind END,
            is_long=MAX(post_profile.is_long,excluded.is_long),
            has_quote=MAX(post_profile.has_quote,excluded.has_quote),
            parent_id=COALESCE(NULLIF(excluded.parent_id,''),post_profile.parent_id),
            quote_ref=CASE WHEN {_KEEP_QUOTE} THEN post_profile.quote_ref ELSE excluded.quote_ref END,
            body_completeness=CASE WHEN excluded.body_completeness='unknown'
                              THEN post_profile.body_completeness ELSE excluded.body_completeness END,
            missing_reason=CASE
                WHEN {_KEEP_QUOTE} AND post_profile.missing_reason IN {_QUOTE_REASONS}
                    THEN post_profile.missing_reason
                WHEN NOT {_KEEP_QUOTE} AND excluded.missing_reason IN {_QUOTE_REASONS}
                    THEN excluded.missing_reason
                WHEN excluded.body_completeness='unknown' AND post_profile.body_completeness<>'unknown'
                    THEN CASE WHEN post_profile.missing_reason NOT IN {_QUOTE_REASONS}
                              THEN post_profile.missing_reason ELSE '' END
                WHEN excluded.missing_reason NOT IN {_QUOTE_REASONS} THEN excluded.missing_reason
                ELSE '' END,
            updated_at=excluded.updated_at
        WHERE excluded.updated_at>=post_profile.updated_at""",
        (post_id, author_id, kind, int(bool(profile_data.get('is_long') or kind == 'long')),
         int(bool(profile_data.get('has_quote') or quote or kind == 'quote')),
         _id(profile_data.get('parent_id')), json.dumps(quote, ensure_ascii=False, separators=(',', ':')) if quote else '',
         completeness, _string(profile_data.get('missing_reason')), stamp))

    handle = _handle(author_handle or profile_data.get('author_handle'))
    if author_id and handle:
        db.execute("""INSERT INTO main.author_aliases
            (author_id,handle,display_name,bio,first_seen,last_seen) VALUES (?,?,?,?,?,?)
            ON CONFLICT(author_id,handle) DO UPDATE SET
                display_name=CASE WHEN excluded.last_seen>=author_aliases.last_seen AND excluded.display_name<>''
                                  THEN excluded.display_name ELSE author_aliases.display_name END,
                bio=CASE WHEN excluded.last_seen>=author_aliases.last_seen AND excluded.bio<>''
                         THEN excluded.bio ELSE author_aliases.bio END,
                first_seen=MIN(author_aliases.first_seen,excluded.first_seen),
                last_seen=MAX(author_aliases.last_seen,excluded.last_seen)""",
            (author_id, handle, _string(display_name or profile_data.get('display_name')),
             _string(bio or profile_data.get('bio')), stamp, stamp))


def record_coverage(db, user, *, channel, strategy='full', mode='incremental', earliest_at=None,
                    latest_at=None, cursor='', state='ok', stop_reason='', gap_note='', post_count=0, now=None):
    """Record a page or interruption for one handle/channel/strategy/mode.

    Only state='ok' advances a completed page. Counts are cumulative distinct
    snapshots, not per-page deltas, so repeating a page never inflates them.
    Timestamps are stored as Unix seconds. A success with an empty cursor ends
    that traversal. Non-ok observations update state and reasons only.
    """
    user = _handle(user)
    if not user or channel not in _CHANNELS or not strategy or not mode or not state:
        raise ValueError('无效的覆盖账本维度或状态')
    stamp = _now(now)
    if state == 'ok':
        earliest_at, latest_at = _timestamp(earliest_at), _timestamp(latest_at)
        if earliest_at is not None and latest_at is not None and earliest_at > latest_at:
            raise ValueError('覆盖范围的起点晚于终点')
        success_at = stamp
        post_count = max(0, int(post_count))
    else:
        earliest_at, latest_at, cursor, success_at, post_count = None, None, '', None, 0
    db.execute("""INSERT INTO main.coverage_ledger
        (user,channel,strategy,mode,earliest_at,latest_at,cursor,last_success_at,state,stop_reason,gap_note,post_count)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(user,channel,strategy,mode) DO UPDATE SET
            earliest_at=COALESCE(MIN(coverage_ledger.earliest_at,excluded.earliest_at),
                                 coverage_ledger.earliest_at,excluded.earliest_at),
            latest_at=COALESCE(MAX(coverage_ledger.latest_at,excluded.latest_at),
                               coverage_ledger.latest_at,excluded.latest_at),
            cursor=CASE WHEN excluded.last_success_at IS NULL THEN coverage_ledger.cursor ELSE excluded.cursor END,
            last_success_at=COALESCE(excluded.last_success_at,coverage_ledger.last_success_at),
            state=excluded.state, stop_reason=excluded.stop_reason, gap_note=excluded.gap_note,
            post_count=MAX(coverage_ledger.post_count,excluded.post_count)
        WHERE coverage_ledger.last_success_at IS NULL OR ?>=coverage_ledger.last_success_at""",
        (user, channel, strategy, mode, earliest_at, latest_at, _string(cursor),
         success_at, state, _string(stop_reason), _string(gap_note), post_count, stamp))


def _chunks(values):
    for start in range(0, len(values), _CHUNK):
        yield values[start:start + _CHUNK]


def _params(values):
    return ','.join('?' for _ in values)


def _records(cursor):
    columns = [column[0] for column in cursor.description]
    return (dict(zip(columns, row)) for row in cursor)


def _select_in(db, statement, values):
    for chunk in _chunks(values):
        yield from _records(db.execute(statement.format(_params(chunk)), chunk))


def get_blogger_profile_extra(db, user) -> dict:
    """Read one normalized handle's profile and archive coverage."""
    handle = _handle(user)
    return batch_blogger_profile_extra(db, [handle])[handle]


def batch_blogger_profile_extra(db, users) -> dict:
    """Return extras by normalized handle, without reading old Media volumes."""
    handles = list(dict.fromkeys(_handle(user) for user in users))
    results = {
        user: dict(author_id='', bio='', handle_aliases=[],
                   coverage=dict(legacy_archived=dict(post_count=0, earliest_at=None, latest_at=None),
                                 verified_segments=[], pending_segments=[]))
        for user in handles
    }
    if not handles:
        return results
    owners = {}
    for row in _select_in(db, """SELECT handle,author_id FROM main.author_aliases WHERE handle IN ({})
                                  ORDER BY handle,last_seen DESC,author_id""", handles):
        owners.setdefault(row['handle'], row['author_id'])
    aliases, bios = {}, {}
    for row in _select_in(db, """SELECT author_id,handle,bio FROM main.author_aliases WHERE author_id IN ({})
                                  ORDER BY author_id,last_seen DESC,handle""", list(dict.fromkeys(owners.values()))):
        aliases.setdefault(row['author_id'], []).append(row['handle'])
        if row['bio']:
            bios.setdefault(row['author_id'], row['bio'])
    for handle, author_id in owners.items():
        results[handle].update(author_id=author_id, bio=bios.get(author_id, ''),
                               handle_aliases=list(aliases[author_id]))
    if db.execute("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='posts'").fetchone():
        for row in _select_in(db, """SELECT p.user,COUNT(*) AS post_count,
                                      MIN(NULLIF(p.posted_at,'')) AS earliest_at,
                                      MAX(NULLIF(p.posted_at,'')) AS latest_at
                                      FROM main.posts p LEFT JOIN main.post_profile pp ON pp.post_id=p.id
                                      WHERE p.user IN ({}) AND COALESCE(pp.kind,'unknown')='unknown'
                                      GROUP BY p.user""", handles):
            results[row.pop('user')]['coverage']['legacy_archived'] = row
    for row in _select_in(db, """SELECT * FROM main.coverage_ledger WHERE user IN ({})
                                  ORDER BY user,channel,strategy,mode""", handles):
        kind = 'pending_segments' if row['last_success_at'] is None else 'verified_segments'
        results[row.pop('user')]['coverage'][kind].append(row)
    return results


def build_post_view_conditions(*, view='', include_replies=False, post_kinds='', collection_id=None):
    """Build predicates and bind parameters for the existing FROM posts query."""
    clauses, params = [], []
    if view == 'profile':
        excluded = ['repost'] if include_replies else ['reply', 'repost']
        clauses.append(f"""NOT EXISTS (SELECT 1 FROM main.post_profile pp WHERE pp.post_id=posts.id
                             AND pp.kind IN ({_params(excluded)}))""")
        params.extend(excluded)
    elif view == 'long_quote':
        clauses.append("""EXISTS (SELECT 1 FROM main.post_profile pp WHERE pp.post_id=posts.id
                          AND (pp.is_long=1 OR pp.has_quote=1 OR pp.kind IN ('long','quote')))""")
    elif view == 'images':
        clauses.append("""EXISTS (SELECT 1 FROM main.media m WHERE m.post_id=posts.id
                          AND m.kind='image' AND m.size>0)""")
    kinds = list(dict.fromkeys(part.strip().lower() for part in (post_kinds or '').split(',') if part.strip()))
    if kinds:
        if not _KINDS.issuperset(kinds):
            raise ValueError('无效的帖子类型')
        clauses.append(f"""COALESCE((SELECT pp.kind FROM main.post_profile pp WHERE pp.post_id=posts.id),
                           'unknown') IN ({_params(kinds)})""")
        params.extend(kinds)
    if collection_id is not None:
        clauses.append('EXISTS (SELECT 1 FROM main.collection_posts cp WHERE cp.collection_id=? AND cp.post_id=posts.id)')
        params.append(collection_id)
    return clauses, params


def attach_post_profiles(db, items):
    """Enrich existing dicts in place and return the enriched list."""
    items = [item if isinstance(item, dict) else dict(item) for item in items]
    ids = [_id(item.get('id'), item.get('post_id')) for item in items]
    profiles = {}
    fields = ','.join(_PROFILE_DEFAULTS)
    for row in _select_in(db, f'SELECT post_id,{fields} FROM main.post_profile WHERE post_id IN ({{}})',
                          list(dict.fromkeys(filter(None, ids)))):
        post_id = row.pop('post_id')
        row['quote_ref'] = _load_quote(row['quote_ref'])
        profiles[post_id] = row
    for item, post_id in zip(items, ids):
        item.update(profiles.get(post_id, _PROFILE_DEFAULTS))
    return items


_COLLECTION_WITH_COUNT = """SELECT c.*,(SELECT COUNT(*) FROM main.collection_posts cp
                             WHERE cp.collection_id=c.id) AS post_count FROM main.collections c"""


def list_collections(db):
    """List collection summaries, with the most recently changed first."""
    return list(_records(db.execute(_COLLECTION_WITH_COUNT + ' ORDER BY c.updated DESC,c.id DESC')))


def _collection_name(value):
    name = _string(value).strip()
    if not name:
        raise ValueError('合集名称不能为空')
    return name


def _collection(db, collection_id):
    return next(_records(db.execute(_COLLECTION_WITH_COUNT + ' WHERE c.id=?', (collection_id,))), None)


def create_collection(db, name):
    """Create a collection and return its summary."""
    stamp = time.time()
    row = db.execute("""INSERT INTO main.collections (name,created,updated) VALUES (?,?,?)
                         ON CONFLICT(name) DO NOTHING""", (_collection_name(name), stamp, stamp))
    if not row.rowcount:
        raise ValueError('合集名称已存在')
    return _collection(db, row.lastrowid)


def rename_collection(db, collection_id, name):
    """Return the renamed summary, or None if the collection does not exist."""
    name = _collection_name(name)
    changed = db.execute("""UPDATE OR IGNORE main.collections SET name=?, updated=? WHERE id=? AND name<>?""",
                         (name, time.time(), collection_id, name)).rowcount
    result = _collection(db, collection_id)
    if not changed and result and result['name'] != name:
        raise ValueError('合集名称已存在')
    return result


def delete_collection(db, collection_id):
    """Delete only the collection and its links, even with foreign keys off."""
    db.execute('DELETE FROM main.collection_posts WHERE collection_id=?', (collection_id,))
    return bool(db.execute('DELETE FROM main.collections WHERE id=?', (collection_id,)).rowcount)


def _post_ids(values):
    if isinstance(values, str):
        values = (values,)
    return list(dict.fromkeys(identifier for value in values if (identifier := _id(value))))


def update_collection_posts(db, collection_id, *, add_ids=(), remove_ids=()):
    """Add existing posts and remove links, returning actual change counts.

    If an ID appears in both inputs, removal wins. Posts and bookmarks do not
    change. Unknown post IDs are skipped.
    """
    remove = _post_ids(remove_ids)
    removed_ids = set(remove)
    add = [post_id for post_id in _post_ids(add_ids) if post_id not in removed_ids]
    if not db.execute('UPDATE main.collections SET updated=updated WHERE id=?', (collection_id,)).rowcount:
        raise ValueError('合集不存在')
    added = removed = 0
    stamp = time.time()
    for ids in _chunks(add):
        added += db.execute(f"""INSERT INTO main.collection_posts(collection_id,post_id,added_at)
                                SELECT ?,id,? FROM main.posts WHERE id IN ({_params(ids)})
                                ON CONFLICT(collection_id,post_id) DO NOTHING""", (collection_id, stamp, *ids)).rowcount
    for ids in _chunks(remove):
        removed += db.execute(f'DELETE FROM main.collection_posts WHERE collection_id=? AND post_id IN ({_params(ids)})',
                              (collection_id, *ids)).rowcount
    if added or removed:
        db.execute('UPDATE main.collections SET updated=? WHERE id=?', (stamp, collection_id))
    return {'added': added, 'removed': removed}
