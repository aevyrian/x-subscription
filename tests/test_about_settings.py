import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from xarchive.app import create_app


class AboutSettingsTest(unittest.TestCase):
    def client(self, build_version):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        with patch.dict(os.environ, {'XARCHIVE_VERSION': build_version}):
            app = create_app(temp, run_worker=False)
        return self.enterContext(TestClient(app))

    def test_about_versions_use_build_and_the_unchanged_install_response(self):
        client = self.client('12.34.56')
        install = client.get('/integrations/xarchive.user.js')
        self.assertEqual(install.status_code, 200)
        self.assertEqual(len(install.content), 43038)
        self.assertEqual(hashlib.sha256(install.content).hexdigest(),
                         '455976186912281ab068bba9146f935029d26fd4f4102d7468cdda289c594d40')
        self.assertEqual(install.content, (Path(__file__).resolve().parents[1] /
                         'xarchive/integration/xarchive.user.js').read_bytes())
        self.assertEqual(client.get('/api/v1/settings').status_code, 401)
        self.assertEqual(client.post('/api/v1/auth/setup', json={'password': 'fixture-only-password'}).status_code, 200)
        response = client.get('/api/v1/settings')
        self.assertEqual(response.status_code, 200)
        versions = {k: v for k, v in response.json().items() if k in ('site_version', 'scriptcat_version')}
        self.assertEqual(versions, {'site_version': '12.34.56', 'scriptcat_version': '1.5.0'})
        self.assertIn(b'// @version      ' + versions['scriptcat_version'].encode(), install.content)
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_missing_or_invalid_build_version_is_not_a_release_or_a_path(self):
        for value in ('', '/fixture/private/path?<html>'):
            with self.subTest(value=value):
                client = self.client(value)
                self.assertEqual(client.post('/api/v1/auth/setup', json={'password': 'fixture-only-password'}).status_code, 200)
                response = client.get('/api/v1/settings')
                self.assertEqual(response.status_code, 200)
                self.assertIn('site_version', response.json())
                self.assertIsNone(response.json()['site_version'])
                if value:
                    self.assertNotIn(value.encode(), response.content)

    def test_settings_shell_preserves_csp_and_loads_external_assets(self):
        client = self.client('12.34.56')
        response = client.get('/?view=settings&section=product-info')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers['content-security-policy'],
                         "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; "
                         "script-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
        self.assertRegex(response.text, r'<script src="/static/management\.js\?[^"]+" defer></script>')
        self.assertNotRegex(response.text, r'<style\b|<script(?!\s+src=)[\s>]|<(?!script\b)[^>]*\s(?:style|on\w+)=')
