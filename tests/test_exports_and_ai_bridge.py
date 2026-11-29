import gzip
import hashlib
import json
import os
import socket
import tempfile
import threading
import unittest
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from xarchive.store import Store


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(self.temp.name)
        self.store.execute("""CREATE TABLE IF NOT EXISTS post_profile (
            post_id TEXT PRIMARY KEY, kind TEXT, body_completeness TEXT, quote_ref TEXT)""")
        self.store.execute("""CREATE TABLE IF NOT EXISTS collections (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL)""")
        self.store.execute("""CREATE TABLE IF NOT EXISTS collection_posts (
            collection_id INTEGER, post_id TEXT, added_at REAL NOT NULL)""")
        from xarchive.exports import ExportManager
        self.exports = ExportManager(self.store)

    def post(self, identifier, *, text='正文 needle', user='alice', date='2025-01-01T16:00:00Z',
             kind='original', quote=None, tags='私有标签, research', favorite=True, completeness='complete',
             url=None):
        with self.store.connect() as db:
            db.execute("""INSERT INTO posts(id,user,content,posted_at,url,favorite,tags,note,added)
                       VALUES(?,?,?,?,?,?,?,?,0)""", (str(identifier), user, text, date,
                       url or f'https://x.com/{user}/status/{identifier}', favorite, tags, '非常私密的备注'))
            if kind is not None:
                db.execute("""INSERT INTO post_profile(post_id,kind,body_completeness,quote_ref)
                           VALUES(?,?,?,?)""", (str(identifier), kind, completeness, json.dumps(quote)))

    def archive(self, export):
        with self.exports.open_download(export['id']) as path, zipfile.ZipFile(path) as package:
            manifest = json.loads(package.read('manifest.json'))
            volumes = []
            for volume in manifest['volumes']:
                data = package.read(volume['filename'])
                self.assertLessEqual(len(data), 4 * 1024 * 1024)
                self.assertEqual(volume['bytes'], len(data))
                self.assertEqual(volume['sha256'], hashlib.sha256(data).hexdigest())
                volumes.append(data)
            return manifest, volumes


