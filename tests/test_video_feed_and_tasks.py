import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from xarchive.store import Store, public_task
from xarchive.task_contracts import BulkSnapshotConflict, TaskBulkCoordinator, enrich_task_dto
from xarchive.video_feed import list_video_feed


class StoreTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        with patch.dict('os.environ', {'XARCHIVE_LEGACY_MEDIA': ''}):
            self.store = Store(temp.name)

    def post(self, identifier, published, *, user='alice', tags='', favorite=0, note=''):
        self.store.execute(
            'INSERT INTO posts(id,user,display_name,content,posted_at,url,favorite,note,tags,added) '
            'VALUES (?,?,?,?,?,?,?,?,?,0)',
            (identifier, user, 'Alice', '海边的猫 sailing', published,
             f'https://x.com/{user}/status/{identifier}', favorite, note, tags),
        )

    def media(self, post, kind='video', *, size=40, dimensions=(10, 5), duration=8, orientation='landscape'):
        with self.store.connect() as db:
            row = db.execute('SELECT COALESCE(MAX(id),0)+1 FROM media').fetchone()
            suffix = 'mp4' if kind == 'video' else 'jpg'
            return db.execute(
                'INSERT INTO media(post_id,path,kind,size,width,height,duration,orientation) VALUES (?,?,?,?,?,?,?,?)',
                (post, f'{post}/{row[0]}.{suffix}', kind, size, *dimensions, duration, orientation),
            ).lastrowid


class VideoFeedTest(StoreTest):
    def test_media_pagination_keeps_mixed_and_multiple_videos_in_order(self):
        self.post('9', '2026-11-27 10:00:00')
        self.post('10', '2026-11-27T10:00:00Z', favorite=1, note='笔记', tags='旅行')
        self.post('11', '2026-11-28 10:00:00')
        self.post('99', '2026-11-26 10:00:00')
        earlier_id = self.media('9')
        self.media('10', 'image')
        first_id, second_id = self.media('10'), self.media('10')
        self.media('10', size=0)
        latest_id = self.media('11')
        oldest_id = self.media('99')
        with patch('xarchive.media_assets._video_preview_available', return_value=True):
            first = list_video_feed(self.store, limit=2)
            second = list_video_feed(self.store, cursor=first['next_cursor'], limit=3)
        self.assertEqual([x['media_id'] for x in first['items']], [latest_id, first_id])
        self.assertEqual([x['media_id'] for x in second['items']], [second_id, earlier_id, oldest_id])
        self.assertEqual((first['total'], second['total']), (5, 5))
        self.assertEqual(first['query_fingerprint'], second['query_fingerprint'])
        self.assertTrue(first['has_more'])
        self.assertFalse(second['has_more'])
        self.assertIsNone(second['next_cursor'])
        first_video, second_video = first['items'][-1], second['items'][0]
        self.assertEqual([first_video['video_index'], second_video['video_index']], [1, 2])
        self.assertEqual([first_video['video_count'], second_video['video_count']], [2, 2])
        self.assertEqual(first_video['poster_url'], f'/api/v1/media/{first_id}/thumb')
        self.assertEqual(first_video['url'], f'/api/v1/media/{first_id}')
        self.assertEqual(first_video['text'], '海边的猫 sailing')
        self.assertEqual(first_video['published_at'], '2026-11-27T10:00:00Z')
        self.assertEqual(first_video['source_url'], 'https://x.com/alice/status/10')
        self.assertEqual(first_video['tags'], '旅行')
        oldest = list_video_feed(self.store, order='oldest')
        self.assertEqual([x['media_id'] for x in oldest['items']], [oldest_id, earlier_id, first_id, second_id, latest_id])

    def test_media_conditions_match_same_video_and_poster_never_uses_image(self):
        self.post('12', '2026-11-27', tags='旅行, 动物', favorite=1, note='记得看')
        self.post('13', '2026-11-27', tags='旅行', favorite=1, note='留档')
        self.media('12', 'image', size=200, dimensions=(5, 10), orientation='portrait')
        self.media('12', size=100, duration=18)
        self.media('12', size=20, duration=18, dimensions=(5, 10), orientation='portrait')
        self.media('12', size=90, duration=30, dimensions=(5, 10), orientation='portrait')
        good = self.media('13', size=90, duration=18, dimensions=(5, 10), orientation='portrait')
        filters = dict(orientation='portrait', min_duration=15, max_duration=20, min_size=80)
        with patch('xarchive.media_assets._video_preview_available', return_value=False):
            result = list_video_feed(self.store, q='sailing 海边', user='@Alice', favorite=True,
                                     has_note=True, date_from='2026-11-27', date_to='2026-11-27', **filters)
            self.assertEqual([item['media_id'] for item in result['items']], [good])
            self.assertIsNone(list_video_feed(self.store, tags='动物')['items'][0]['poster_url'])
        self.assertEqual(list_video_feed(self.store, tags='动物，旅行', tags_mode='all', **filters)['total'], 0)
        self.assertEqual(list_video_feed(self.store, tag='动物', tags='旅行', tags_mode='any', **filters)['total'], 1)

    def test_collection_filter_is_exact_and_never_falls_back_to_all(self):
        self.post('12', '2026-11-27')
        self.post('13', '2026-11-27')
        kept = self.media('12')
        self.media('13')
        self.store.execute('DROP TABLE collection_posts')
        with self.assertRaisesRegex(ValueError, '合集'):
            list_video_feed(self.store, collection_id=7)
        from xarchive.profile_ledger import ensure_profile_schema
        with self.store.connect() as db:
            ensure_profile_schema(db)
            db.execute("INSERT INTO collections VALUES (7,'收藏',0,0)")
            db.execute("INSERT INTO collection_posts VALUES (7,'12',0)")
        self.assertEqual([item['media_id'] for item in list_video_feed(self.store, collection_id=7)['items']], [kept])
        self.assertEqual(list_video_feed(self.store, collection_id=8)['total'], 0)

    def test_random_is_seeded_and_invalid_or_changed_cursor_is_rejected(self):
        self.post('12', '2026-11-27')
        wanted = {self.media('12') for _ in range(8)}
        with patch('xarchive.media_assets._video_preview_available', return_value=False):
            first = list_video_feed(self.store, order='random', limit=3)
            self.assertTrue(first['seed'])
            ids = [item['media_id'] for item in first['items']]
            page = first
            for _ in range(2):
                self.assertTrue(page['has_more'])
                page = list_video_feed(self.store, order='random', cursor=page['next_cursor'], limit=3)
                self.assertEqual(page['seed'], first['seed'])
                self.assertEqual(page['query_fingerprint'], first['query_fingerprint'])
                ids.extend(item['media_id'] for item in page['items'])
            self.assertFalse(page['has_more'])
            self.assertEqual(set(ids), wanted)
            self.assertEqual(len(ids), len(wanted))
            same = list_video_feed(self.store, order='random', seed=first['seed'])
            self.assertEqual(ids, [item['media_id'] for item in same['items']])
            for changed in ({'favorite': True}, {'seed': 'another'}, {'tags_mode': 'all'}):
                with self.subTest(changed=changed), self.assertRaisesRegex(ValueError, '游标'):
                    list_video_feed(self.store, order='random', cursor=first['next_cursor'], **changed)
            with self.assertRaisesRegex(ValueError, '游标'):
                list_video_feed(self.store, order='random', cursor='%%%')


