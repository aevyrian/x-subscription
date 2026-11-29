import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from xarchive import library
from xarchive.app import create_app


class InformationArchitectureApiTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(directory)
        with patch.dict(os.environ, {'XARCHIVE_SHARE_ORIGIN': 'https://share.example.test'}):
            self.app = create_app(self.root / 'data', run_worker=False)
        self.client = self.enterContext(TestClient(self.app))
        self.store = self.app.state.store
        self.assertEqual(self.client.post('/api/v1/auth/setup', json={'password': 'ia-test-password'}).status_code, 200)

    def post(self, identifier, added, tags=''):
        with self.store.connect() as db:
            self.store.add_blogger('alice', db)
            db.execute("INSERT INTO posts(id,user,url,added,tags) VALUES (?,'alice','url',?,?)",
                       (str(identifier), added, tags))

    def test_stats_keeps_existing_fields_and_reports_empty_archive(self):
        response = self.client.get('/api/v1/stats')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), dict(posts=0, media=0, bloggers=0, subscriptions=0,
                                               active_tasks=0, confirmation_tasks=0, featured_bloggers=[],
                                               cooldown_until=0, archive_cursor=0, new_posts_since=0))

    def test_stats_counts_only_committed_posts_strictly_after_cursor(self):
        self.post(1, 10)
        self.post(2, 10)
        self.post(3, 11)
        self.store.set_setting('x_rate_limit_until', 4_000_000_000.5)
        with self.store.connect() as writer:
            writer.execute("INSERT INTO posts(id,user,url,added) VALUES ('4','alice','url',12)")
            response = self.client.get('/api/v1/stats', params={'since': 10})
            self.assertEqual(response.status_code, 200)
            metrics = response.json()
            self.assertEqual((metrics['posts'], metrics['archive_cursor'], metrics['new_posts_since'],
                              metrics['cooldown_until']), (3, 11, 1, 4_000_000_000.5))
        committed = self.client.get('/api/v1/stats', params={'since': 10}).json()
        self.assertEqual((committed['posts'], committed['archive_cursor'], committed['new_posts_since']), (4, 12, 2))
        for since in (0, 12, 'inf'):
            with self.subTest(since=since):
                response = self.client.get('/api/v1/stats', params={'since': since})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['new_posts_since'], 0)
        self.assertEqual(self.client.get('/api/v1/stats', params={'since': -1}).status_code, 422)

    def test_task_overview_priority_limits_and_task_shape(self):
        # (id, status, created, started, next_run, finished), deliberately not in expected order.
        rows = [
            ('done_old', 'succeeded', 60, None, 0, 61),
            ('retry_later', 'retry', 74, None, 7, 91),
            ('run_earlier_created', 'running', 20, 25, 0, None),
            ('queued_later', 'queued', 98, None, 6, None),
            ('confirm_old', 'awaiting_confirmation', 80, None, 0, None),
            ('fail_old', 'failed', 99, None, 0, 78),
            ('done_fallback', 'succeeded', 65, None, 0, None),
            ('overview', 'running', 21, 25, 0, None),
            ('cancelled', 'cancelled', 50, None, 0, 69),
            ('queued_earlier', 'queued', 90, None, 5, None),
            ('fail_new', 'failed', 70, None, 99, 79),
            ('confirm_new', 'awaiting_confirmation', 81, None, 0, None),
            ('retry_earlier', 'retry', 72, None, 4, 90),
            ('run_earlier_started', 'running', 24, 24, 0, None),
        ]
        with self.store.connect() as db:
            db.executemany("""INSERT INTO tasks(id,user,url,limit_count,source,status,created,started,next_run,finished)
                              VALUES (:id,'alice',:id,1,'website',:status,:created,:started,:next_run,:finished)""",
                           [dict(zip(('id', 'status', 'created', 'started', 'next_run', 'finished'), row)) for row in rows])
        self.post(1, 10)
        self.store.set_setting('x_rate_limit_until', 4_000_000_000)
        expected = ['overview', 'run_earlier_created', 'run_earlier_started', 'confirm_new', 'confirm_old',
                    'queued_earlier', 'queued_later', 'retry_earlier', 'retry_later', 'fail_new', 'fail_old',
                    'cancelled', 'done_fallback', 'done_old']
        existing = self.client.get('/api/v1/tasks').json()
        by_id = {task['id']: task for task in existing['items']}
        for params, limit in (({}, 12), ({'limit': 1}, 1), ({'limit': 8}, 8), ({'limit': 50}, 50)):
            with self.subTest(params=params):
                response = self.client.get('/api/v1/tasks/overview', params=params)
                self.assertEqual(response.status_code, 200)
                overview = response.json()
                self.assertEqual(set(overview), {'items', 'counts', 'cooldown_until'})
                self.assertEqual(overview['counts'], dict(all=14, active=7, attention=6, done=2, confirmation=2))
                self.assertEqual(overview['counts'], existing['counts'])
                self.assertEqual(overview['cooldown_until'], 4_000_000_000)
                self.assertEqual(overview['items'], [by_id[identifier] for identifier in expected[:limit]])
                self.assertTrue(all(task['archive_posts'] == 1 for task in overview['items']))
        for invalid in (0, 51):
            self.assertEqual(self.client.get('/api/v1/tasks/overview', params={'limit': invalid}).status_code, 422)

    def test_task_overview_accepts_only_website_sessions(self):
        self.store.submit('alice')
        token = self.client.post('/api/v1/clients', json={'name': 'widget'}).json()['token']
        self.client.cookies.clear()
        path = '/api/v1/tasks/overview'
        self.assertEqual(self.client.get(path).status_code, 401)
        self.assertEqual(self.client.get(path, headers={'Authorization': 'Bearer ' + token}).status_code, 403)

    def test_multi_tag_or_is_literal_case_insensitive_and_merges_legacy_tag(self):
        for index, tags in enumerate(('A_b', '50%,其他', 'axb,500,A_b_more', 'Été', 'Kelvin', '50%,A_B'), 1):
            self.post(index, 10, tags)
        for filters, expected in (
            ({'tag': ' a_B '}, {'1', '6'}),
            ({'tags': ' a_b, ，５０%，50%,A_B, '}, {'1', '2', '6'}),
            ({'tag': 'A_B', 'tags': '50%，été'}, {'1', '2', '4', '6'}),
            ({'tags': 'été'}, {'4'}),
            ({'tags': 'kelvin'}, {'5'}),
            ({'tag': '50%', 'tags': '， , '}, {'2', '6'}),
            ({'tags': '， , '}, set('123456')),
        ):
            with self.subTest(filters=filters):
                response = self.client.get('/api/v1/posts', params={**filters, 'seed': 'test'})
                self.assertEqual(response.status_code, 200)
                self.assertEqual({post['id'] for post in response.json()['items']}, expected)
                self.assertEqual(response.json()['total'], len(expected))

    def test_tag_filters_do_not_change_text_search_matching(self):
        self.post(1, 10, 'news')
        self.store.execute("UPDATE posts SET content='ÉX' WHERE id='1'")
        path = '/api/v1/posts'
        without_tags = self.client.get(path, params={'q': 'éx'}).json()
        with_tags = self.client.get(path, params={'q': 'éx', 'tags': 'news'}).json()
        self.assertEqual(with_tags['items'], without_tags['items'])

    def test_multi_tag_limits_count_after_merging_and_deduplication(self):
        tags = ','.join(f'Label{i}' for i in range(20))
        path = '/api/v1/posts'
        self.assertEqual(self.client.get(path, params={'tags': tags, 'tag': 'label0'}).status_code, 200)
        self.assertEqual(self.client.get(path, params={'tags': tags + ', label0'}).status_code, 200)
        self.assertEqual(self.client.get(path, params={'tags': tags + ',more'}).status_code, 400)
        self.assertEqual(self.client.get(path, params={'tags': tags, 'tag': 'more'}).status_code, 400)
        self.assertEqual(self.client.get(path, params={'tags': 'a' * 1001}).status_code, 422)

    def test_posts_can_skip_blogger_aggregation_without_changing_post_results(self):
        self.post(1, 10)
        self.post(2, 11)
        params = {'user': 'alice', 'order': 'timeline', 'offset': 1, 'limit': 1}
        default = self.client.get('/api/v1/posts', params=params).json()
        self.assertEqual(default.pop('blogger_total'), 1)
        self.assertEqual([item['user'] for item in default.pop('bloggers')], ['alice'])
        self.assertEqual([item['id'] for item in default['items']], ['1'])
        with patch.object(library, 'list_bloggers', wraps=library.list_bloggers) as aggregate:
            response = self.client.get('/api/v1/posts', params={**params, 'include_bloggers': 'false'})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), default)
            aggregate.assert_not_called()

    def test_new_static_files_are_allowed_only_on_the_private_origin(self):
        share_host = {'Host': 'share.example.test'}
        private_files = ('profile.js', 'profile.css', 'queue.js', 'queue.css')
        public_files = ('share.js', 'share.css', 'viewer.js', 'viewer.css')
        for name in (*private_files, *public_files, 'unlisted.js'):
            (self.root / name).write_text(name, encoding='utf-8')
        with patch('xarchive.app.STATIC', self.root), TestClient(self.app) as visitor:
            for name in private_files:
                with self.subTest(name=name):
                    path = '/static/' + name
                    result = visitor.get(path)
                    self.assertEqual((result.status_code, result.text), (200, name))
                    self.assertEqual(visitor.get(path, headers=share_host).status_code, 404)
                    self.assertEqual(self.client.get(path, headers=share_host).status_code, 404)
            for name in public_files:
                self.assertEqual(visitor.get('/static/' + name, headers=share_host).status_code, 200)
            self.assertEqual(visitor.get('/static/unlisted.js').status_code, 404)
            for path in ('/api/v1/posts', '/api/v1/stats', '/api/v1/tasks/overview'):
                self.assertEqual(self.client.get(path, headers=share_host).status_code, 404)