class ExportTests(ArchiveTest):
    def test_intersection_time_zone_and_private_filter(self):
        self.post(1, date='2025-01-01T15:59:59.999999Z')
        self.post(2, date='2025-01-02T00:00:00+08:00')
        self.post(3, date='2025-01-02T16:00:00Z')
        self.post(4, user='bob')
        self.post(5, favorite=False)
        self.post(6, tags='私有标签')
        self.post(7, text='miss')
        self.post(8)
        self.post(9, kind='reply')
        self.post(10, kind=None)
        self.post(11)
        self.store.execute("INSERT INTO collections(id,name,created,updated) VALUES (1,'夹具',0,0)")
        for identifier in range(1, 11):
            if identifier != 8:
                self.store.execute('INSERT INTO collection_posts(collection_id,post_id,added_at) VALUES (1,?,0)',
                                   (str(identifier),))
        params = dict(user='@ALICE', q='needle', favorite=True, tag='私有标签', tags=['Research'],
                      tags_mode='all', collection_id=1, post_ids=list(range(1, 11)),
                      date_from='2025-01-02', date_to='2025-01-02', timezone='Asia/Taipei', format='jsonl')
        preview = self.exports.preview(params)
        self.assertEqual([sample['id'] for sample in preview['samples']], ['2'])
        self.assertEqual(preview['matched'], 1)
        self.assertEqual(preview['body_chars'], len('正文 needle'))
        self.assertEqual(preview['chars'], preview['body_chars'] + preview['template_chars'])
        self.assertEqual({w['code'] for w in preview['coverage_warnings']}, {'unknown_kind', 'excluded_replies'})
        for private in ('非常私密的备注', '私有标签', 'Research'):
            self.assertNotIn(private, json.dumps(preview, ensure_ascii=False))
        manifest, volumes = self.archive(self.exports.create_export(preview['snapshot_id'], fmt='jsonl'))
        self.assertEqual(manifest['post_count'], 1)
        self.assertEqual(preview['chars'], len(volumes[0].decode()))
        for private in ('非常私密的备注', '私有标签', 'research'):
            self.assertNotIn(private, json.dumps(manifest, ensure_ascii=False) + volumes[0].decode())
        with self.assertRaises(ValueError):
            self.exports.preview({'timezone': 'Not/A_Real_Zone'})

    def test_old_schema_never_labels_unknown_original(self):
        self.post(1, kind=None)
        self.store.execute('DROP TABLE post_profile')
        default = self.exports.preview({})
        self.assertEqual(default['matched'], 0)
        self.assertTrue(default['coverage_warnings'])
        self.assertEqual(self.exports.preview({'post_kinds': ['unknown']})['samples'][0]['kind'], 'unknown')
        with self.assertRaises(ValueError):
            self.exports.create_export(default['snapshot_id'])

    def test_snapshot_expiry_conflict_and_idempotency(self):
        from xarchive.exports import ExportConflictError, ExportExpiredError
        self.post(1)
        with patch('xarchive.exports.time.time', return_value=10000):
            stale = self.exports.preview({})
        with patch('xarchive.exports.time.time', return_value=10901):
            with self.assertRaises(ExportExpiredError) as error:
                self.exports.create_export(stale['snapshot_id'])
            self.assertEqual(error.exception.status_code, 410)
        fresh = self.exports.preview({})
        self.store.execute("UPDATE posts SET content='changed' WHERE id='1'")
        with self.assertRaises(ExportConflictError) as error:
            self.exports.create_export(fresh['snapshot_id'])
        self.assertEqual(error.exception.status_code, 409)
        fresh = self.exports.preview({})
        self.store.execute("UPDATE posts SET note='hidden change' WHERE id='1'")
        result = self.exports.create_export(fresh['snapshot_id'], idempotency_key='same')
        self.assertEqual(result['id'], self.exports.create_export(fresh['snapshot_id'], idempotency_key='same')['id'])
        self.assertIn('changed', result['inline_copy'])
        other = self.exports.preview({})
        with self.assertRaises(ExportConflictError):
            self.exports.create_export(other['snapshot_id'], idempotency_key='same')

    def test_jsonl_long_body_quote_and_digest(self):
        body = ('原文😀\n x "  ' * 137000) + '原文尾'
        quote = ('引用💡\r\n仿真' * 185000) + '引用尾'
        self.post(1, text=body, kind='quote', quote={
            'tweet_id': '7', 'user': 'bob', 'text': quote, 'unavailable': False,
            'url': 'https://x.com/bob/status/7?token=never-echo-this',
            'private_key': 'never-echo-this',
        }, url='https://x.com/alice/status/1?token=never-echo-this')
        p = self.exports.preview({'format': 'jsonl', 'token_budget': 20_000_000})
        result = self.exports.create_export(p['snapshot_id'], fmt='jsonl')
        manifest, volumes = self.archive(result)
        self.assertGreaterEqual(len(volumes), 2)
        self.assertEqual(manifest['post_count'], 1)
        self.assertEqual(p['body_chars'], len(body))
        data = [json.loads(line) for volume in volumes for line in volume.splitlines()]
        parts = [x for x in data if x.get('id') == '1']
        self.assertEqual(manifest['segment_count'], len(parts))
        for field, original in [('body', body), ('quote_ref', quote)]:
            field_parts = [p for p in parts if p['field'] == field]
            self.assertEqual([p['part_index'] for p in field_parts], list(range(1, len(field_parts) + 1)))
            self.assertEqual({p['part_total'] for p in field_parts}, {len(field_parts)})
            self.assertEqual(''.join(p['text'] for p in field_parts), original)
        self.assertNotIn(b'never-echo-this', b''.join(volumes))

    def test_reply_opt_in_includes_reply_but_not_repost(self):
        self.post(2, kind='reply')
        self.post(3, kind='repost')
        self.assertEqual(self.exports.preview({})['matched'], 0)
        self.assertEqual([x['id'] for x in self.exports.preview({'include_replies': True})['samples']], ['2'])

    def test_read_lease_defers_expiry_and_cancel(self):
        from xarchive.exports import ExportExpiredError
        self.post(1)
        p = self.exports.preview({})
        result = self.exports.create_export(p['snapshot_id'])
        with self.exports.open_download(result['id'], volume='1') as path:
            self.assertTrue(path.is_file())
            self.exports.cancel_export(result['id'])
            self.assertTrue(path.is_file())
            with self.assertRaises(ExportExpiredError):
                with self.exports.open_download(result['id']):
                    self.fail('已取消导出不应签发新租约')
        self.assertFalse(path.exists())

    def test_existing_lease_cannot_extend_eligibility_after_expiry(self):
        from xarchive.exports import ExportExpiredError, ExportManager
        self.exports = ExportManager(self.store, export_ttl=10)
        self.post(1)
        with patch('xarchive.exports.time.time', return_value=10000):
            result = self.exports.create_export(self.exports.preview({})['snapshot_id'])
            with self.exports.open_download(result['id'], 1) as path:
                with patch('xarchive.exports.time.time', return_value=10011):
                    with self.assertRaises(ExportExpiredError), self.exports.open_download(result['id'], 1):
                        self.fail('已有租约不能延长新下载资格')
                    self.assertTrue(path.is_file())
        with patch('xarchive.exports.time.time', return_value=10011):
            self.exports.cleanup_expired()
        self.assertFalse(path.exists())

    def test_exports_never_create_files_in_overlapping_legacy_tree(self):
        from xarchive.exports import ExportError, ExportManager
        legacy = self.store.root / 'exports'
        legacy.mkdir()
        sentinel = legacy / 'read-only.txt'
        sentinel.write_text('unchanged', encoding='utf-8')
        self.store.legacy = legacy
        with self.assertRaises(ExportError):
            ExportManager(self.store)
        self.assertEqual(tuple(legacy.iterdir()), (sentinel,))

    def test_notes_tags_and_path_free_media_are_explicitly_opt_in(self):
        self.post(1)
        self.store.execute("INSERT INTO media(id,post_id,path,kind,size) VALUES(1,'1','C:/private/path','video',14)")
        base = self.exports.preview({'format': 'jsonl'})
        opted = self.exports.preview({'include_notes': True, 'include_tags': True, 'include_media_meta': True,
                                      'format': 'jsonl'})
        self.assertEqual(opted['note_chars'], len('非常私密的备注'))
        self.assertEqual(base['note_chars'], 0)
        manifest, volumes = self.archive(self.exports.create_export(opted['snapshot_id'], fmt='jsonl'))
        self.assertTrue({'note', 'tags', 'media_meta'} <= set(manifest['fields_included']))
        body = b''.join(volumes).decode()
        for wanted in ('非常私密的备注', '私有标签', '"kind":"video"'):
            self.assertIn(wanted, body)
        self.assertNotIn('C:/private/path', body)

    def test_limits_charge_template_and_per_volume_reply_reserve(self):
        self.post(1, text='紧凑预算' * 3000)
        p = self.exports.preview({'format': 'jsonl', 'token_budget': 1100, 'reply_reserve': 200})
        self.assertGreater(len(p['volume_plan']), 2)
        self.assertTrue(all(item['tokens'] + 200 <= 1100 for item in p['volume_plan']))
        self.assertFalse(p['can_copy_inline'])

    def test_large_background_export_can_be_cancelled_before_publish(self):
        from xarchive.exports import ExportManager
        manager = ExportManager(self.store, background=True)
        self.addCleanup(manager.close)
        self.post(1, text='资料' * 30_000)
        preview = manager.preview({})
        entered, resume = threading.Event(), threading.Event()
        original = manager._directory

        def hold():
            entered.set()
            if not resume.wait(5):
                raise RuntimeError('测试未释放后台发布')
            original()

        with patch.object(manager, '_directory', side_effect=hold):
            try:
                job = manager.create_export(preview['snapshot_id'])
                self.assertTrue(entered.wait(5))
                self.assertEqual(job['status'], 'running')
                self.assertEqual(manager.cancel_export(job['id'])['status'], 'cancelled')
            finally:
                resume.set()
            manager.close()
        self.assertFalse((manager.directory / job['id']).exists())