class TaskDtoTest(unittest.TestCase):
    def test_seven_states_keep_public_fields_and_map_actions(self):
        states = {
            'queued': ('排队中', (True, False, False, False)),
            'running': ('下载中', (True, False, False, False)),
            'retry': ('待重试', (True, True, False, False)),
            'awaiting_confirmation': ('待确认', (True, False, False, True)),
            'succeeded': ('已完成', (False, False, True, False)),
            'failed': ('失败', (True, True, True, False)),
            'cancelled': ('已取消', (False, True, True, False)),
        }
        for status, (label, actions) in states.items():
            with self.subTest(status=status):
                task = dict(id='1', status=status, task_kind='history', next_run=100, source='website')
                dto = enrich_task_dto(task, now=10)
                self.assertEqual({key: dto[key] for key in task}, task)
                self.assertEqual(dto['status_label'], label)
                self.assertEqual(dto['actions'], dict(zip(('can_cancel', 'can_retry', 'can_delete', 'can_confirm'), actions)))
                public = public_task(task)
                self.assertEqual(set(public) - set(task), {'lane', 'status_label', 'actions', 'wait_reason', 'progress_summary'})
                self.assertEqual(public['status_label'], label)
                self.assertEqual(public['actions'], dto['actions'])
                self.assertNotIn('status_label', task)
        skipped = enrich_task_dto(dict(status='cancelled', task_kind='history', history_choice='skip'))
        self.assertFalse(skipped['actions']['can_retry'])

    def test_explains_cooldown_and_reports_actual_counts_without_fake_percent(self):
        task = dict(status='retry', cooldown_reason='请求过多', cooldown_until=25, next_run=90, source='scheduled',
                    scanned_posts=17, new_posts=2, new_media=3, media_complete=0, limit_count=300)
        for scope, label in (('task', '仅此任务'), ('shared', '共享凭据'), ('account', '账号')):
            with self.subTest(scope=scope):
                dto = enrich_task_dto(dict(task, cooldown_scope=scope), now=10)
                self.assertIn(label, dto['wait_reason'])
                self.assertIn('请求过多', dto['wait_reason'])
                self.assertIn('订阅', dto['wait_reason'])
                for part in ('17', '2', '3', '300', '未知'):
                    self.assertIn(part, dto['progress_summary'])
                self.assertNotIn('%', dto['progress_summary'])
        self.assertNotIn('请求过多', enrich_task_dto(task, now=50)['wait_reason'])
        self.assertIn('媒体', enrich_task_dto(dict(task, media_complete=1))['progress_summary'])


