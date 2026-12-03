from datetime import datetime, timedelta, timezone
import io
import json
import tempfile
import unittest
import zipfile
from contextlib import ExitStack
from unittest.mock import patch

from fastapi.testclient import TestClient

from xarchive.app import create_app
from xarchive.library import index_folder


class RedesignApiIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.context = ExitStack()
        self.addCleanup(self.context.close)
        root = self.context.enter_context(tempfile.TemporaryDirectory())
        with patch.dict('os.environ', {'XARCHIVE_SHARE_ORIGIN': 'https://share.example.test',
                                     'XARCHIVE_LEGACY_MEDIA': ''}):
            app = create_app(root, run_worker=False)
        self.store = app.state.store
        self.client = self.context.enter_context(TestClient(app))
        self.assertEqual(self.client.post('/api/v1/auth/setup', json={'password': 'integration-test'}).status_code, 200)
        self.app = app

    def api(self, method, path, data=None, expected=200, **kwargs):
        if data is not None:
            kwargs['json'] = data
        response = self.client.request(method, '/api/v1' + path, **kwargs)
        self.assertEqual(response.status_code, expected, (path, response.text[:350]))
        self.assertEqual(response.headers.get('cache-control'), 'no-store')
        return response

    def archive(self):
        folder = self.store.downloads / 'alice'
        folder.mkdir()
        for i, overrides in {
            10: {},
            11: {'reply_id': '9'},
            12: {'quoted_id': '8', 'quoted_status': {'id_str': '8', 'full_text': 'quote body'}},
            13: {'retweet_id': '7', 'content': 'RT @bob: repost'},
            14: {'is_long': True},
            15: {},
        }.items():
            meta = {'tweet_id': str(i), 'author': {'name': 'alice', 'id': '99', 'bio': 'Author bio'},
                    'date': f'2026-11-{i}T12:00:00Z', 'content': 'archive body'}
            if i != 15:
                meta.update(reply_id=0, quoted_id=0, retweet_id=0)
            (folder / f'{i}.json').write_text(json.dumps(meta | overrides), encoding='utf-8')
        for filename in ('10_1.jpg', '12_1.mp4', '12_2.mp4', '12_3.jpg', '14_1.mp4'):
            (folder / filename).write_bytes(b'test media')
        (folder / '12_4.mp4').touch()
        index_folder(self.store, 'alice')

    def test_redesign_routes_require_website_not_scriptcat_or_public_host(self):
        token = self.api('POST', '/clients', {'name': 'test script'}).json()['token']
        endpoints = {
            '/posts': 'GET', '/bloggers/alice/coverage': 'GET', '/bloggers/alice/backfill': 'POST',
            '/collections': 'GET POST', '/collections/1': 'PATCH DELETE', '/collections/1/posts': 'PUT',
            '/media/videos': 'GET', '/media/feed': 'GET', '/tasks/bulk/preview': 'POST', '/tasks/bulk': 'POST',
            '/exports/preview': 'POST', '/exports': 'POST', '/exports/unknown': 'GET',
            '/exports/unknown/cancel': 'POST', '/exports/unknown/download': 'GET',
            '/analysis/connections': 'GET POST', '/analysis/connections/unknown': 'PATCH DELETE',
            '/analysis/connections/unknown/test': 'POST', '/analysis/runs/prepare': 'POST',
            '/analysis/runs': 'POST', '/analysis/runs/unknown': 'GET',
            '/analysis/runs/unknown/cancel': 'POST', '/analysis/runs/unknown/retry': 'POST',
            '/settings/groups': 'GET', '/settings/groups/accounts': 'GET PATCH',
        }
        as_guest = TestClient(self.app)
        try:
            for path, methods in endpoints.items():
                for method in methods.split():
                    with self.subTest(path=path, method=method):
                        params = {'json': {}} if method != 'GET' else {}
                        for client, headers, expected in (
                            (as_guest, {}, 401), (self.client, {'Authorization': 'Bearer ' + token}, 403),
                            (self.client, {'Host': 'share.example.test'}, 404),
                        ):
                            response = client.request(method, '/api/v1' + path, headers=headers, **params)
                            self.assertEqual(response.status_code, expected, response.text)
                            self.assertIn('no-store', response.headers['cache-control'])
        finally:
            as_guest.close()

    def test_post_views_collection_and_profile_side_tables(self):
        self.archive()
        def posts(**query):
            return self.api('GET', '/posts', params={'order': 'oldest', **query}).json()['items']

        for view, expected in {
            '': ['10', '11', '12', '13', '14', '15'],
            'all': ['10', '11', '12', '13', '14', '15'],
            'profile': ['10', '12', '14', '15'], 'long_quote': ['12', '14'], 'images': ['10', '12'],
        }.items():
            self.assertEqual([p['id'] for p in posts(view=view)], expected, view)
        self.assertEqual([p['id'] for p in posts(view='profile', include_replies='true')], ['10', '11', '12', '14', '15'])
        self.assertEqual([p['kind'] for p in posts()], ['original', 'reply', 'quote', 'repost', 'long', 'unknown'])
        self.assertEqual(posts(post='12')[0]['quote_ref']['tweet_id'], '8')
        self.assertEqual(posts(post='10')[0]['body_completeness'], 'complete')
        self.assertEqual(posts(post='15')[0]['body_completeness'], 'unknown')
        self.api('PATCH', '/posts/12', {'tags': '研究,one'})
        self.api('PATCH', '/posts/14', {'tags': '研究'})
        self.assertEqual([p['id'] for p in posts(tags='研究,ONE', tags_mode='all')], ['12'])
        self.assertEqual([p['id'] for p in posts(tags='研究,ONE', tags_mode='any')], ['12', '14'])
        collection_id = self.api('POST', '/collections', {'name': '研究'}).json()['id']
        self.api('PATCH', f'/collections/{collection_id}', {'name': '研究合集'})
        self.api('PUT', f'/collections/{collection_id}/posts', {'add_ids': ['12', '14']})
        self.assertEqual([p['id'] for p in posts(collection_id=collection_id, post_kinds='quote')], ['12'])
        self.assertEqual([p['id'] for p in posts(collection_id=collection_id, order='random', limit=20)].count('12'), 1)
        self.assertEqual(self.api('GET', '/collections').json()['items'][0]['post_count'], 2)
        self.api('DELETE', f'/collections/{collection_id}')
        self.assertEqual(posts(collection_id=collection_id), [])
        self.assertEqual(len(posts()), 6)
        author = self.api('GET', '/bloggers', params={'user': 'alice'}).json()['items'][0]
        self.assertEqual((author['author_id'], author['bio'], author['handle_aliases']), ('99', 'Author bio', ['alice']))
        self.assertEqual(author['coverage']['legacy_archived']['post_count'], 1)

    def test_backfill_completion_records_only_profile_cursor_not_incremental_watermark(self):
        with patch("xarchive.store.time.time", return_value=datetime(2026, 12, 3, 12, tzinfo=timezone(timedelta(hours=8))).timestamp()):
            self.archive()
            self.store.execute("UPDATE bloggers SET high_water_id='5' WHERE user='alice'")
            first = self.api('POST', '/bloggers/alice/backfill', {'channel': 'posts'}).json()
            duplicate = self.api('POST', '/bloggers/alice/backfill', {'channel': 'posts'}).json()
            self.assertTrue(duplicate['duplicate'])
            task = self.store.claim(lane='slow')
            self.assertEqual(task['id'], first['task']['id'])
            self.assertIsNone(task['since_id'])
            self.store.execute("INSERT INTO crawl_posts(task_id,tweet_id,payload,has_media,completed) VALUES (?,?,?,?,1)",
                               (task['id'], '12', '{}', 1))
            self.store.execute("UPDATE posts SET posted_at='unknown timestamp' WHERE id='12'")
            self.store.execute('UPDATE tasks SET probe_complete=1 WHERE id=?', (task['id'],))
            self.store.finish(task)
        coverage = self.api('GET', '/bloggers/alice/coverage').json()['coverage']
        self.assertEqual(coverage['verified_segments'][0]['post_count'], 1)
        self.assertIsNone(coverage['verified_segments'][0]['earliest_at'])
        self.assertEqual(self.store.query("SELECT high_water_id FROM bloggers WHERE user='alice'")[0]['high_water_id'], '5')

    def test_video_cursor_tracks_individual_nonempty_attachments(self):
        self.archive()
        first = self.api('GET', '/media/videos', params={'limit': 2}).json()
        next_page = self.api('GET', '/media/feed', params={'limit': 2, 'cursor': first['next_cursor']}).json()
        self.assertEqual([item['post_id'] for item in first['items'] + next_page['items']], ['14', '12', '12'])
        self.assertEqual(len({item['media_id'] for item in first['items'] + next_page['items']}), 3)
        self.assertEqual(first['total'], 3)
        self.assertFalse(next_page['has_more'])
        self.api('GET', '/media/videos', params={'user': 'bob', 'cursor': first['next_cursor']}, expected=400)

    def test_profile_video_views_keep_unknown_and_bind_cursor_to_reply_filter(self):
        self.archive()
        for post_id in ('10', '11', '13', '15'):
            (self.store.downloads / 'alice' / f'{post_id}_1.mp4').write_bytes(b'test media')
        index_folder(self.store, 'alice')
        self.store.execute("DELETE FROM post_profile WHERE post_id='10'")

        profile = {'view': 'profile', 'user': 'alice', 'limit': 2}
        first = self.api('GET', '/media/videos', params={**profile, 'include_replies': '0'}).json()
        self.assertEqual(first['total'], 5)
        self.assertTrue(first['has_more'])
        cursor = first['next_cursor']
        self.api('GET', '/media/feed', params={**profile, 'include_replies': '1', 'cursor': cursor}, expected=400)
        self.api('GET', '/media/feed', params={**profile, 'view': 'all', 'cursor': cursor}, expected=400)

        expected = [('15', 'unknown'), ('14', 'long'), ('12', 'quote'), ('12', 'quote'), ('10', 'unknown')]
        rest = self.api('GET', '/media/feed', params={**profile, 'include_replies': 'false',
                                                    'cursor': cursor, 'limit': 10}).json()
        self.assertEqual(rest['total'], first['total'])
        self.assertFalse(rest['has_more'])
        self.assertEqual([(item['post_id'], item['kind']) for item in first['items'] + rest['items']], expected)
        for value in ('1', 'true'):
            with self.subTest(include_replies=value):
                with_replies = self.api('GET', '/media/feed', params={**profile, 'include_replies': value,
                                                                     'limit': 10}).json()
                self.assertEqual(with_replies['total'], 6)
                self.assertEqual([(item['post_id'], item['kind']) for item in with_replies['items']],
                                 [*expected[:-1], ('11', 'reply'), expected[-1]])

    def test_bulk_preview_rejects_drift_without_mutating_and_keeps_legacy_input(self):
        queued = self.api('POST', '/tasks', {'url': 'https://x.com/alice/status/10'}).json()['task']
        self.assertEqual(queued['status'], 'queued')
        self.assertTrue({'status_label', 'actions', 'wait_reason', 'progress_summary'} <= queued.keys())
        task = self.api('GET', '/tasks/' + queued['id']).json()['task']
        self.assertEqual(task['actions'], queued['actions'])
        query = {'action': 'cancel', 'scope': 'filtered', 'filter': 'active'}
        preview = self.api('POST', '/tasks/bulk/preview', query).json()
        self.assertEqual(preview['eligible'], 1)
        self.api('POST', '/tasks', {'url': 'https://x.com/alice/status/11'})
        self.api('POST', '/tasks/bulk', query | {'snapshot_id': preview['snapshot_id']}, expected=409)
        self.api('POST', '/tasks/bulk', query, expected=409)
        self.assertEqual(self.api('GET', '/tasks', params={'filter': 'active'}).json()['total'], 2)
        selected = self.api('POST', '/tasks/bulk', {'action': 'cancel', 'scope': 'selected', 'task_ids': [task['id']]})
        self.assertEqual(selected.json()['affected'], 1)
        self.assertEqual(self.api('POST', '/tasks/bulk', {'action': 'cancel', 'filter': 'active'}).json()['affected'], 1)

    def test_reindex_keeps_the_best_body_and_still_accepts_quote_context(self):
        folder = self.store.downloads / 'alice'
        folder.mkdir()

        def index(identifier, body, **extra):
            meta = {'tweet_id': identifier, 'author': {'name': 'alice'}, 'content': body,
                    'retweet_id': 0, 'quoted_id': 0, 'reply_id': 0, **extra}
            (folder / f'{identifier}.json').write_text(json.dumps(meta), encoding='utf-8')
            index_folder(self.store, 'alice')
            return self.api('GET', '/posts', params={'post': identifier}).json()['items'][0]

        full = '开头是同一段，后面还有不能丢失的完整内容'
        self.assertEqual(index('21', full)['body_completeness'], 'complete')
        kept = index('21', '开头是同一段', truncated=True, quoted_id=20,
                     quoted_tweet={'tweet_id': 20, 'user': 'bob', 'text': '可见引用'})
        self.assertEqual((kept['content'], kept['body_completeness']), (full, 'complete'))
        self.assertEqual(kept['quote_ref']['text'], '可见引用')
        for fragment in ('', '开头是同一段…', '开头是同一段', '源站预览…'):
            with self.subTest(fragment=fragment):
                kept = index('21', fragment)
                self.assertEqual((kept['content'], kept['body_completeness']), (full, 'complete'))
        kept = index('21', '未证实的另一版内容', body_completeness='unknown')
        self.assertEqual((kept['content'], kept['body_completeness']), (full, 'complete'))

        new = index('22', '开头是同一段… https://t.co/AbCd', body_completeness='complete')
        self.assertEqual((new['body_completeness'], new['missing_reason']), ('truncated', 'body_truncated'))
        repaired = index('22', full)
        self.assertEqual((repaired['content'], repaired['body_completeness']), (full, 'complete'))

    def test_export_preview_applies_deep_filters_without_post_ids(self):
        self.archive()
        for identifier in ('10', '12', '14'):
            self.api('PATCH', f'/posts/{identifier}', {'tags': '研究,译文', 'note': '不随筛选导出'})
        self.store.execute("UPDATE posts SET favorite=1 WHERE id IN ('10','12','14')")
        self.store.execute("UPDATE media SET size=5000, duration=20, orientation='portrait' "
                           "WHERE path='alice/12_1.mp4'")
        self.store.execute("UPDATE media SET size=5000, duration=60, orientation='landscape' "
                           "WHERE path='alice/14_1.mp4'")
        collection = self.api('POST', '/collections', {'name': '研究合集'}).json()['id']
        self.api('PUT', f'/collections/{collection}/posts', {'add_ids': ['10', '12', '14']})
        filters = {'kind': 'video', 'view': 'long_quote', 'has_note': True, 'orientation': 'portrait',
                   'min_duration': 10, 'max_duration': 40, 'min_size': 1000, 'collection_id': collection,
                   'tags': ['研究', '译文'], 'tags_mode': 'all', 'post_kinds': ['original', 'long', 'quote'],
                   'include_replies': False, 'date_from': '2026-11-10', 'date_to': '2026-11-15',
                   'user': 'alice', 'q': 'archive', 'favorite': True}

        def preview(params):
            return self.api('POST', '/exports/preview', params).json()

        matched = preview(filters)
        self.assertEqual([post['id'] for post in matched['samples']], ['12'])
        self.assertIsNone(matched['filter_summary']['selected_post_count'])
        self.assertNotIn('note', matched['fields_included'])
        self.assertCountEqual([post['id'] for post in preview({'view': 'images'})['samples']], ['10', '12'])
        for changed in ({'min_duration': 21}, {'max_duration': 19}, {'min_size': 5001},
                        {'orientation': 'square'}, {'kind': 'image', 'min_duration': None, 'max_duration': None}):
            with self.subTest(changed=changed):
                self.assertEqual(preview(filters | changed)['matched'], 0)
        self.api('POST', '/exports/preview', {'view': 'unknown-view'}, expected=400)
        self.api('POST', '/exports/preview', {'min_duration': -1}, expected=400)
        self.store.execute("UPDATE posts SET note='' WHERE id='12'")
        self.api('POST', '/exports', {'snapshot_id': matched['snapshot_id']}, expected=409)

    def test_export_preview_selects_more_ids_than_fit_in_request_body(self):
        ids = [str(10**18 + index) for index in range(7000)]
        with self.store.connect() as db:
            db.executemany("INSERT INTO posts(id,user,content,note,url,added) VALUES(?,'alice','正文',?,'',0)",
                           ((identifier, '选中' if index % 2 == 0 else '')
                            for index, identifier in enumerate(ids)))
            db.executemany("INSERT INTO post_profile(post_id,kind,body_completeness) VALUES(?,'original','complete')",
                           ((identifier,) for identifier in ids))
        path = '/api/v1/exports/preview'
        self.assertEqual(self.client.post(path, json={'post_ids': ids}).status_code, 413)
        preview = self.api('POST', '/exports/preview', {'user': 'alice', 'has_note': True}).json()
        self.assertEqual(preview['matched'], 3500)

    def test_export_download_conflict_expiry_and_private_response(self):
        self.archive()
        preview = self.api('POST', '/exports/preview', {'post_ids': ['10']}).json()
        self.assertEqual(preview['matched'], 1)
        self.store.execute("UPDATE posts SET content='refreshed body' WHERE id='10'")
        self.api('POST', '/exports', {'snapshot_id': preview['snapshot_id']}, expected=409)
        snapshot = self.api('POST', '/exports/preview', {'post_ids': ['10']}).json()['snapshot_id']
        job = self.api('POST', '/exports', {'snapshot_id': snapshot, 'format': 'jsonl'}).json()
        self.assertEqual(job['status'], 'succeeded')
        path = '/exports/' + job['id']
        self.assertEqual(self.api('GET', path).json()['status'], 'succeeded')
        response = self.api('GET', path + '/download')
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            manifest = json.loads(archive.read('manifest.json'))
            self.assertIn(b'refreshed body', archive.read(manifest['volumes'][0]['filename']))
        self.api('POST', path + '/cancel')
        self.api('GET', path + '/download', expected=410)

    def test_download_refuses_changed_export_artifacts(self):
        self.archive()
        preview = self.api('POST', '/exports/preview', {'post_ids': ['10'], 'format': 'zip'}).json()
        job = self.api('POST', '/exports', {'snapshot_id': preview['snapshot_id'], 'format': 'zip'}).json()
        download = '/exports/' + job['id'] + '/download'
        self.api('GET', download)
        artifact = self.store.root / 'exports' / job['id'] / 'archive.zip'
        raw = artifact.read_bytes()
        artifact.write_bytes(raw[:-1] + bytes([raw[-1] ^ 1]))
        self.api('GET', download, expected=409)

    def test_gzip_is_allowed_for_new_listings_and_static_assets_but_not_exports(self):
        self.archive()
        for number in range(15):
            self.api('POST', '/collections', {'name': 'test collection ' + str(number)})
        for path in ('/collections', '/media/videos', '/media/feed'):
            response = self.api('GET', path, headers={'Accept-Encoding': 'gzip'})
            self.assertEqual(response.headers.get('content-encoding'), 'gzip', path)
        for asset in ('x-theme.css', 'video_player.js', 'export_studio.js'):
            response = self.client.get('/static/' + asset, headers={'Accept-Encoding': 'gzip'})
            self.assertEqual(response.status_code, 200, asset)
            self.assertEqual(response.headers.get('content-encoding'), 'gzip', asset)
        preview = self.api('POST', '/exports/preview', {'post_ids': ['10']}).json()
        job = self.api('POST', '/exports', {'snapshot_id': preview['snapshot_id']}).json()
        download = self.api('GET', '/exports/' + job['id'] + '/download', headers={'Accept-Encoding': 'gzip'})
        self.assertNotIn('content-encoding', download.headers)

    def test_analysis_connection_never_echoes_key_on_success_or_error(self):
        secret = 'analysis-key-for-test'
        body = {'name': 'test', 'type': 'local_webhook', 'enabled': True,
                'endpoint': 'http://127.0.0.1:9001/analyze',
                'allowed_local_targets': ['http://127.0.0.1:9001/analyze'], 'api_key': secret}
        created = self.api('POST', '/analysis/connections', body)
        connection = created.json()
        connection_path = '/analysis/connections/' + connection['id']
        bad = self.api('PATCH', connection_path, {'name': secret}, expected=400)
        for response in (created, bad, self.api('GET', '/analysis/connections')):
            self.assertNotIn(secret, response.text)
        self.assertTrue(connection['key_configured'])
        self.assertFalse(self.api('PATCH', connection_path, {'clear_key': True}).json()['key_configured'])
        self.api('DELETE', connection_path)

    def test_analysis_routes_require_confirmation_before_sending_archive(self):
        self.archive()
        outbound = []

        def transport(_target, payload, _headers, _timeout):
            outbound.append(json.loads(payload))
            return 200, {}, b'{}'

        self.app.state.analysis_bridge.transport = transport
        connection = self.api('POST', '/analysis/connections', {
            'name': 'test', 'type': 'local_webhook', 'enabled': True,
            'endpoint': 'http://127.0.0.1:9001/analyze',
            'allowed_local_targets': ['http://127.0.0.1:9001/analyze'],
        }).json()
        self.api('POST', '/analysis/connections/' + connection['id'] + '/test')
        self.assertNotIn('archive body', json.dumps(outbound))
        outbound.clear()
        snapshot = self.api('POST', '/exports/preview', {'post_ids': ['10']}).json()['snapshot_id']
        scope = {'snapshot_id': snapshot, 'connection_id': connection['id']}
        self.api('POST', '/analysis/runs', scope | {'confirm_token': 'a' * 43}, expected=409)
        ready = self.api('POST', '/analysis/runs/prepare', scope).json()
        self.assertEqual(ready['destination']['endpoint'], 'http://127.0.0.1:9001')
        self.assertEqual(outbound, [])
        run = self.api('POST', '/analysis/runs', scope | {'confirm_token': ready['confirm_token']}).json()
        self.assertEqual(run['status'], 'succeeded')
        self.assertIn('archive body', json.dumps(outbound))
        path = '/analysis/runs/' + run['id']
        self.assertEqual(self.api('GET', path).json()['status'], 'succeeded')
        self.api('POST', path + '/cancel')
        self.api('POST', path + '/retry')
        self.assertEqual(len(outbound), 1)

    def test_seven_settings_groups_share_existing_settings_and_keep_credentials_private(self):
        groups = self.api('GET', '/settings/groups').json()['items']
        self.assertEqual({row['group'] for row in groups},
                         {'accounts', 'capture', 'schedule', 'ai', 'scriptcat', 'storage', 'appearance'})
        self.assertEqual([row['group'] for row in self.api('GET', '/settings/groups', params={'q': '主题'}).json()['items']],
                         ['appearance'])
        writes = {
            'accounts': ({'cookies': 'auth_token=supersecret; ct0=hidden'}, 'cookie_configured', True),
            'capture': ({'x_proxy': 'http://user:proxypass@localhost:8080', 'timeout_minutes': 12}, 'timeout_minutes', 12),
            'schedule': ({'default_schedule': 'monthly'}, 'default_schedule', 'monthly'),
            'ai': ({'default_connection_id': ''}, 'default_connection_id', ''),
            'scriptcat': ({'password': 'scriptcat-test-password'}, 'connection_password_configured', True),
            'storage': ({'backup_retention': 9}, 'backup_retention', 9),
            'appearance': ({'theme': 'dark'}, 'theme', 'dark'),
        }
        for group, (body, key, expected) in writes.items():
            path = '/settings/groups/' + group
            for response in (self.api('PATCH', path, body), self.api('GET', path)):
                self.assertEqual(response.json()['values'][key], expected, group)
                for secret in ('supersecret', 'proxypass', 'scriptcat-test-password'):
                    self.assertNotIn(secret, response.text)
        old = self.api('GET', '/settings').json()
        self.assertEqual(old['default_schedule'], 'monthly')
        self.assertTrue(old['proxy_configured'])
        self.assertTrue(old['cookie_configured'])
        self.assertFalse(self.api('PATCH', '/settings/groups/scriptcat', {'clear_password': True}).json()
                         ['values']['connection_password_configured'])