class BridgeTests(ArchiveTest):
    def setUp(self):
        super().setUp()
        from xarchive.ai_bridge import AnalysisBridge
        self.requests = []
        self.responses = []

        def transport(target, payload, headers, timeout_seconds):
            self.requests.append((target, json.loads(payload), headers, timeout_seconds))
            result = self.responses.pop(0) if self.responses else (200, {}, b'{}')
            if isinstance(result, Exception):
                raise result
            return result

        self.bridge = AnalysisBridge(self.store, self.exports, transport=transport, background=False)

    def connection(self, **kwargs):
        return self.bridge.create_connection({
            'name': '本机分析', 'type': 'local_webhook', 'enabled': True,
            'endpoint': 'http://127.0.0.1:9001/analyze',
            'allowed_local_targets': ['http://127.0.0.1:9001/analyze'], **kwargs,
        })

    def test_selective_retry_and_two_step_idempotent_send(self):
        from xarchive.ai_bridge import AnalysisError
        self.post(1, text='多卷材料' * 1100)
        p = self.exports.preview({'token_budget': 850, 'reply_reserve': 150})
        connection = self.connection(key='write-only-key-value')
        with self.assertRaises(AnalysisError):
            self.bridge.start_run(p['snapshot_id'], connection['id'], 'not-confirmed')
        self.assertEqual(self.requests, [])
        confirm = self.bridge.prepare_run(p['snapshot_id'], connection['id'])
        self.assertEqual(confirm['volume_count'], len(p['volume_plan']))
        self.assertNotIn('write-only-key-value', json.dumps(confirm))
        self.responses = [(200, {}, b'{}'), (502, {}, b'not-for-display'), TimeoutError('not-for-display')]
        result = self.bridge.start_run(p['snapshot_id'], connection['id'], confirm['confirm_token'],
                                       idempotency_key='external-retry')
        self.assertEqual([v['status'] for v in result['volumes'][:3]], ['succeeded', 'failed', 'unknown_timeout'])
        self.assertNotIn('not-for-display', json.dumps(result))
        prior = len(self.requests)
        again = self.bridge.start_run(p['snapshot_id'], connection['id'], confirm['confirm_token'],
                                      idempotency_key='external-retry')
        self.assertEqual(result['id'], again['id'])
        self.assertEqual(len(self.requests), prior)
        with self.assertRaises(AnalysisError):
            self.bridge.start_run(p['snapshot_id'], connection['id'], confirm['confirm_token'])
        retry = self.bridge.retry_run(result['id'])
        self.assertEqual([q[1]['volume_index'] for q in self.requests[prior:]], [2])
        self.assertEqual(retry['volumes'][2]['status'], 'unknown_timeout')
        self.assertEqual(self.requests[1][1]['idempotency_key'], self.requests[-1][1]['idempotency_key'])
        self.assertIn('X-XArchive-Signature', self.requests[0][2])

    def test_config_is_persistent_versioned_and_key_is_write_only(self):
        from xarchive.ai_bridge import AnalysisBridge, AnalysisError
        connection = self.connection(key='sensitive-key-never-return')
        self.assertTrue(connection['key_configured'])
        self.post(1)
        p = self.exports.preview({})
        confirm = self.bridge.prepare_run(p['snapshot_id'], connection['id'])
        persisted = AnalysisBridge(self.store, self.exports)
        update = persisted.update_connection(connection['id'], {'key': '', 'name': '更新'})
        self.assertTrue(update['key_configured'])
        self.assertGreater(update['config_version'], connection['config_version'])
        with self.assertRaises(AnalysisError):
            self.bridge.start_run(p['snapshot_id'], connection['id'], confirm['confirm_token'])
        self.assertEqual(self.requests, [])
        self.assertFalse(persisted.update_connection(connection['id'], {'clear_key': True})['key_configured'])
        self.assertNotIn('sensitive-key-never-return', json.dumps([connection, update, persisted.list_connections()]))

    def test_confirmation_masks_path_and_refuses_a_replaced_volume(self):
        self.post(1)
        p = self.exports.preview({})
        connection = self.connection(endpoint='http://127.0.0.1:9001/analyze/private-path')
        confirmed = self.bridge.prepare_run(p['snapshot_id'], connection['id'])
        self.assertEqual(confirmed['destination']['endpoint'], 'http://127.0.0.1:9001')
        self.assertNotIn('private-path', json.dumps(confirmed))
        original = self.exports.create_export

        def replace_file(*args, **kwargs):
            export = original(*args, **kwargs)
            with self.exports.open_download(export['id'], 1) as path:
                path.write_bytes(b'not part of the confirmed snapshot')
            return export

        with patch.object(self.exports, 'create_export', side_effect=replace_file):
            run = self.bridge.start_run(p['snapshot_id'], connection['id'], confirmed['confirm_token'])
        self.assertEqual(run['volumes'][0]['error_code'], 'export_unavailable')
        self.assertEqual(self.requests, [])

    def test_connection_test_uses_synthetic_payload_and_blocks_redirect_and_expansion(self):
        self.post(1, text='真帖严禁发出')
        connection = self.connection(key='not-in-remote-errors')
        self.responses = [
            (302, {'Location': 'http://127.0.0.1:8787/session'}, b'not-in-remote-errors'),
            (200, {'Content-Encoding': 'gzip'}, gzip.compress(b'X' * (1024 * 1024 + 1))),
            (200, {'Content-Encoding': 'gzip'}, gzip.compress(b'{}')),
        ]
        responses = [self.bridge.test_connection(connection['id']) for _ in range(3)]
        self.assertEqual([r['ok'] for r in responses], [False, False, True])
        self.assertEqual([r['error_code'] for r in responses[:2]], ['redirect_blocked', 'response_too_large'])
        self.assertEqual(len(self.requests), 3)
        for _, payload, _, _ in self.requests:
            self.assertNotIn('真帖严禁发出', json.dumps(payload, ensure_ascii=False))
        self.assertNotIn('not-in-remote-errors', json.dumps(responses))

    def test_target_pin_checks_all_dns_addresses_and_local_boundary(self):
        from xarchive.ai_bridge import AnalysisError, validate_and_pin_target
        for url, kind, allowlist in [
            ('https://127.0.0.1/v1/chat/completions', 'openai_compatible', []),
            ('http://8.8.8.8/a', 'openai_compatible', []),
            ('http://127.0.0.1:8787/a', 'local_webhook', ['127.0.0.1:8787/a']),
            ('http://169.254.169.254:9001/a', 'local_webhook', ['169.254.169.254:9001/a']),
            ('http://127.0.0.1:9001/analysis', 'local_webhook', ['127.0.0.1:9001/an']),
            ('http://127.0.0.1:9001/an/%2e%2e/x', 'local_webhook', ['127.0.0.1:9001/an']),
        ]:
            with self.subTest(url=url), self.assertRaises(AnalysisError):
                validate_and_pin_target(url, conn_type=kind, local_allowlist=allowlist)
        with patch('xarchive.ai_bridge.socket.getaddrinfo', return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 443)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, '', ('::ffff:127.0.0.1', 443, 0, 0)),
        ]), self.assertRaises(AnalysisError):
            validate_and_pin_target('https://api.openai.com/v1', conn_type='openai_compatible')
        target = validate_and_pin_target('http://127.0.0.1:9001/an/send', conn_type='local_webhook',
                                         local_allowlist=['127.0.0.1:9001/an'])
        self.assertEqual(target.ip, '127.0.0.1')
        self.assertEqual(target.host, '127.0.0.1')

    def test_openai_non_streaming_without_tools_and_public_network_pinning(self):
        self.post(1)
        self.responses = [(200, {}, b'{}'),
                          (200, {}, b'{"choices":[{"message":{"content":"OK"}}]}')]
        with patch('xarchive.ai_bridge.socket.getaddrinfo', return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 443)),
        ]):
            connection = self.bridge.create_connection({
                'name': '公网测试', 'type': 'openai_compatible', 'model': 'test-model',
                'endpoint': 'https://api.openai.com/v1', 'enabled': True, 'key': 'secret-bearer-test',
            })
            self.assertEqual(self.bridge.test_connection(connection['id'])['error_code'], 'invalid_response')
            self.assertTrue(self.bridge.test_connection(connection['id'])['ok'])
        target, payload, headers, timeout = self.requests[0]
        self.assertEqual((target.ip, target.host, target.path), ('8.8.8.8', 'api.openai.com', '/v1/chat/completions'))
        self.assertFalse(payload['stream'])
        self.assertNotIn('tools', payload)
        self.assertEqual(headers['Authorization'], 'Bearer secret-bearer-test')
        self.assertLessEqual(timeout, 60)

    def test_public_analysis_requires_exact_approved_hostname_on_save_and_send(self):
        from xarchive.ai_bridge import AnalysisError
        self.post(1)
        snapshot = self.exports.preview({})['snapshot_id']
        values = {'name': '独立公网分析', 'type': 'openai_compatible', 'model': 'test-model',
                  'endpoint': 'https://model.example/v1', 'enabled': True}
        for fields in ({}, {'allowed_public_hosts': ['*']},
                       {'allowed_public_hosts': ['*.example']},
                       {'allowed_public_hosts': ['https://model.example']},
                       {'allowed_public_hosts': ['8.8.8.8'], 'endpoint': 'https://8.8.8.8/v1'}):
            with self.subTest(fields=fields), self.assertRaisesRegex(AnalysisError, '白名单'):
                self.bridge.create_connection(values | fields)
        saved = self.bridge.create_connection(values | {'allowed_public_hosts': ['MODEL.EXAMPLE.']})
        self.assertEqual(saved['allowed_public_hosts'], ['model.example'])
        with self.assertRaisesRegex(AnalysisError, '白名单'):
            self.bridge.update_connection(saved['id'], {'endpoint': 'https://model.example.other/v1'})
        with patch('xarchive.ai_bridge.socket.getaddrinfo', return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 443)),
        ]):
            grant = self.bridge.prepare_run(snapshot, saved['id'])

        # Legacy records did not have an allowlist and must not bypass the save policy.
        key = 'analysis_connection:' + saved['id']
        legacy = self.store.setting(key)
        legacy.pop('allowed_public_hosts')
        self.store.set_setting(key, legacy)
        with patch('xarchive.ai_bridge.socket.getaddrinfo', side_effect=AssertionError('must block before DNS')):
            self.assertEqual(self.bridge.test_connection(saved['id'])['error_code'], 'public_host_blocked')
            with self.assertRaisesRegex(AnalysisError, '白名单'):
                self.bridge.prepare_run(snapshot, saved['id'])
            with self.assertRaisesRegex(AnalysisError, '白名单'):
                self.bridge.start_run(snapshot, saved['id'], grant['confirm_token'])
        self.assertEqual(self.requests, [])

    def test_real_transport_ignores_proxy_configuration_and_never_follows_location(self):
        from xarchive.ai_bridge import AnalysisBridge
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append((self.path, self.rfile.read(int(self.headers['Content-Length']))))
                self.send_response(307)
                self.send_header('Location', '/should-not-run')
                self.end_headers()

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                endpoint = f'http://127.0.0.1:{server.server_port}/analyze'
                bridge = AnalysisBridge(self.store, self.exports, background=False)
                connection = bridge.create_connection({
                    'type': 'local_webhook', 'name': '回环夹具', 'endpoint': endpoint,
                    'allowed_local_targets': [endpoint], 'enabled': True,
                })
                self.store.set_setting('x_proxy', 'http://127.0.0.1:1')
                with patch.dict(os.environ, HTTP_PROXY='http://127.0.0.1:1', NO_PROXY=''):
                    result = bridge.test_connection(connection['id'])
                self.assertEqual(result['error_code'], 'redirect_blocked')
                self.assertEqual([path for path, _ in requests], ['/analyze'])
                self.assertEqual(json.loads(requests[0][1])['content'], 'synthetic-test')
            finally:
                server.shutdown()
                worker.join(5)


if __name__ == '__main__':
    unittest.main()
