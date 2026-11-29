"""Run from the repository root: python -m tests.benchmark_phase1."""

import inspect
import json
import math
import sqlite3
import statistics
import tempfile
import time
from contextlib import contextmanager

from xarchive.library import has_tag, index_folder, list_bloggers, list_posts, random_pivot
from xarchive.store import Store

NARROW = dict(q='海边日落 旅行摄影', tag='照片', kind='video', has_note=True,
              date_from='2026-01-02', date_to='2026-01-02')


def samples(fn, runs=15):
    fn()
    results = []
    for _ in range(runs):
        start = time.perf_counter()
        fn()
        results.append((time.perf_counter() - start) * 1000)
    return {'median_ms': round(statistics.median(results), 2),
            'p95_ms': round(sorted(results)[math.ceil(0.95 * runs) - 1], 2)}


def seed_fixture(store):
    users = [f'account{n:03}' for n in range(420)]
    with store.connect() as db:
        db.executemany('INSERT INTO bloggers(user,display_name,created,featured) VALUES (?,?,?,?)',
                       [(u, f'档案作者 {n}', n, n % 21 == 0) for n, u in enumerate(users)])
        db.executemany('INSERT INTO subscriptions(user,schedule,next_run) VALUES (?, ?, ?)',
                       [(u, 'weekly', 2000 + n) for n, u in enumerate(users)])
        db.executemany('''INSERT INTO posts(id,user,display_name,content,posted_at,url,added,favorite,note,tags)
                          VALUES (?,?,?,?,'2026-01-02 10:00:00','url',0,?,?,?)''', (
            (str(10**18 + n), users[n % len(users)], f'档案作者 {n % len(users)}',
             ('海边日落 旅行摄影 ' if n % 125 == 0 else '海边记录 ' if n % 17 == 0 else '日常随记 ') +
             ('漫步记录，街头风景和生活片段。' * (5 + n % 12)), n % 13 == 0,
             '保存的记录' if n % 89 == 0 or n % 500 == 0 else '',
             '生活,照片' if n % 9 == 0 or n % 250 == 0 else '')
            for n in range(55000)))
        db.executemany("INSERT INTO media(post_id,path,kind,size) VALUES (?,?,?,?)", (
            (str(10**18 + n), ('@legacy/' if n % 4 == 0 else '') + f'{users[n % len(users)]}/{10**18+n}_1.jpg',
             'image' if n % 5 else 'video', 1000 + n)
            for n in range(55000)))
        db.executemany('''INSERT INTO tasks(id,user,url,limit_count,source,status,next_run,created,task_kind)
                          VALUES (?,?,'url',0,'website',?,0,?,'incremental')''',
                       [(f'job{n}', u, 'failed' if n % 7 == 0 else 'succeeded', n)
                        for n, u in enumerate(users * 4)])
        db.execute('ANALYZE')


def plans(store, narrow_args, cross_offset):
    connect, statements = store.connect, []

    @contextmanager
    def traced():
        with connect() as db:
            db.set_trace_callback(statements.append)
            yield db

    store.connect = traced
    try:
        list_posts(store, order='random', seed='phase-one', offset=270)
        list_posts(store, **narrow_args, offset=cross_offset)
        list_posts(store, q='海边日落 旅行摄影')
        list_posts(store, kind='image', user='account000', favorite=True)
        list_bloggers(store)
        store.list_tasks('done', q='@account000')
    finally:
        store.connect = connect
    readings = {}
    with connect() as db:
        db.create_function('has_tag', 2, has_tag, deterministic=True)
        selectors = {
            'random': lambda sql: 'SELECT * FROM posts INDEXED BY' in sql and 'kind=' not in sql,
            'narrow_random': lambda sql: 'rand_key' in sql and 'm.post_id=posts.id' in sql,
            'text': lambda sql: sql.startswith('SELECT COUNT(*) FROM posts WHERE rowid IN'),
            'media_lookup': lambda sql: sql.startswith('SELECT * FROM media WHERE post_id IN'),
            'bloggers': lambda sql: sql.startswith('WITH selected'),
            'tasks': lambda sql: 'FROM tasks t WHERE user=' in sql,
        }
        for label, select in selectors.items():
            statement = next((sql for sql in reversed(statements) if select(sql)), None)
            if statement:
                readings[label] = [r['detail'] for r in db.execute('EXPLAIN QUERY PLAN ' + statement)]
    return readings


def main():
    with tempfile.TemporaryDirectory(prefix='xarchive-phase1-') as directory:
        store = Store(directory)
        seed_fixture(store)
        random_args = {'order': 'random', 'seed': 'phase-one'}
        first = list_posts(store, **random_args)
        assert len(first['items']) == 30 and first['total'] == 55000
        assert list_posts(store, q='海边日落 旅行摄影')['total'] == 440 or not hasattr(store, 'fts_enabled')
        assert list_bloggers(store)['total'] == 420
        narrow_args = dict(random_args, **NARROW, snapshot=first['snapshot'])
        narrow = list_posts(store, **narrow_args, limit=100)
        assert narrow['total'] > 100
        last = list_posts(store, **narrow_args, offset=100, limit=100)
        expected = [row['id'] for row in narrow['items'] + last['items']]
        pivot = random_pivot(random_args['seed'])
        key_by_id = {row['id']: row['rand_key'] for row in store.query('SELECT id,rand_key FROM posts')}
        cross_offset = sum(key_by_id[id_] >= pivot for id_ in expected) - 5
        assert 0 <= cross_offset < len(expected) - 10
        cross_args = dict(narrow_args, offset=cross_offset, limit=10)
        assert [row['id'] for row in list_posts(store, **cross_args)['items']] == expected[cross_offset:cross_offset+10]
        measurements = {
            'random_page_1': samples(lambda: list_posts(store, **random_args)),
            'random_page_10': samples(lambda: list_posts(store, **random_args, offset=270, snapshot=first['snapshot'])),
            'narrow_random_page_1': samples(lambda: list_posts(store, **narrow_args)),
            'narrow_random_cross_pivot': samples(lambda: list_posts(store, **cross_args)),
            'chinese_and': samples(lambda: list_posts(store, q='海边日落 旅行摄影')),
            'chinese_single_character': samples(lambda: list_posts(store, q='海')),
            'bloggers_420': samples(lambda: list_bloggers(store)),
        }
        query_plans = plans(store, narrow_args, cross_offset) if hasattr(store, 'fts_enabled') else {}
        account = 'localfixture'
        folder = store.downloads / account
        folder.mkdir()
        for i in range(2000):
            (folder / f'{i}.json').write_text(json.dumps(
                {'tweet_id': i, 'author': {'name': account}, 'content': '本地归档测试'}), encoding='utf-8')
            (folder / f'{i}_1.jpg').write_bytes(b'gallery-fixture')
        options = {'snapshot': {}} if 'snapshot' in inspect.signature(index_folder).parameters else {}
        assert index_folder(store, account, **options) == (2000, 2000)
        measurements['unchanged_folder_2000'] = samples(lambda: index_folder(store, account, **options))
        assert store.query('PRAGMA quick_check') == [{'quick_check': 'ok'}]
        assert store.query('PRAGMA foreign_key_check') == []
        print(json.dumps({'sqlite': sqlite3.sqlite_version, 'measurements': measurements,
                          'query_plans': query_plans}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
