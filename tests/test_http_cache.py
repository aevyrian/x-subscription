import hashlib
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.testclient import TestClient
from PIL import Image
from starlette.staticfiles import StaticFiles


class HttpCacheTests(unittest.TestCase):
    def setUp(self):
        from xarchive.http_cache import (
            SelectiveGZipMiddleware, cached_bytes_response, cached_file_response, strong_etag,
        )

        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.video = folder / 'video.mp4'
        self.video.write_bytes(b'0123456789')
        self.script = b'/* cache fixture */\n' * 200
        self.css = b'body{color:green}\n' * 150
        (folder / 'app.js').write_bytes(self.script)
        (folder / 'site.css').write_bytes(self.css)
        (folder / 'unlisted.txt').write_bytes(self.script)
        app = FastAPI()
        app.add_middleware(SelectiveGZipMiddleware)

        @app.api_route('/video', methods=['GET', 'HEAD'])
        def video(req: Request):
            return cached_file_response(req, self.video, vary='Origin', cache_control='private, max-age=3600')

        @app.get('/strong')
        def strong(req: Request):
            return cached_file_response(req, self.video, etag=strong_etag('video-v1'))

        @app.api_route('/svg', methods=['GET', 'HEAD', 'POST'])
        def svg(req: Request):
            return cached_bytes_response(req, b'<svg/>', media_type='image/svg+xml', vary='Origin')

        @app.get('/static/cached.js')
        def cacheable(req: Request):
            return cached_file_response(req, folder / 'app.js', etag=strong_etag('script-v1'), vary='Origin')

        @app.get('/')
        def home():
            return HTMLResponse('home' * 800)

        @app.get('/api/v1/posts')
        def posts():
            return JSONResponse({'items': ['post'] * 300}, headers={'ETag': '"list-v1"', 'Vary': 'Origin'})

        @app.get('/api/v1/tags')
        def tags():
            return JSONResponse({'items': []})

        @app.get('/api/v1/bloggers')
        def streaming():
            return StreamingResponse(iter([b'x' * 512, b'y' * 512, b'z' * 210]), media_type='application/json')

        @app.get('/api/v1/tasks')
        def preencoded():
            return Response(b'{}', media_type='application/json', headers={'Content-Encoding': 'identity'})

        @app.get('/api/v1/tasks/overview')
        def non_success():
            return Response(b'[]' * 1600, status_code=403, media_type='application/json')

        @app.get('/api/v1/storage/summary')
        def unexpected_binary():
            return Response(b'x' * 1600, media_type='application/octet-stream')

        def not_compressed():
            return {'sensitive': 'a' * 3000}

        for path in ('/api/v1/auth/login', '/api/v1/settings', '/api/v1/accounts', '/api/v1/clients',
                     '/api/v1/backups', '/api/v1/backups/example/download', '/api/v1/media/123',
                     '/api/v1/avatars/example', '/s/example', '/integrations/xarchive.user.js', '/api/v1/posts/1'):
            app.add_api_route(path, not_compressed)
        app.mount('/static', StaticFiles(directory=folder))
        self.app = app
        self.client = self.enterContext(TestClient(app))

    def test_etag_parser_accepts_weak_lists_wildcards_and_commas_inside_opaque_tags(self):
        from xarchive.http_cache import etag_matches

        for header in ('"noise", W/"a,b" ', 'W/"a,b"', ' * ', ', , W/"a,b",'):
            self.assertTrue(etag_matches(header, '"a,b"'), header)
        for header in (' W/"a" , "b"', 'garbage"a,b"', '"a,b" garbage', '*, "a,b"', None):
            self.assertFalse(etag_matches(header, 'W/"a,b"'), header)

    def test_file_etag_304_contains_cache_headers_and_is_invalidated_by_same_size_edit(self):
        first = self.client.get('/video')
        etag = first.headers['ETag']
        self.assertTrue(etag.startswith('W/"'))
        for method in ('GET', 'HEAD'):
            cached = self.client.request(method, '/video', headers={'If-None-Match': f'"old", {etag}'})
            self.assertEqual((cached.status_code, cached.content), (304, b''))
            self.assertEqual(cached.headers['ETag'], etag)
            self.assertEqual(cached.headers['Cache-Control'], 'private, max-age=3600')
            self.assertEqual(cached.headers['Vary'], 'Origin')
        self.assertEqual(self.client.get('/video', headers={'If-None-Match': '"wrong"'}).status_code, 200)
        self.assertEqual(self.client.get('/video', headers={'If-None-Match': '*', 'If-Match': '"other"'}).status_code, 200)
        old = self.video.stat()
        self.video.write_bytes(b'abcdefghij')
        os.utime(self.video, ns=(old.st_atime_ns, old.st_mtime_ns + 2_000_000_000))
        changed = self.client.get('/video', headers={'If-None-Match': etag})
        self.assertEqual((changed.status_code, changed.content), (200, b'abcdefghij'))
        self.assertNotEqual(changed.headers['ETag'], etag)

    def test_byte_response_uses_sha256_and_never_returns_304_for_post(self):
        original = self.client.get('/svg')
        etag = '"' + hashlib.sha256(b'<svg/>').hexdigest() + '"'
        self.assertEqual(original.headers['ETag'], etag)
        cached = self.client.get('/svg', headers={'If-None-Match': f'W/{etag}'})
        self.assertEqual((cached.status_code, cached.content), (304, b''))
        self.assertEqual(cached.headers['Vary'], 'Origin')
        self.assertEqual(cached.headers['Cache-Control'], 'private, no-cache')
        self.assertEqual(self.client.post('/svg', headers={'If-None-Match': etag}).status_code, 200)

    def test_same_size_and_mtime_content_change_never_reuses_etag(self):
        for replace, size in ((False, 10), (True, 10), (False, 300_000), (True, 300_000)):
            with self.subTest(replace=replace, size=size):
                self.video.write_bytes(b'a' * size)
                original = self.video.stat()
                etag = self.client.get('/video').headers['ETag']
                target = self.video.with_suffix('.new') if replace else self.video
                target.write_bytes(b'b' * size)
                os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
                if replace:
                    target.replace(self.video)
                current = self.video.stat()
                self.assertEqual((current.st_size, current.st_mtime_ns), (original.st_size, original.st_mtime_ns))
                response = self.client.get('/video', headers={'If-None-Match': etag})
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.content == b'b' * size)
                self.assertNotEqual(response.headers['ETag'], etag)

    def test_metadata_change_invalidates_default_file_etag(self):
        original_mode = self.video.stat().st_mode
        etag = self.client.get('/video').headers['ETag']
        try:
            self.video.chmod(0o444)
            response = self.client.get('/video', headers={'If-None-Match': etag})
            self.assertEqual(response.status_code, 200)
            self.assertNotEqual(response.headers['ETag'], etag)
        finally:
            self.video.chmod(original_mode)

    def test_native_range_and_416_preserved_but_weak_if_range_falls_back_to_full(self):
        response = self.client.get('/video', headers={'Range': 'bytes=2-5'})
        self.assertEqual((response.status_code, response.content), (206, b'2345'))
        self.assertEqual(response.headers['Content-Range'], 'bytes 2-5/10')
        self.assertEqual(response.headers['Accept-Ranges'], 'bytes')
        self.assertEqual(response.headers['Cache-Control'], 'private, max-age=3600')
        invalid = self.client.get('/video', headers={'Range': 'bytes=99-100'})
        self.assertEqual(invalid.status_code, 416)
        self.assertEqual(invalid.headers['Content-Range'], 'bytes */10')
        self.assertEqual(invalid.headers['ETag'], response.headers['ETag'])
        for tag in (response.headers['ETag'], response.headers['ETag'][2:], '"different"'):
            full = self.client.get('/video', headers={'Range': 'bytes=2-5', 'If-Range': tag, 'If-None-Match': '*'})
            self.assertEqual((full.status_code, full.content), (200, b'0123456789'))
        for tag, status in (('"video-v1"', 206), ('W/"video-v1"', 200)):
            self.assertEqual(self.client.get('/strong', headers={'Range': 'bytes=2-5', 'If-Range': tag}).status_code, status)

    def test_whitelist_gzip_negotiation_merges_vary_and_weakens_transformed_etag(self):
        for path in ('/', '/api/v1/posts?offset=0', '/static/app.js', '/static/site.css', '/static/cached.js'):
            with self.subTest(path=path):
                gzip_response = self.client.get(path, headers={'Accept-Encoding': 'br, GZip;q=0.5'})
                plain = self.client.get(path, headers={'Accept-Encoding': 'gzip; q=0, *;q=1'})
                self.assertEqual(gzip_response.headers['Content-Encoding'], 'gzip')
                self.assertIn('Accept-Encoding', gzip_response.headers['Vary'])
                self.assertNotIn('Content-Encoding', plain.headers)
                self.assertIn('Accept-Encoding', plain.headers['Vary'])
                self.assertEqual(gzip_response.content, plain.content)
                if 'ETag' in plain.headers:
                    self.assertEqual(gzip_response.headers['ETag'], 'W/' + plain.headers['ETag'])
        compressed = self.client.get('/static/cached.js', headers={'Accept-Encoding': 'gzip'})
        self.assertEqual(compressed.headers['Vary'], 'Origin, Accept-Encoding')
        revalidated = self.client.get('/static/cached.js', headers={
            'Accept-Encoding': 'gzip', 'If-None-Match': compressed.headers['ETag'],
        })
        self.assertEqual((revalidated.status_code, revalidated.content), (304, b''))
        self.assertEqual(revalidated.headers['ETag'], compressed.headers['ETag'])
        self.assertEqual(revalidated.headers['Vary'], 'Origin, Accept-Encoding')

    def test_sensitive_small_unlisted_preencoded_and_range_responses_stay_uncompressed(self):
        for path in ('/api/v1/auth/login', '/api/v1/backups', '/api/v1/backups/example/download',
                     '/api/v1/media/123', '/api/v1/avatars/example', '/s/example', '/integrations/xarchive.user.js',
                     '/api/v1/settings', '/api/v1/accounts', '/api/v1/clients', '/api/v1/posts/1',
                     '/static/unlisted.txt', '/api/v1/tags', '/api/v1/tasks/overview', '/api/v1/storage/summary'):
            self.assertNotIn('Content-Encoding', self.client.get(path, headers={'Accept-Encoding': 'gzip'}).headers, path)
        for encoding in ('*', 'x-gzip', 'br', 'gzip;q=0', 'gzip; q=0.000'):
            self.assertNotIn('Content-Encoding', self.client.get('/api/v1/posts', headers={'Accept-Encoding': encoding}).headers)
        self.assertEqual(self.client.get('/api/v1/tasks').headers['Content-Encoding'], 'identity')
        partial = self.client.get('/static/cached.js', headers={'Range': 'bytes=1-10', 'Accept-Encoding': 'gzip'})
        self.assertEqual((partial.status_code, partial.content), (206, self.script[1:11]))
        self.assertNotIn('Content-Encoding', partial.headers)

    def test_gzip_streams_unknown_length_and_handles_asgi_pathsend(self):
        async def with_pathsend(scope, receive, send):
            if scope['type'] == 'http':
                scope['extensions']['http.response.pathsend'] = {}
            await self.app(scope, receive, send)

        with TestClient(with_pathsend) as client:
            response = client.get('/static/app.js', headers={'Accept-Encoding': 'gzip'})
        self.assertEqual(response.headers['Content-Encoding'], 'gzip')
        self.assertEqual(response.content, self.script)
        streamed = self.client.get('/api/v1/bloggers', headers={'Accept-Encoding': 'gzip'})
        self.assertEqual(streamed.headers['Content-Encoding'], 'gzip')
        self.assertNotIn('Content-Length', streamed.headers)
        self.assertEqual(streamed.content, b'x' * 512 + b'y' * 512 + b'z' * 210)


