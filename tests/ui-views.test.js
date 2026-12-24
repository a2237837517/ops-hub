import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const webSrc = path.join(ROOT, 'web', 'src');

test('前端模块注册表覆盖现有全部功能页面，且每个模块都有对应视图', () => {
  const registry = fs.readFileSync(path.join(webSrc, 'modules', 'index.js'), 'utf8');
  for (const id of ['clients', 'proxy', 'downloads', 'revoked', 'settings']) {
    assert.match(registry, new RegExp(`id: '${id}'`), `模块注册表缺少 ${id}`);
  }
  const views = fs.readdirSync(path.join(webSrc, 'views'));
  for (const name of ['ClientsView', 'ProxyView', 'DownloadsView', 'RevokedView', 'SettingsView', 'LoginView']) {
    assert.ok(views.includes(`${name}.vue`), `缺少视图 ${name}.vue`);
  }
});

test('前端使用相对资源路径，兼容 /ops/ 反代子路径', () => {
  const viteConfig = fs.readFileSync(path.join(ROOT, 'web', 'vite.config.js'), 'utf8');
  assert.match(viteConfig, /base:\s*'\.\/'/, 'Vite base 必须是相对路径 ./，否则子路径部署会白屏');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  assert.match(indexHtml, /<div id="app"><\/div>/);
});

test('Hub 静态托管 Vue 构建产物，并保留 /downloads 安装包地址', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src', 'hub', 'server.js'), 'utf8');
  assert.match(server, /app\.use\('\/downloads',\s*express\.static\([^\)]*public['"],\s*'downloads'/);
  assert.match(server, /express\.static\(path\.join\(PROJECT_ROOT,\s*'web',\s*'dist'\)/);
  assert.match(server, /res\.sendFile\(path\.join\(PROJECT_ROOT,\s*'web',\s*'dist',\s*'index\.html'\)\)/);
});

test('页面布局具备顶栏、左侧菜单、右侧内容与内容区标签栏', () => {
  const layout = fs.readFileSync(path.join(webSrc, 'components', 'layout', 'AppLayout.vue'), 'utf8');
  assert.match(layout, /class="app-header"/);
  assert.match(layout, /<a-layout-sider/);
  assert.match(layout, /<a-menu/);
  assert.match(layout, /class="page-tabs-bar"/);
  assert.match(layout, /<router-view/);
});
