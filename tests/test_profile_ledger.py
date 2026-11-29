import sqlite3
import unittest

from xarchive import profile_ledger


class ProfileLedgerTests(unittest.TestCase):
    def setUp(self):
        self.ledger = profile_ledger
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.execute('CREATE TABLE bloggers (user TEXT PRIMARY KEY, high_water_id TEXT)')
        self.db.execute("""CREATE TABLE posts (
            id TEXT PRIMARY KEY, user TEXT, posted_at TEXT DEFAULT '', favorite INTEGER DEFAULT 0
        )""")
        self.db.execute('CREATE TABLE media (post_id TEXT, kind TEXT, size INTEGER)')
        self.ledger.ensure_profile_schema(self.db)

    def add_post(self, post_id, user='alice', date='', favorite=0):
        self.db.execute('INSERT INTO posts VALUES (?, ?, ?, ?)', (post_id, user, date, favorite))

    def test_schema_migration_is_additive_repeatable_and_respects_outer_rollback(self):
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE posts (id TEXT PRIMARY KEY, favorite INTEGER)')
            db.execute("INSERT INTO posts VALUES ('1',1)")
            db.commit()
            db.execute("INSERT INTO posts VALUES ('2',0)")
            self.ledger.ensure_profile_schema(db)
            db.rollback()
            self.assertEqual(db.execute('SELECT * FROM posts').fetchall(), [('1', 1)])
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='post_profile'").fetchone())
            self.ledger.ensure_profile_schema(db)
            self.ledger.upsert_post_profile(db, '1', {'kind': 'original'})
            self.ledger.ensure_profile_schema(db)
            self.assertEqual(db.execute('SELECT kind FROM post_profile').fetchall(), [('original',)])
            indexes = {row[2] for index in db.execute('PRAGMA index_list(post_profile)')
                       for row in db.execute('SELECT * FROM pragma_index_info(?)', (index[1],))}
            self.assertTrue({'kind', 'author_id', 'is_long', 'has_quote'} <= indexes)

    def test_writes_cannot_hit_shadow_tables_or_an_attached_archive(self):
        self.db.execute("ATTACH DATABASE ':memory:' AS old_archive")
        self.db.execute('CREATE TABLE old_archive.post_profile AS SELECT * FROM main.post_profile')
        self.db.execute('CREATE TEMP TABLE post_profile AS SELECT * FROM main.post_profile')
        self.db.execute('CREATE UNIQUE INDEX temp.shadow_profile_id ON post_profile(post_id)')
        self.ledger.ensure_profile_schema(self.db)
        self.ledger.upsert_post_profile(self.db, '12', {'kind': 'original'})
        self.assertEqual(self.db.execute('SELECT post_id FROM main.post_profile').fetchall(), [('12',)])
        self.assertEqual(self.db.execute('SELECT * FROM temp.post_profile').fetchall(), [])
        self.assertEqual(self.db.execute('SELECT * FROM old_archive.post_profile').fetchall(), [])

    def test_structural_classification_for_normalized_metadata(self):
        classify = self.ledger.classify_post_metadata
        tweet = {'tweet_id': 12, 'content': '@friend 从正文不能认定回复',
                 'retweet_id': 0, 'quoted_id': 0, 'quote_id': 99, 'reply_id': 0,
                 'author': {'id': 5, 'name': 'Alice', 'nick': '爱丽丝', 'description': '简介'},
                 'user': {'id': 9, 'name': 'timeline_owner'}}
        cases = (
            ({}, 'original', 0, 0, ''),
            ({'content': '长' * 281}, 'long', 1, 0, ''),
            ({'quoted_id': 20}, 'quote', 0, 1, ''),
            ({'reply_id': 21}, 'reply', 0, 0, '21'),
            ({'retweet_id': 22, 'quoted_id': 20, 'content': 'RT @alice: copied'}, 'repost', 0, 0, ''),
            ({'retweet_id': 22, 'quoted_id': 20, 'content': '我的引用评论'}, 'quote', 0, 1, ''),
        )
        for fields, kind, is_long, has_quote, parent in cases:
            with self.subTest(kind=kind, fields=tuple(fields)):
                profile = classify({**tweet, **fields})
                self.assertEqual((profile['kind'], profile['is_long'], profile['has_quote'], profile['parent_id']),
                                 (kind, is_long, has_quote, parent))
        profile = classify(tweet)
        self.assertEqual(tuple(profile[k] for k in ('author_id', 'author_handle', 'display_name', 'bio')),
                         ('5', 'alice', '爱丽丝', '简介'))
        self.assertEqual(profile['body_completeness'], 'complete')
        self.assertEqual(classify({**tweet, 'content': 'https://example.com/' + 'x' * 300})['kind'], 'original')
        self.assertEqual(classify({**tweet, 'author': {}})['author_id'], '')

    def test_native_long_body_and_visible_quote_are_independent(self):
        profile = self.ledger.classify_post_metadata({
            'rest_id': '10',
            'legacy': {'full_text': '预览', 'quoted_status_id_str': '20', 'user_id_str': '5'},
            'note_tweet': {'note_tweet_results': {'result': {'text': '完整\n正文'}}},
            'core': {'user_results': {'result': {'rest_id': '5', 'core': {
                'screen_name': 'Alice', 'name': '爱丽丝'}, 'legacy': {'description': '我的档案'}}}},
            'quoted_status_result': {'result': {'__typename': 'TweetWithVisibilityResults', 'tweet': {
                'rest_id': '20', 'legacy': {'full_text': '被引用的原文'},
                'core': {'user_results': {'result': {'rest_id': '6', 'core': {
                    'screen_name': 'Bob', 'name': '鲍勃'}}}},
            }}},
        })
        self.assertEqual((profile['kind'], profile['is_long'], profile['has_quote']), ('quote', 1, 1))
        self.assertEqual((profile['author_id'], profile['author_handle'], profile['bio']), ('5', 'alice', '我的档案'))
        self.assertEqual(profile['quote_ref'], {'tweet_id': '20', 'user': 'bob', 'display_name': '鲍勃',
                                               'text': '被引用的原文', 'url': 'https://x.com/bob/status/20',
                                               'unavailable': False})
        self.assertEqual((profile['body_completeness'], profile['missing_reason']), ('complete', ''))

    def test_unavailable_quote_does_not_turn_the_authors_body_into_missing(self):
        classify = self.ledger.classify_post_metadata
        raw = {'legacy': {'id_str': '10', 'full_text': '自己的话', 'quoted_status_id_str': '20'}}
        missing = classify({**raw, 'quoted_status_result': {'result': {'__typename': 'TweetTombstone'}}})
        self.assertEqual((missing['kind'], missing['has_quote'], missing['body_completeness']), ('quote', 1, 'complete'))
        self.assertTrue(missing['quote_ref']['unavailable'])
        self.assertEqual(missing['quote_ref']['url'], 'https://x.com/i/web/status/20')
        self.assertEqual(missing['missing_reason'], 'quote_unavailable')
        only_id = classify(raw)
        self.assertFalse(only_id['quote_ref']['unavailable'])
        self.assertEqual(only_id['missing_reason'], 'quote_context_missing')
        flag = classify({'quote_unavailable': True, 'content': '自己的话'})
        self.assertEqual((flag['kind'], flag['quote_ref']['unavailable']), ('quote', True))

    def test_native_reply_and_repost_use_the_wrappers_identity(self):
        classify = self.ledger.classify_post_metadata
        reply = classify({'id_str': '10', 'full_text': '回复', 'in_reply_to_status_id_str': '9'})
        self.assertEqual((reply['kind'], reply['parent_id']), ('reply', '9'))
        rt = classify({
            'rest_id': '10', 'author': {'rest_id': '2', 'screen_name': 'original'},
            'core': {'user_results': {'result': {'rest_id': '1', 'core': {'screen_name': 'reposter'}}}},
            'legacy': {'user_id_str': '1', 'full_text': '搬过来的原帖正文',
                       'retweeted_status_result': {'result': {'rest_id': '8'}}},
            'note_tweet': {'note_tweet_results': {'result': {'text': '原作者长文'}}},
        })
        self.assertEqual((rt['kind'], rt['author_id'], rt['author_handle'], rt['is_long']), ('repost', '1', 'reposter', 0))
        self.assertEqual(classify({'retweet_id': 8, 'author': {'id': 2, 'name': 'original'},
                                   'user': {'id': 3, 'name': 'timeline_owner'}})['author_id'], '')
        self.assertEqual(classify({'tweet_id': 10, 'content': 'x', 'quote_id': 99})['kind'], 'unknown')

    def test_legacy_and_partial_bodies_are_not_claimed_complete(self):
        classify = self.ledger.classify_post_metadata
        old = classify({'id': '10', 'user': 'alice', 'content': '旧帖'}, fallback_text='旧帖')
        self.assertEqual((old['kind'], old['body_completeness']), ('unknown', 'unknown'))
        cap = classify({}, fallback_text='字' * 100_000)
        self.assertEqual((cap['kind'], cap['body_completeness']), ('unknown', 'truncated'))
        no_body = classify({'tweet_id': 10, 'retweet_id': 0, 'quoted_id': 0, 'reply_id': 0})
        self.assertEqual((no_body['kind'], no_body['body_completeness']), ('original', 'unknown'))
        empty = classify({'tweet_id': 10, 'retweet_id': 0, 'quoted_id': 0, 'reply_id': 0, 'content': ''})
        self.assertEqual(empty['body_completeness'], 'complete')
        article = classify({'article': {'article_results': {'result': {'preview_text': '正文预览'}}}})
        self.assertEqual((article['kind'], article['is_long'], article['body_completeness']), ('long', 1, 'truncated'))
        limited = classify({'id_str': '10', 'text': '正文片段', 'truncated': True})
        self.assertEqual(limited['body_completeness'], 'truncated')

    def test_sparse_sources_do_not_turn_into_verified_originals_or_full_bodies(self):
        classify = self.ledger.classify_post_metadata
        identity_only = classify({'legacy': {'id_str': '10'}})
        self.assertEqual((identity_only['kind'], identity_only['body_completeness']), ('unknown', 'unknown'))
        archived = classify({'content': '字' * 100_000})
        self.assertEqual(archived['body_completeness'], 'truncated')
        empty_note = classify({'note_tweet': {}})
        self.assertEqual((empty_note['kind'], empty_note['body_completeness']), ('long', 'unknown'))
        reply = classify({'in_reply_to_user_id_str': '12'})
        self.assertEqual(reply['kind'], 'reply')

    def test_profile_upsert_replay_keeps_known_metadata_and_alias_history(self):
        self.add_post('10')
        self.add_post('11', 'alice_new')
        classify = self.ledger.classify_post_metadata
        profile = classify({'author': {'id': 5, 'name': 'ALICE', 'nick': 'Alice', 'description': '旧简介'},
                            'quoted_status': {'id_str': '20', 'full_text': '引文', 'user': {'screen_name': 'bob'}},
                            'full_text': '原文', 'id_str': '10'})
        for at in (10, 10):
            self.ledger.upsert_post_profile(self.db, '10', profile, now=at)
        self.ledger.upsert_post_profile(self.db, '10', classify({}), now=12)
        self.ledger.upsert_post_profile(self.db, '10', classify({'quoted_id': 20}), now=13)
        self.ledger.upsert_post_profile(self.db, '11', {'author_id': '5', 'kind': 'original'},
                                        author_handle='@Alice_New', display_name='新昵称', bio='新简介', now=20)
        self.ledger.upsert_post_profile(self.db, '10', profile, now=7)
        items = self.ledger.attach_post_profiles(self.db, [{'id': '10'}, {'id': '34'}])
        self.assertEqual((items[0]['kind'], items[0]['author_id'], items[0]['quote_ref']['text'],
                          items[0]['body_completeness'], items[0]['missing_reason']),
                         ('quote', '5', '引文', 'complete', ''))
        self.assertEqual(items[1], {'id': '34', 'kind': 'unknown', 'is_long': 0, 'has_quote': 0,
                                     'author_id': '', 'parent_id': '', 'quote_ref': None,
                                     'body_completeness': 'unknown', 'missing_reason': ''})
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM post_profile').fetchone()[0], 2)
        self.assertEqual(self.db.execute("""SELECT first_seen,last_seen FROM author_aliases
                                            WHERE handle='alice'""").fetchone(), (7, 10))
        extra = self.ledger.get_blogger_profile_extra(self.db, '@ALICE_NEW')
        self.assertEqual((extra['author_id'], extra['bio'], extra['handle_aliases']),
                         ('5', '新简介', ['alice_new', 'alice']))
        self.ledger.upsert_post_profile(self.db, '35', {'author_id': '6'}, author_handle='alice', now=30)
        new_owner = self.ledger.get_blogger_profile_extra(self.db, 'alice')
        self.assertEqual((new_owner['author_id'], new_owner['handle_aliases']), ('6', ['alice']))

    def test_batched_extras_separate_unknown_archive_from_verified_segments(self):
        self.db.execute("INSERT INTO bloggers VALUES ('alice','keep-me')")
        self.add_post('1', date='2026-01-01')
        self.add_post('2', date='2026-01-02')
        self.add_post('3', date='2026-01-03')
        self.ledger.upsert_post_profile(self.db, '2', {'kind': 'unknown'})
        self.ledger.upsert_post_profile(self.db, '3', {'kind': 'original'})
        coverage = self.ledger.record_coverage
        for _ in range(2):
            coverage(self.db, '@Alice', channel='posts', mode='history', earliest_at=100,
                     latest_at=200, cursor='page-2', post_count=2, now=10)
        coverage(self.db, 'alice', channel='posts', mode='history', earliest_at=50,
                 latest_at=125, cursor='', post_count=3, now=20)
        coverage(self.db, 'alice', channel='posts', earliest_at=201, latest_at=205,
                 cursor='delta-2', post_count=1, now=21)
        coverage(self.db, 'alice', channel='media', strategy='smart', state='limited',
                 stop_reason='rate_limited', now=22)
        result = self.ledger.batch_blogger_profile_extra(self.db, ['Alice', 'nobody', '@alice'])
        self.assertEqual(set(result), {'alice', 'nobody'})
        facts = result['alice']['coverage']
        self.assertEqual(facts['legacy_archived'], {'post_count': 2, 'earliest_at': '2026-01-01',
                                                   'latest_at': '2026-01-02'})
        self.assertEqual([(s['mode'], s['earliest_at'], s['latest_at'], s['cursor'], s['post_count'])
                          for s in facts['verified_segments']],
                         [('history', 50, 200, '', 3), ('incremental', 201, 205, 'delta-2', 1)])
        self.assertEqual(facts['pending_segments'][0]['stop_reason'], 'rate_limited')
        self.assertEqual(result['nobody']['coverage']['verified_segments'], [])
        self.assertEqual(self.db.execute('SELECT high_water_id FROM bloggers').fetchone()[0], 'keep-me')

    def test_failed_observation_cannot_advance_verified_position(self):
        record = self.ledger.record_coverage
        record(self.db, 'alice', channel='replies', earliest_at=10, latest_at=20,
               cursor='safe', post_count=4, now=30)
        record(self.db, 'alice', channel='replies', earliest_at=1, latest_at=20, cursor='unsafe',
               post_count=6, state='partial', gap_note='半页中断', now=40)
        segment, = self.ledger.get_blogger_profile_extra(self.db, 'alice')['coverage']['verified_segments']
        self.assertEqual((segment['earliest_at'], segment['cursor'], segment['post_count'],
                          segment['last_success_at'], segment['state'], segment['gap_note']),
                         (10, 'safe', 4, 30, 'partial', '半页中断'))
        self.db.commit()
        record(self.db, 'alice', channel='replies', earliest_at=1, latest_at=30,
               post_count=6, now=50)
        self.db.rollback()
        segment, = self.ledger.get_blogger_profile_extra(self.db, 'alice')['coverage']['verified_segments']
        self.assertEqual((segment['earliest_at'], segment['last_success_at']), (10, 30))

    def test_sql_views_combine_before_paging_without_an_outer_join(self):
        for item, kind in (('1', None), ('2', 'original'), ('3', 'long'), ('4', 'quote'),
                           ('5', 'reply'), ('6', 'repost'), ('7', 'unknown')):
            self.add_post(item)
            if kind:
                self.ledger.upsert_post_profile(self.db, item, {'kind': kind, 'is_long': item == '5'})
        self.db.executemany('INSERT INTO media VALUES (?,?,?)',
                            [('1', 'image', 0), ('2', 'image', 3), ('2', 'image', 4),
                             ('2', 'video', 5), ('3', 'video', 10), ('4', 'image', 6)])
        collection = self.ledger.create_collection(self.db, '精选')
        self.ledger.update_collection_posts(self.db, collection['id'], add_ids=['1', '2', '4'])

        def matches(**filters):
            conditions, args = self.ledger.build_post_view_conditions(**filters)
            sql = 'SELECT posts.id FROM posts' + (' WHERE ' + ' AND '.join(conditions) if conditions else '')
            return [row[0] for row in self.db.execute(sql + ' ORDER BY posts.id', args)]

        self.assertEqual(matches(), ['1', '2', '3', '4', '5', '6', '7'])
        self.assertEqual(matches(view='profile'), ['1', '2', '3', '4', '7'])
        self.assertEqual(matches(view='profile', include_replies=True), ['1', '2', '3', '4', '5', '7'])
        self.assertEqual(matches(view='long_quote'), ['3', '4', '5'])
        self.assertEqual(matches(view='images'), ['2', '4'])
        self.assertEqual(matches(post_kinds='UNKNOWN, long,unknown'), ['1', '3', '7'])
        self.assertEqual(matches(view='images', post_kinds='quote', collection_id=collection['id']), ['4'])

    def test_collection_changes_are_idempotent_and_never_delete_posts_or_bookmarks(self):
        self.add_post('1', favorite=1)
        self.add_post('2')
        create = self.ledger.create_collection
        first = create(self.db, '  合集一  ')
        second = create(self.db, '合集二')
        with self.assertRaises(ValueError):
            create(self.db, '合集一')
        with self.assertRaises(ValueError):
            create(self.db, '   ')
        update = self.ledger.update_collection_posts
        for _ in range(2):
            update(self.db, first['id'], add_ids=['1', '1', '2', '不存在'])
        update(self.db, second['id'], add_ids=['1'])
        renamed = self.ledger.rename_collection(self.db, first['id'], '新名称')
        self.assertEqual((renamed['name'], renamed['post_count']), ('新名称', 2))
        update(self.db, first['id'], remove_ids=['2', '2'])
        self.assertEqual({item['name']: item['post_count'] for item in self.ledger.list_collections(self.db)},
                         {'新名称': 1, '合集二': 1})
        self.db.commit()
        self.db.execute('PRAGMA foreign_keys=OFF')
        self.assertTrue(self.ledger.delete_collection(self.db, first['id']))
        self.assertFalse(self.ledger.delete_collection(self.db, first['id']))
        self.assertEqual(self.db.execute('SELECT collection_id,post_id FROM collection_posts').fetchall(),
                         [(second['id'], '1')])
        self.assertEqual(self.db.execute('SELECT id,favorite FROM posts ORDER BY id').fetchall(),
                         [('1', 1), ('2', 0)])


if __name__ == '__main__':
    unittest.main()