class TaskBulkTest(StoreTest):
    def task(self, identifier, status, *, user='alice', url=None, created=0, kind='single', **extra):
        data = dict(id=identifier, user=user, url=url or f'https://x.com/{user}/status/{identifier}',
                    limit_count=0, source='website', status=status, next_run=0, created=created, task_kind=kind, **extra)
        with self.store.connect() as db:
            db.execute('INSERT INTO tasks(' + ','.join(data) + ') VALUES (' + ','.join('?' for _ in data) + ')',
                       tuple(data.values()))

    def rows(self):
        return self.store.query('SELECT id,status,generation FROM tasks ORDER BY id')

    def test_selected_only_operates_on_explicit_deduplicated_ids(self):
        self.task('1', 'queued')
        self.task('2', 'running')
        self.task('3', 'failed')
        bulk = TaskBulkCoordinator()
        with self.assertRaises(ValueError):
            bulk.execute(self.store, action='cancel', scope='selected')
        result = bulk.execute(self.store, action='cancel', scope='selected', task_ids=['1', '1'], q='@nobody')
        self.assertEqual(result, dict(affected=1, skipped=0, matched=1, scope='selected', action='cancel'))
        preview = bulk.preview(self.store, action='cancel', scope='selected', task_ids=['2'])
        with self.assertRaises(BulkSnapshotConflict):
            bulk.execute(self.store, action='cancel', scope='selected', task_ids=['2', '3'],
                         snapshot_id=preview['snapshot_id'])
        bulk.execute(self.store, action='cancel', scope='selected', task_ids=['2'], snapshot_id=preview['snapshot_id'])
        self.assertEqual([row['status'] for row in self.rows()], ['cancelled', 'cancelled', 'failed'])

    def test_filtered_snapshot_detects_membership_status_and_generation_drift_without_writing(self):
        self.task('1', 'queued')
        self.task('2', 'running')
        self.task('3', 'queued', user='bob')
        bulk = TaskBulkCoordinator()
        options = dict(action='cancel', scope='filtered', task_filter='active', q='@alice')
        for drift in ("UPDATE tasks SET generation=generation+1 WHERE id='1'",
                      "UPDATE tasks SET status='retry' WHERE id='1'",
                      "UPDATE tasks SET user='alice' WHERE id='3'"):
            with self.subTest(drift=drift):
                preview = bulk.preview(self.store, **options)
                self.assertEqual((preview['matched'], preview['eligible'], preview['skipped']), (2, 2, 0))
                self.store.execute(drift)
                before = self.rows()
                with self.assertRaises(BulkSnapshotConflict) as error:
                    bulk.execute(self.store, **options, snapshot_id=preview['snapshot_id'])
                self.assertEqual(error.exception.status_code, 409)
                self.assertEqual(self.rows(), before)

    def test_retry_snapshot_detects_an_unselected_blocker_and_previews_duplicate_eligibility(self):
        url = 'https://x.com/alice/status/1'
        self.task('1', 'failed', url=url)
        self.task('2', 'cancelled', url=url, created=1)
        bulk = TaskBulkCoordinator()
        options = dict(action='retry', scope='selected', task_ids=['1', '2'])
        preview = bulk.preview(self.store, **options)
        self.assertEqual((preview['matched'], preview['eligible'], preview['skipped']), (2, 1, 1))
        self.task('3', 'queued', url=url)
        before = self.rows()
        with self.assertRaises(BulkSnapshotConflict):
            bulk.execute(self.store, **options, snapshot_id=preview['snapshot_id'])
        self.assertEqual(self.rows(), before)
        self.store.cancel('3')
        preview = bulk.preview(self.store, **options)
        result = bulk.execute(self.store, **options, snapshot_id=preview['snapshot_id'])
        self.assertEqual((result['affected'], result['skipped']), (1, 1))
        self.assertEqual([row['status'] for row in self.rows()], ['failed', 'queued', 'cancelled'])

    def test_expired_or_unknown_snapshot_cannot_execute(self):
        self.task('1', 'queued')
        bulk = TaskBulkCoordinator()
        options = dict(action='cancel', scope='filtered')
        with patch('xarchive.task_contracts.time.monotonic', return_value=100):
            snapshot = bulk.preview(self.store, ttl=1, **options)
        with patch('xarchive.task_contracts.time.monotonic', return_value=102):
            for identifier in (snapshot['snapshot_id'], 'unknown'):
                with self.assertRaises(BulkSnapshotConflict) as error:
                    bulk.execute(self.store, snapshot_id=identifier, **options)
                self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(self.rows()[0]['status'], 'queued')

    def test_zero_ttl_preview_is_immediately_expired(self):
        self.task('1', 'queued')
        bulk = TaskBulkCoordinator()
        options = dict(action='cancel', scope='filtered')
        preview = bulk.preview(self.store, ttl=0, **options)
        with self.assertRaises(BulkSnapshotConflict):
            bulk.execute(self.store, snapshot_id=preview['snapshot_id'], **options)
        self.assertEqual(self.rows()[0]['status'], 'queued')

    def test_filtered_scope_reaches_beyond_maximum_task_list_page(self):
        with self.store.connect() as db:
            db.executemany(
                "INSERT INTO tasks(id,user,url,limit_count,source,status,next_run,created) "
                "VALUES (?,'alice',?,0,'website','queued',0,0)",
                ((str(i), f'https://x.com/alice/status/{i}') for i in range(205)),
            )
        self.task('outsider', 'queued', user='bob')
        bulk = TaskBulkCoordinator()
        opts = dict(action='cancel', scope='filtered', task_filter='active', q='@alice')
        preview = bulk.preview(self.store, **opts)
        self.assertEqual((preview['matched'], preview['eligible']), (205, 205))
        self.assertEqual(bulk.execute(self.store, snapshot_id=preview['snapshot_id'], **opts)['affected'], 205)
        self.assertEqual([row['id'] for row in self.rows() if row['status'] == 'queued'], ['outsider'])

    def test_a_late_write_failure_rolls_back_earlier_batch_writes(self):
        self.task('1', 'queued')
        self.task('2', 'queued', created=1)
        self.store.execute(
            """CREATE TRIGGER reject_last_update BEFORE UPDATE ON tasks WHEN old.id='1'
               BEGIN SELECT RAISE(ABORT, 'fixture write rejected'); END"""
        )
        bulk = TaskBulkCoordinator()
        opts = dict(action='cancel', scope='filtered')
        preview = bulk.preview(self.store, **opts)
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'fixture write rejected'):
            bulk.execute(self.store, snapshot_id=preview['snapshot_id'], **opts)
        self.assertEqual([row['status'] for row in self.rows()], ['queued', 'queued'])

    def test_delete_only_removes_terminal_task_record_and_clears_subscription_pointer(self):
        self.task('1', 'succeeded')
        self.task('2', 'queued')
        self.post('12', '2026-11-27')
        self.media('12')
        with self.store.connect() as db:
            self.store.add_blogger('alice', db)
            db.execute("INSERT INTO subscriptions(user,next_run,last_task) VALUES ('alice',0,'1')")
        bulk = TaskBulkCoordinator()
        options = dict(action='delete', scope='filtered', q='@alice')
        preview = bulk.preview(self.store, **options)
        self.assertEqual((preview['matched'], preview['eligible'], preview['skipped']), (2, 1, 1))
        result = bulk.execute(self.store, **options, snapshot_id=preview['snapshot_id'])
        self.assertEqual(result, dict(affected=1, skipped=1, matched=2, scope='filtered', action='delete'))
        self.assertEqual([row['id'] for row in self.rows()], ['2'])
        self.assertEqual(self.store.query("SELECT user,last_task FROM subscriptions"), [dict(user='alice', last_task=None)])
        self.assertEqual(self.store.query("SELECT id FROM posts"), [dict(id='12')])
        self.assertEqual(self.store.query("SELECT post_id FROM media"), [dict(post_id='12')])
