import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// Regression: DSH rc.3 authenticates exact Fetch routes before invoking the plugin.
const home = await mkdtemp(join(tmpdir(), 'dsh-mcp-route-'));
// Client paths capture homedir() at import time. Never scan the developer's configs.
const roots = ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'COPILOT_HOME', 'DSH_HOME'];
const saved = Object.fromEntries([...roots, 'CODEX_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR'].map(key => [key, process.env[key]]));
delete process.env.CODEX_HOME;
for (const key of roots) process.env[key] = home;
delete process.env.DSH_PROFILE_DIR;
delete process.env.DSH_PROFILE;
const { apply, inject } = await import('../vendor/mcp/lib/index.js');

after(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

const base = '/api/dsh-mcp-manager';
function mount({ tools, configEditor, workspaceRegistry, available = true, includeProjectScope = false } = {}) {
  const routes = new Map();
  const disposers = [];
  const connection = available ? { fetch: { register(route) {
    assert.ok(!routes.has(route.path), `duplicate ${route.path}`);
    routes.set(route.path, route);
    return async () => { routes.delete(route.path); };
  } } } : undefined;
  const ctx = {
    connection, tools, configEditor, workspaceRegistry,
    get(name) { return this[name]; },
    effect(fn) { disposers.push(fn()); },
  };
  apply(ctx, { includeProjectScope });
  return {
    routes,
    async dispose() { for (const off of disposers) await off(); },
    async call(path, init) {
      const req = new Request(`http://localhost${base}/${path}`, init);
      const route = routes.get(new URL(req.url).pathname);
      assert.ok(route, `missing authenticated route: ${path}`);
      assert.ok(route.methods.includes(req.method));
      return route.fetch(req);
    },
  };
}

// small/spec — the settings API must remain available without publishing the manager in chat.
test('MCP manager serves settings without registering mcp_manage', async () => {
  const registrations = [];
  const route = mount({
    tools: {
      register(tool) { registrations.push(tool.name); return () => {}; },
      schemas: () => [{ name: 'mcp__example__lookup' }],
    },
    configEditor: { configuration: () => [{
      entry: { id: 'example', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: { serverName: 'example' },
    }] },
  });
  const res = await route.call('state');
  const payload = await res.json();
  assert.equal(res.status, 200);
  const server = payload.data.servers.find(item => item.name === 'example');
  assert.equal(server?.load.status, 'loaded');
  assert.equal(server.load.toolCount, 1);
  assert.ok(!registrations.includes('mcp_manage'), 'mcp_manage must not be registered');
});

// DSH 0.3/0.4 expose live tools through tools.getAll(), not tools.schemas().
test('MCP load status reads the live registry through tools.getAll', async t => {
  const manager = mount({
    tools: {
      register(tool) { return () => {}; },
      getAll: () => [{ name: 'other_tool' }, { name: 'mcp__example__lookup' }, { name: 'mcp__example__fetch' }],
    },
    configEditor: { configuration: () => [{
      entry: { id: 'example', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: { serverName: 'example' },
    }] },
  });
  t.after(manager.dispose);
  const payload = await (await manager.call('state')).json();
  const server = payload.data.servers.find(item => item.name === 'example');
  assert.equal(server?.load.status, 'loaded');
  assert.equal(server.load.toolCount, 2);
  assert.equal(server.load.registry, true);
  assert.equal(payload.data.loadSummary.registry, true);
});

// DSH 0.4 removed Workspace.path; roots come from the main environment of each workspace.
test('project-scope scan resolves DSH 0.4 workspace environments and keeps 0.3 paths', async t => {
  const dir = join(home, 'workspace-040');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.mcp.json'), JSON.stringify({
    mcpServers: { project_demo: { command: 'example', args: [] } },
  }));
  const resolved = [];
  const shapes = [
    {
      list: () => [{ id: 'w1', defaultEnvironmentId: 'env-main' }],
      environments: { mainDirectory(id) { resolved.push(id); return dir; } },
    },
    { list: () => [{ path: dir, cwd: dir }] },
  ];
  for (const workspaceRegistry of shapes) {
    const manager = mount({
      includeProjectScope: true,
      workspaceRegistry,
      tools: { register() { return () => {}; }, getAll: () => [] },
      configEditor: { configuration: () => [] },
    });
    t.after(manager.dispose);
    const { data } = await (await manager.call('state')).json();
    const source = data.sources.find(item => item.path === join(dir, '.mcp.json'));
    assert.ok(source, `project source missing for registry shape ${JSON.stringify(data.sources)}`);
    assert.ok(source.servers.some(server => server.name === 'project_demo'));
  }
  assert.deepEqual(resolved, ['env-main']);
});