class ArchiveMediaCacheTests(unittest.TestCase):
    def setUp(self):
        from xarchive.app import create_app

        folder = self.enterContext(tempfile.TemporaryDirectory())
        with patch.dict(os.environ, {'XARCHIVE_SHARE_ORIGIN': 'https://share.example.test'}):
            self.app = create_app(folder, run_worker=False)
        self.store = self.app.state.store
        self.client = self.enterContext(TestClient(self.app))
        self.assertEqual(self.client.post('/api/v1/auth/setup', json={'password': 'local-test-only'}).status_code, 200)
        self.store.execute("INSERT INTO posts(id,user,url,added) VALUES ('1','test','https://x.com/test/status/1',0)")

    def media(self, filename, kind, content=None):
        path = self.store.downloads / filename
        if content is None:
            Image.new('RGB', (40, 20), 'blue').save(path)
        else:
            path.write_bytes(content)
        self.store.execute("INSERT INTO media(id,post_id,path,kind,size) VALUES (1,'1',?,?,?)",
                           (filename, kind, path.stat().st_size))
        return path

    def test_thumbnail_http_etag_and_mtime_stay_stable_after_repeated_lru_hits(self):
        self.media('image.png', 'image')
        service = self.app.state.media_assets
        path = service.get_thumbnail(1)
        mtime = path.stat().st_mtime_ns
        url = '/api/v1/media/1/thumb'
        first = self.client.get(url)
        self.assertEqual(first.status_code, 200)
        etag = first.headers['ETag']
        now = time.time_ns()
        for delay in (75, 150):
            future = now + delay * 1_000_000_000
            with patch('xarchive.media_assets.time.time', return_value=future / 1_000_000_000), \
                    patch('xarchive.media_assets.time.time_ns', return_value=future):
                cached = self.client.get(url, headers={'If-None-Match': etag})
            self.assertEqual((cached.status_code, cached.headers['ETag']), (304, etag))
            self.assertEqual(path.stat().st_mtime_ns, mtime)
        self.assertEqual(etag, '"' + hashlib.sha256(first.content).hexdigest() + '"')

    def test_unavailable_previews_are_omitted_from_feed_and_return_404(self):
        self.media('video.mp4', 'video', b'0123456789')
        with patch('xarchive.media_assets.shutil.which', return_value=None):
            feed = self.client.get('/api/v1/posts').json()
            self.assertNotIn('poster_url', feed['items'][0]['media'][0])
            self.assertEqual(self.client.get('/api/v1/media/1/thumb').status_code, 404)

    def test_private_and_shared_media_validate_replacement_range_and_revocation(self):
        path = self.media('video.mp4', 'video', b'0123456789')
        public_url = urlsplit(self.client.post('/api/v1/posts/1/share').json()['url']).path + '/media/1'
        private_url = '/api/v1/media/1'
        visitor = self.enterContext(TestClient(self.app))
        routes = ((self.client, private_url), (visitor, public_url))
        tags = [client.get(url).headers['ETag'] for client, url in routes]
        original = path.stat()
        path.write_bytes(b'abcdefghij')
        os.utime(path, ns=(original.st_atime_ns, original.st_mtime_ns))
        for (client, url), etag in zip(routes, tags):
            changed = client.get(url, headers={'If-None-Match': etag, 'Range': 'bytes=2-5'})
            self.assertEqual((changed.status_code, changed.content), (206, b'cdef'))
            self.assertNotEqual(changed.headers['ETag'], etag)
            self.assertEqual(changed.headers['Content-Range'], 'bytes 2-5/10')
            self.assertEqual(client.get(url, headers={'Range': 'bytes=20-21'}).status_code, 416)
        etag = visitor.get(public_url).headers['ETag']
        self.assertEqual(self.client.delete('/api/v1/posts/1/share').status_code, 200)
        self.assertEqual(visitor.get(public_url, headers={'If-None-Match': etag}).status_code, 404)


if __name__ == '__main__':
    unittest.main()
