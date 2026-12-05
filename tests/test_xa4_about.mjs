import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../xarchive/static/management.js', import.meta.url), 'utf8');

function harness(search, settings = {}) {
  const requests = [];
  const context = vm.createContext({
    URLSearchParams, window: {}, document: {addEventListener() {}},
    location: {search}, localStorage: {getItem: () => null}, renderSequence: 1, state: {}, settings: {},
    icon: () => '', esc: value => String(value ?? '').replace(/[<>&"]/g, c =>
      ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;'})[c]),
    api: async (path, method) => {
      requests.push([path, method]);
      assert.equal(path, '/settings');
      return settings;
    },
  });
  vm.runInContext(source, context);
  return {requests, run: code => vm.runInContext(code, context)};
}

test('关于直接接在阅读后，可从现有设置索引定位，不改旧分组顺序和存储旧链接', async () => {
  const m = harness('?view=settings&section=product-info');
  const html = await m.run('renderSettings()');
  assert.deepEqual([...html.matchAll(/data-settings="([^"]+)"/g)].map(row => row[1]),
    ['accounts', 'capture', 'schedule', 'ai', 'scriptcat', 'storage', 'appearance', 'product-info']);
  assert.match(html, /data-settings="product-info" aria-current="page"/);
  const hits = JSON.parse(m.run("JSON.stringify(managementSettingsMatches('更新记录'))"));
  assert.ok(hits.some(hit => hit.group === 'product-info' && hit.field === 'settings-release-notes'));
  assert.equal(harness('?view=settings&section=about').run('managementSettingsGroup()'), 'storage');
});

test('关于使用设置返回的双版本，介绍和变更可读，不发额外请求', async () => {
  const m = harness('?view=settings&section=product-info', {
    site_version: '12.34.56', scriptcat_version: '7.8.9', data_dir: 'do-not-render',
  });
  const html = await m.run('renderSettings()');
  assert.match(html, /<h2[^>]*>关于<\/h2>/);
  assert.match(html, /<h3[^>]*>版本介绍<\/h3>/);
  assert.match(html, /<h3[^>]*>版本更新<\/h3>/);
  assert.match(html, /12\.34\.56/);
  assert.match(html, /7\.8\.9/);
  assert.match(html, /本站可安装/);
  for (const text of ['XA-1', 'XA-2', 'XA-3', 'XA-4', 'XA-5', '冷却', '鉴权', '索引', '本地媒体', '批量', '工作台']) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /do-not-render|\s(?:style|on\w+)=|<script\b/);
  assert.deepEqual(m.requests, [['/settings', 'GET']]);
});

test('无构建版本时说明未标记，不凭空补版本；接口文字不能变成节点', async () => {
  const missing = await harness('?section=product-info').run('renderSettings()');
  assert.match(missing, /未标记/);
  assert.match(missing, /暂无法读取/);
  const suspicious = await harness('?section=product-info', {
    site_version: '<img src=x>', scriptcat_version: '"><script>fixture</script>',
  }).run('renderSettings()');
  assert.doesNotMatch(suspicious, /<img|<script>/);
});