test('MCP only mounts authenticated routes and releases them on unload', async () => {
  assert.ok(inject.includes('connection'));
  assert.ok(!inject.includes('webServer'));
  assert.equal(mount({ available: false }).routes.size, 0);
  const manager = mount();
  const res = await manager.call('clients');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(Array.isArray((await res.json()).data.clients));
  for (const path of ['state', 'history', 'clients']) {
    assert.equal((await manager.call(path, { method: 'HEAD' })).status, 200);
  }
  await manager.dispose();
  assert.equal(manager.routes.size, 0);
});

const headers = { 'content-type': 'application/json', 'x-dsh-mcp-manager': '1' };
// Regression: external MCP clients were missing from the settings scan.
test('settings list Codex TOML servers read-only without revealing HTTP credentials', async t => {
  const dir = join(home, '.codex');
  await mkdir(dir);
  await writeFile(join(dir, 'config.toml'), `[mcp_servers.local]
command = "example"
enabled = false
[mcp_servers.remote]
url = "https://example.invalid"
[mcp_servers.remote.http_headers]
Authorization = "Bearer synthetic-secret"
`);
  const manager = mount();
  t.after(manager.dispose);
  const { data } = await (await manager.call('state')).json();
  const source = data.sources.find(s => s.clientId === 'codex');
  assert.equal(source?.readOnly, true);
  assert.deepEqual(source.servers.map(s => [s.name, s.transport, s.enabled]),
    [['local', 'stdio', false], ['remote', 'http-stream', true]]);
  assert.ok(source.servers[1].server.headers.Authorization);
  assert.ok(!JSON.stringify(data).includes('synthetic-secret'));
});

test('settings keep Antigravity global, legacy and plugin sources separate', async t => {
  const manager = mount();
  t.after(manager.dispose);
  const scan = async () => (await (await manager.call('state')).json()).data.sources
    .filter(s => s.clientId === 'antigravity');
  assert.deepEqual(await scan(), []);
  for (const folder of ['config', 'antigravity', 'config/plugins/demo']) {
    const dir = join(home, '.gemini', folder);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mcp_config.json'), JSON.stringify({
      mcpServers: { sample: { serverUrl: 'https://example.invalid' } },
    }));
  }
  const sources = await scan();
  assert.equal(sources.length, 3);
  assert.equal(new Set(sources.map(s => s.path)).size, 3);
  assert.ok(sources.every(s => s.readOnly && s.servers[0].transport === 'http-stream'));
  assert.match(sources.find(s => s.path.includes('demo')).clientLabel.en, /demo/);
});

test('MCP actions reject unguarded, malformed and oversized writes before dispatch', async () => {
  const manager = mount();
  for (const path of ['scan','probe','apply','add','remove','sync','snippet','reveal','toggle','restore','retry','dsh-options','history']) {
    const res = await manager.call(path, { method: 'POST', headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'error.proto.guard');
  }
  const post = (body, h = headers) => manager.call('add', { method: 'POST', headers: h, body });
  assert.equal((await post('{}', {})).status, 415);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('x'.repeat(2 * 1024 * 1024 + 1))).status, 413);
  const history = await manager.call('history', { method: 'POST', headers, body: '{}' });
  assert.deepEqual(await history.json(), await (await manager.call('history')).json());
});

// A 0.4 workspace with a defaultEnvironmentId must never fall back to stale path/cwd.
test('project-scope scan ignores unresolved DSH 0.4 environments even when stale paths exist', async t => {
  const stale = join(home, 'stale-workspace');
  await mkdir(stale, { recursive: true });
  await writeFile(join(stale, '.mcp.json'), JSON.stringify({
    mcpServers: { stale_demo: { command: 'example', args: [] } },
  }));
  const item = { id: 'w-broken', defaultEnvironmentId: 'env-main', path: stale, cwd: stale };
  const registries = [
    { list: () => [item] },
    { list: () => [item], environments: {} },
    { list: () => [item], environments: { mainDirectory() { throw new Error('environment unavailable'); } } },
    { list: () => [item], environments: { mainDirectory() { return ''; } } },
    { list: () => [item], environments: { mainDirectory() { return '   '; } } },
  ];
  for (const workspaceRegistry of registries) {
    const manager = mount({
      includeProjectScope: true,
      workspaceRegistry,
      tools: { register() { return () => {}; }, getAll: () => [] },
      configEditor: { configuration: () => [] },
    });
    t.after(manager.dispose);
    const { data } = await (await manager.call('state')).json();
    assert.ok(!data.sources.some(source => source.path === join(stale, '.mcp.json')),
      `stale workspace root was adopted: ${JSON.stringify(data.sources)}`);
    assert.ok(!data.servers.some(server => server.name === 'stale_demo'));
  }
});
