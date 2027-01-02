import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';

const home = await mkdtemp(join(tmpdir(), 'dsh-mcp-ondemand-'));
const roots = ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'COPILOT_HOME', 'DSH_HOME'];
const saved = Object.fromEntries([...roots, 'CODEX_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR'].map(key => [key, process.env[key]]));
delete process.env.CODEX_HOME;
for (const key of roots) process.env[key] = home;
delete process.env.DSH_PROFILE_DIR;
delete process.env.DSH_PROFILE;

const { apply } = await import('../vendor/mcp/lib/index.js');
const { decodeDshEntry, dshSnippet, encodeDshEntry, updateDshRowOptions, upsertDshServer } = await import('../vendor/mcp/lib/dsh.js');
const { readDshPatchServers, removeDshPatchServer, renderInsertItem, setDshPatchDisabled, updateDshPatchOptions, writeDshPatchServer } = await import('../vendor/mcp/lib/dsh-patch.js');
const { decodeEntry, definitionHash, dshMountName, encodeEntry, redactServer, sameDefinition } = await import('../vendor/mcp/lib/canonical.js');
const { CLIENT_BY_ID } = await import('../vendor/mcp/lib/adapters.js');
const { indexLiveTools, isLoaderTool, loadRecord } = await import('../vendor/mcp/lib/load.js');
const { addServers, applyServerToTarget, syncServer, updateDshOptions } = await import('../vendor/mcp/lib/ops.js');
const { scanAll } = await import('../vendor/mcp/lib/scan.js');
const { createStore } = await import('../vendor/mcp/lib/store.js');

after(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

const headers = { 'content-type': 'application/json', 'x-dsh-mcp-manager': '1' };
const base = '/api/dsh-mcp-manager';
const fakeVal = (...parts) => parts.join('-');

function mountHost({ tools, configEditor, profileDir, workspaceRegistry, pluginManager, includeProjectScope = false, retryTimeoutMs } = {}) {
  const routes = new Map();
  const disposers = [];
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return async () => { routes.delete(route.path); };
        },
      },
    },
    tools,
    configEditor,
    workspaceRegistry,
    pluginManager,
    profileContext: profileDir ? { dir: profileDir } : undefined,
    get(key) { return this[key]; },
    effect(fn) { disposers.push(fn()); },
  };
  apply(ctx, { includeProjectScope, ...(retryTimeoutMs !== undefined ? { retryTimeoutMs } : {}) });
  return {
    async dispose() { for (const off of disposers) await off(); },
    async call(path, init) {
      const req = new Request(`http://localhost${base}/${path}`, init);
      const route = routes.get(new URL(req.url).pathname);
      assert.ok(route, `missing route: ${path}`);
      return route.fetch(req);
    },
  };
}

function makeFakeEditor(initialRows) {
  const rows = initialRows.map(row => {
    const inherited = structuredClone(row.inherited ?? {});
    const override = structuredClone(row.override ?? {});
    const entry = structuredClone(row.entry);
    const hasExplicitConfig = Object.prototype.hasOwnProperty.call(row.entry?.options ?? {}, 'config');
    const live = hasExplicitConfig ? row.entry.options.config : (Object.keys(override).length ? override : inherited);
    entry.options = { ...(entry.options ?? {}), config: structuredClone(live) };
    return { entry, inherited, override };
  });
  const edits = [];
  const applyEdit = async (method, entry, change) => {
    const row = rows.find(item => item.entry.id === entry.id);
    assert.ok(row, `missing row ${entry.id}`);
    const current = structuredClone(row.entry.options.config ?? {});
    const inherited = structuredClone(row.inherited);
    const next = change(current, inherited);
    edits.push({ method, id: entry.id, next: structuredClone(next) });
    row.entry.options.config = structuredClone(next);
    row.override = isDeepStrictEqual(next, row.inherited) ? {} : structuredClone(next);
  };
  return {
    rows,
    edits,
    configuration: () => rows.map(row => ({
      entry: row.entry,
      inherited: structuredClone(row.inherited),
      override: structuredClone(row.override),
    })),
    async edit(entry, change) {
      await applyEdit('edit', entry, change);
    },
    async editRow(entry, change) {
      await applyEdit('editRow', entry, change);
    },
  };
}

test('dsh encode/decode handles stdio and streamable-http defaults cleanly without polluting extra', () => {
  const stdioDefault = decodeDshEntry({ id: 's1' }, {
    serverName: 'alpha',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'demo'],
    env: { API_TOKEN: fakeVal('super', 'placeholder', 'value', '1234') },
  });
  assert.equal(stdioDefault.toolLoading, 'eager');
  assert.equal(stdioDefault.catalogDescriptionMaxLength, 160);
  assert.deepEqual(stdioDefault.dshOptions, {
    toolLoading: 'eager',
    catalogDescriptionMaxLength: 160,
    explicit: { toolLoading: false, catalogDescriptionMaxLength: false },
  });
  assert.equal('toolLoading' in stdioDefault.extra, false);
  assert.equal('catalogDescriptionMaxLength' in stdioDefault.extra, false);
  const encodedDefault = encodeDshEntry(stdioDefault);
  assert.equal('toolLoading' in encodedDefault, false);
  assert.equal('catalogDescriptionMaxLength' in encodedDefault, false);

  const httpOnDemand = decodeDshEntry({ id: 'h1' }, {
    serverName: 'beta',
    transport: 'streamable-http',
    url: 'https://example.invalid/mcp',
    headers: { Authorization: 'Bearer top-secret-token-5678' },
    toolLoading: 'on-demand',
    catalogDescriptionMaxLength: 120,
    failOnStartupError: true,
  });
  assert.equal(httpOnDemand.transport, 'http-stream');
  assert.equal(httpOnDemand.toolLoading, 'on-demand');
  assert.equal(httpOnDemand.catalogDescriptionMaxLength, 120);
  assert.deepEqual(httpOnDemand.dshOptions.explicit, {
    toolLoading: true,
    catalogDescriptionMaxLength: true,
  });
  assert.equal('toolLoading' in httpOnDemand.extra, false);
  assert.equal('catalogDescriptionMaxLength' in httpOnDemand.extra, false);
  const encodedHttp = encodeDshEntry(httpOnDemand);
  assert.equal(encodedHttp.transport, 'streamable-http');
  assert.equal(encodedHttp.toolLoading, 'on-demand');
  assert.equal(encodedHttp.catalogDescriptionMaxLength, 120);
  assert.equal(encodedHttp.failOnStartupError, true);

  assert.doesNotMatch(dshSnippet(stdioDefault), /toolLoading|catalogDescriptionMaxLength/);
  assert.match(dshSnippet(httpOnDemand), /toolLoading: "on-demand"/);
  assert.match(dshSnippet(httpOnDemand), /catalogDescriptionMaxLength: 120/);
});

test('upsertDshServer and updateDshRowOptions clear stale values and override inherited non-defaults without losing secrets', async () => {
  const k9999 = fakeVal('sample', 'placeholder', '9999');
  const editor = makeFakeEditor([
    {
      entry: { id: 'mcp-stale', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: { serverName: 'stale', transport: 'stdio', command: 'node' },
      override: {
        serverName: 'stale',
        transport: 'stdio',
        command: 'node',
        env: { API_KEY: k9999 },
        toolLoading: 'on-demand',
        catalogDescriptionMaxLength: 100,
      },
    },
    {
      entry: { id: 'mcp-inh', disabled: true, options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: {
        serverName: 'inh',
        transport: 'streamable-http',
        url: 'https://example.invalid/mcp',
        headers: { Authorization: 'Bearer inherited-secret-8888' },
        toolLoading: 'on-demand',
        catalogDescriptionMaxLength: 96,
      },
      override: {},
    },
  ]);

  const [staleRow, inhRow] = editor.rows;
  const resetStale = await upsertDshServer(editor, {
    server: {
      name: 'stale',
      transport: 'stdio',
      command: 'node',
      env: { API_KEY: k9999 },
      toolLoading: 'eager',
      catalogDescriptionMaxLength: 160,
    },
    previous: staleRow,
  });
  assert.equal(resetStale.ok, true);
  assert.equal('toolLoading' in staleRow.override, false);
  assert.equal('catalogDescriptionMaxLength' in staleRow.override, false);
  assert.equal(staleRow.override.env.API_KEY, k9999);

  const resetInh = await updateDshRowOptions(editor, {
    previous: inhRow,
    toolLoading: 'eager',
    catalogDescriptionMaxLength: 160,
  });
  assert.equal(resetInh.ok, true);
  assert.equal(editor.edits.at(-1).method, 'editRow');
  assert.equal(inhRow.override.toolLoading, 'eager');
  assert.equal(inhRow.override.catalogDescriptionMaxLength, 160);
  assert.equal(inhRow.override.headers.Authorization, 'Bearer inherited-secret-8888');
});

test('dsh-patch updates pending insert items cleanly and preserves secrets, comments, ordering, and overrides', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-patch-'));
  const store = createStore({ root: join(home, 'store-patch') });
  const patchPath = join(profileDir, 'cordis.patch.yml');

  const patchSampleVal = fakeVal('patch', 'placeholder', 'value', '1234');
  const initial = [
    '# user header comment',
    '- id: custom-provider',
    '  config:',
    '    baseUrl: https://provider.example',
    '- insert:',
    '    - id: mcp-pending_srv',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "pending_srv"',
    '        transport: "stdio"',
    '        command: "npx"',
    '        cwd: "/tmp/work"',
    '        env:',
    `          SECRET_TOKEN: "${patchSampleVal}"`,
    '          toolLoading: "keep-env-entry"',
    '- id: mcp-pending_srv',
    '  disabled: true',
    '',
  ].join('\n');
  await writeFile(patchPath, initial, 'utf8');

  const enable = updateDshPatchOptions({
    serverName: 'pending_srv',
    toolLoading: 'on-demand',
    catalogDescriptionMaxLength: 110,
    store,
    profileDir,
  });
  assert.equal(enable.ok, true);
  assert.equal(enable.changed, true);

  let text = await readFile(patchPath, 'utf8');
  assert.match(text, /^# user header comment\n- id: custom-provider/m);
  assert.match(text, /toolLoading: "keep-env-entry"/);
  assert.match(text, /^        toolLoading: "on-demand"$/m);
  assert.match(text, /^        catalogDescriptionMaxLength: 110$/m);
  assert.match(text, /- id: mcp-pending_srv\n  disabled: true/);

  const parsed = readDshPatchServers(profileDir);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].toolLoading, 'on-demand');
  assert.equal(parsed[0].catalogDescriptionMaxLength, 110);
  assert.equal(parsed[0].env.SECRET_TOKEN, patchSampleVal);
  assert.equal(parsed[0].env.toolLoading, 'keep-env-entry');
  assert.equal(parsed[0].cwd, '/tmp/work');
  assert.equal(parsed[0].enabled, false);

  const partial = updateDshPatchOptions({
    serverName: 'pending_srv',
    catalogDescriptionMaxLength: 90,
    store,
    profileDir,
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.toolLoading, 'on-demand');
  assert.equal(partial.catalogDescriptionMaxLength, 90);

  const reset = updateDshPatchOptions({
    serverName: 'pending_srv',
    toolLoading: 'eager',
    catalogDescriptionMaxLength: 160,
    store,
    profileDir,
  });
  assert.equal(reset.ok, true);
  assert.equal(reset.changed, true);
  text = await readFile(patchPath, 'utf8');
  assert.equal(text, initial);

  const noOp = updateDshPatchOptions({
    serverName: 'pending_srv',
    toolLoading: 'eager',
    catalogDescriptionMaxLength: 160,
    store,
    profileDir,
  });
  assert.equal(noOp.ok, true);
  assert.equal(noOp.changed, false);

  const rendered = renderInsertItem({
    name: 'fresh',
    transport: 'http-stream',
    url: 'https://example.invalid/mcp',
    toolLoading: 'on-demand',
    catalogDescriptionMaxLength: 88,
  });
  assert.match(rendered.text, /toolLoading: "on-demand"/);
  assert.match(rendered.text, /catalogDescriptionMaxLength: 88/);
  const written = writeDshPatchServer({
    server: { name: 'fresh', transport: 'http-stream', url: 'https://example.invalid/mcp' },
    store,
    profileDir,
  });
  assert.equal(written.ok, true);
  assert.equal(readDshPatchServers(profileDir).find(s => s.name === 'fresh').toolLoading, 'eager');
});

test('dsh-options route enforces validation, ignores forged redacted body.server, handles CJK patch rows, and preserves secrets', async t => {
  const profileDir = await mkdtemp(join(home, 'profile-route-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const displayName = '示例服务';
  const mountName = dshMountName(displayName);
  const v5555 = fakeVal('patch', 'sample', 'value', '5555');
  const v7777 = fakeVal('live', 'sample', 'value', '7777');
  const store = createStore({ root: join(home, 'mcp-manager') });
  writeDshPatchServer({
    server: { name: mountName, transport: 'stdio', command: 'npx', env: { MY_SECRET: v5555 } },
    store,
    profileDir,
  });
  store.recordOwnership({
    serverName: mountName,
    displayName,
    clientId: 'dsh',
    path: '(profile composition)',
    scope: 'profile',
    fingerprint: '00000000',
  });

  const editor = makeFakeEditor([
    {
      entry: { id: 'mcp-live_srv', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: { serverName: 'live_srv', transport: 'stdio', command: 'node' },
      override: {
        serverName: 'live_srv',
        transport: 'stdio',
        command: 'node',
        env: { API_TOKEN: v7777 },
        toolLoading: 'on-demand',
        catalogDescriptionMaxLength: 100,
      },
    },
  ]);

  const cursorDir = join(home, '.cursor');
  await mkdir(cursorDir, { recursive: true });
  await writeFile(join(cursorDir, 'mcp.json'), JSON.stringify({
    mcpServers: { unmounted_only: { command: 'node', args: ['a.js'] } },
  }));

  const manager = mountHost({
    profileDir,
    configEditor: editor,
    tools: { getAll: () => [{ name: 'mcp__live_srv__load_tools' }] },
  });
  t.after(manager.dispose);

  const post = (action, body) => manager.call(action, { method: 'POST', headers, body: JSON.stringify(body) });

  // Invalid values rejected with 400.
  for (const bad of [
    { name: 'live_srv' },
    { name: 'live_srv', toolLoading: 'lazy' },
    { name: 'live_srv', toolLoading: '' },
    { name: 'live_srv', toolLoading: null },
    { name: 'live_srv', toolLoading: true },
    { name: 'live_srv', catalogDescriptionMaxLength: 3 },
    { name: 'live_srv', catalogDescriptionMaxLength: 0 },
    { name: 'live_srv', catalogDescriptionMaxLength: -1 },
    { name: 'live_srv', catalogDescriptionMaxLength: 12.5 },
    { name: 'live_srv', catalogDescriptionMaxLength: '160' },
    { name: 'live_srv', catalogDescriptionMaxLength: null },
    { name: 'live_srv', catalogDescriptionMaxLength: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const res = await post('dsh-options', bad);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }

  // Unmounted server returns 409.
  const notMounted = await post('dsh-options', { name: 'unmounted_only', toolLoading: 'on-demand' });
  assert.equal(notMounted.status, 409);
  assert.equal((await notMounted.json()).code, 'error.dsh.notMounted');

  // Boundary values accepted: 4, 80, 160, 200, 4096.
  for (const len of [4, 80, 200, 4096]) {
    const res = await post('dsh-options', { name: 'live_srv', catalogDescriptionMaxLength: len });
    assert.equal(res.status, 200, `expected 200 for len=${len}`);
    assert.equal((await res.json()).data.catalogDescriptionMaxLength, len);
  }

  // Reset to default while passing forged redacted body.server: secret survives & response stays masked.
  const resetRes = await post('dsh-options', {
    name: 'live_srv',
    toolLoading: 'eager',
    catalogDescriptionMaxLength: 160,
    server: { name: 'live_srv', env: { API_TOKEN: 'live••••7777' } },
  });
  assert.equal(resetRes.status, 200);
  const resetPayload = await resetRes.json();
  assert.equal(editor.rows[0].override.env.API_TOKEN, v7777);
  assert.equal('toolLoading' in editor.rows[0].override, false);
  assert.equal('catalogDescriptionMaxLength' in editor.rows[0].override, false);
  assert.ok(!JSON.stringify(resetPayload).includes(v7777));
  const liveNode = resetPayload.data.state.servers.find(item => item.name === 'live_srv');
  assert.equal(liveNode.dshOptions.toolLoading, 'eager');
  assert.equal(liveNode.dshOptions.catalogDescriptionMaxLength, 160);

  // opApply validates options and keeps known secrets untouched.
  const badApply = await post('apply', {
    name: 'live_srv',
    target: { clientId: 'dsh', scope: 'profile' },
    toolLoading: 'bogus',
  });
  assert.equal(badApply.status, 400);
  const goodApply = await post('apply', {
    name: 'live_srv',
    target: { clientId: 'dsh', scope: 'profile' },
    toolLoading: 'on-demand',
    server: { name: 'live_srv', command: 'node', env: { API_TOKEN: 'bad••••mask' } },
  });
  assert.equal(goodApply.status, 200);
  assert.equal(editor.rows[0].override.env.API_TOKEN, v7777);
  assert.equal(editor.rows[0].override.toolLoading, 'on-demand');

  // opAdd forwards dshOptions and rejects invalid values before writing.
  const badAdd = await post('add', {
    target: { clientId: 'dsh', scope: 'profile' },
    config: { mcpServers: { bad_added: { command: 'node', toolLoading: 'lazy' } } },
  });
  assert.equal(badAdd.status, 400);
  const badAddOpts = await post('add', {
    target: { clientId: 'dsh', scope: 'profile' },
    dshOptions: { catalogDescriptionMaxLength: 3 },
    config: { mcpServers: { bad_added: { command: 'node' } } },
  });
  assert.equal(badAddOpts.status, 400);
  const goodAdd = await addServers(
    { store, configEditor: editor, profileDir },
    {
      target: { clientId: 'dsh', scope: 'profile' },
      dshOptions: { toolLoading: 'on-demand', catalogDescriptionMaxLength: 100 },
      config: { mcpServers: { added_default: { command: 'node' }, added_override: { command: 'node', toolLoading: 'eager' } } },
    },
  );
  assert.equal(goodAdd.ok, true);
  const patchItems = readDshPatchServers(profileDir);
  assert.equal(patchItems.find(s => s.name === 'added_default').toolLoading, 'on-demand');
  assert.equal(patchItems.find(s => s.name === 'added_default').catalogDescriptionMaxLength, 100);
  assert.equal(patchItems.find(s => s.name === 'added_override').toolLoading, 'eager');
  assert.equal(patchItems.find(s => s.name === 'added_override').catalogDescriptionMaxLength, 100);

  // CJK pending patch row updated through dsh-options.
  const cjkRes = await post('dsh-options', {
    name: displayName,
    toolLoading: 'on-demand',
    catalogDescriptionMaxLength: 140,
  });
  assert.equal(cjkRes.status, 200);
  const cjkPayload = await cjkRes.json();
  assert.equal(cjkPayload.data.via, 'patch');
  assert.match(await readFile(patchPath, 'utf8'), new RegExp(`id: mcp-${mountName}`));
  assert.equal(readDshPatchServers(profileDir).find(s => s.name === mountName).env.MY_SECRET, v5555);
  assert.equal(readDshPatchServers(profileDir).find(s => s.name === mountName).toolLoading, 'on-demand');
  assert.equal(readDshPatchServers(profileDir).find(s => s.name === mountName).catalogDescriptionMaxLength, 140);
});

test('DSH on-demand fields never leak into other client dialects or trigger drift', async t => {
  const sharedDir = join(home, 'dialect-test');
  const cursorPath = join(sharedDir, 'cursor.json');
  const claudePath = join(sharedDir, 'claude.json');
  const opencodePath = join(sharedDir, 'opencode.json');
  const vscodePath = join(sharedDir, 'vscode.json');
  await mkdir(sharedDir, { recursive: true });
  for (const file of [cursorPath, claudePath, opencodePath, vscodePath]) {
    await writeFile(file, '{}', 'utf8');
  }

  const dshEager = decodeDshEntry({ id: 'shared_srv' }, {
    serverName: 'shared_srv',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'demo-mcp'],
  });
  const dshServer = decodeDshEntry({ id: 'shared_srv' }, {
    serverName: 'shared_srv',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'demo-mcp'],
    toolLoading: 'on-demand',
    catalogDescriptionMaxLength: 120,
  });
  const poisoned = {
    ...dshServer,
    extra: { ...dshServer.extra, toolLoading: 'on-demand', catalogDescriptionMaxLength: 120 },
  };
  const peer = decodeEntry('shared_srv', {
    command: 'npx',
    args: ['-y', 'demo-mcp'],
    timeoutMs: 60000,
    toolLoading: 'on-demand',
    catalogDescriptionMaxLength: 120,
  }, CLIENT_BY_ID.get('cursor').dialect);

  assert.equal('toolLoading' in peer.extra, false);
  assert.equal('catalogDescriptionMaxLength' in peer.extra, false);
  assert.equal(sameDefinition(dshEager, dshServer), true);
  assert.equal(definitionHash(dshEager), definitionHash(dshServer));
  assert.equal(sameDefinition(dshServer, peer), true);
  assert.equal(definitionHash(dshServer), definitionHash(peer));
  assert.equal(definitionHash(poisoned), definitionHash(peer));

  for (const id of ['cursor', 'claude-code', 'opencode', 'vscode']) {
    const encoded = encodeEntry(poisoned, CLIENT_BY_ID.get(id).dialect);
    assert.equal('toolLoading' in encoded, false, `${id} leaked toolLoading`);
    assert.equal('catalogDescriptionMaxLength' in encoded, false, `${id} leaked catalogDescriptionMaxLength`);
  }

  const store = createStore({ root: join(home, 'store-dialect') });
  const syncResult = await syncServer({ store }, {
    server: poisoned,
    targets: [
      { clientId: 'cursor', scope: 'global', path: cursorPath },
      { clientId: 'claude-code', scope: 'global', path: claudePath },
      { clientId: 'opencode', scope: 'global', path: opencodePath },
      { clientId: 'vscode', scope: 'global', path: vscodePath },
    ],
  });
  assert.equal(syncResult.ok, true);
  for (const file of [cursorPath, claudePath, opencodePath, vscodePath]) {
    const raw = await readFile(file, 'utf8');
    assert.doesNotMatch(raw, /toolLoading|catalogDescriptionMaxLength/);
  }

  // Real scan reports zero drift between DSH on-demand and Cursor entry.
  const cursorGlobal = join(home, '.cursor');
  await mkdir(cursorGlobal, { recursive: true });
  await writeFile(join(cursorGlobal, 'mcp.json'), JSON.stringify({
    mcpServers: { shared_srv: { command: 'npx', args: ['-y', 'demo-mcp'], timeoutMs: 60000 } },
  }));
  const manager = mountHost({
    configEditor: makeFakeEditor([{
      entry: { id: 'mcp-shared_srv', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: {
        serverName: 'shared_srv',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'demo-mcp'],
        toolLoading: 'on-demand',
        catalogDescriptionMaxLength: 100,
      },
      override: {},
    }]),
    tools: { getAll: () => [{ name: 'mcp__shared_srv__load_tools' }] },
  });
  t.after(manager.dispose);
  const { data } = await (await manager.call('state')).json();
  const node = data.servers.find(item => item.name === 'shared_srv');
  assert.deepEqual(node.drift, []);
  assert.equal(node.load.status, 'loaded');
  assert.equal(node.load.onDemand, true);
  assert.equal(node.load.toolCount, 0);
  assert.equal(node.dshOptions.toolLoading, 'on-demand');
  assert.equal(node.dshOptions.catalogDescriptionMaxLength, 100);
});

test('load.js recognizes mcp__<mount>__load_tools and disambiguates underscore mount names', () => {
  assert.equal(isLoaderTool('mcp__demo__load_tools', 'demo'), true);
  assert.equal(isLoaderTool('mcp__demo__other', 'demo'), false);
  const counts = indexLiveTools(
    [
      'mcp__a__load_tools',
      'mcp__a__b__load_tools',
      'mcp__a__b__ping',
      'mcp__eager__one',
    ],
    ['a', 'a__b', 'eager'],
  );

  assert.deepEqual(loadRecord({ mountName: 'a', mounted: true, enabled: true, pending: false, counts, registry: true }), {
    mountName: 'a', status: 'loaded', ready: true, toolCount: 0, onDemand: true, registry: true,
  });
  assert.deepEqual(loadRecord({ mountName: 'a__b', mounted: true, enabled: true, pending: false, counts, registry: true }), {
    mountName: 'a__b', status: 'loaded', ready: true, toolCount: 1, onDemand: true, registry: true,
  });
  assert.deepEqual(loadRecord({ mountName: 'eager', mounted: true, enabled: true, pending: false, counts, registry: true }), {
    mountName: 'eager', status: 'loaded', ready: true, toolCount: 1, onDemand: false, registry: true,
  });
  assert.equal(loadRecord({ mountName: 'a', mounted: true, enabled: false, pending: false, counts, registry: true }).onDemand, false);
  assert.equal(loadRecord({ mountName: 'a', mounted: true, enabled: true, pending: true, counts, registry: true }).onDemand, false);
  assert.equal(loadRecord({ mountName: 'missing', mounted: true, enabled: true, pending: false, counts, registry: true }).status, 'failed');
  assert.equal(loadRecord({ mountName: 'missing', mounted: true, enabled: true, pending: false, counts, registry: true }).onDemand, false);
  assert.equal(loadRecord({ mountName: 'a', mounted: true, enabled: true, pending: false, counts: null, registry: false }).onDemand, false);
});

async function mountMcpUi(localeName, initialState) {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const hooks = [];
  const effects = [];
  const requests = [];
  let controls = [];
  let index = 0;
  let bundle;
  let entry;

  const window = {
    __ModuleLoader__: { load: value => { bundle = value; } },
    addEventListener() {},
    removeEventListener() {},
    confirm: () => true,
  };
  const fetch = async (url, init) => {
    const pathname = new URL(url, 'http://localhost').pathname;
    if (pathname.endsWith('/state')) return Response.json({ ok: true, data: initialState });
    const body = init?.body ? JSON.parse(init.body) : {};
    requests.push({ pathname, body });
    return Response.json({ ok: true, data: { via: 'loader', state: initialState } });
  };
  vm.runInNewContext(source, { window, fetch, Headers, URL, URLSearchParams, setTimeout, clearTimeout, console });

  const react = {
    createElement: (component, props, ...children) => ({ ...(props ?? {}), component, children: children.flat() }),
    useState(initial) {
      const key = index++;
      if (!(key in hooks)) hooks[key] = typeof initial === 'function' ? initial() : initial;
      return [hooks[key], value => { hooks[key] = typeof value === 'function' ? value(hooks[key]) : value; }];
    },
    useRef: value => (hooks[index++] ??= { current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const key = index++;
      const prev = hooks[key];
      if (!deps || !prev || deps.some((v, i) => v !== prev[i])) effects.push(fn);
      hooks[key] = deps;
    },
  };
  const client = bundle.factory(name => (name === 'react' ? react : { Input: () => null }));
  const ctx = {
    effect: fn => fn(),
    locale: { register() {}, getLocale: () => ({ active: localeName }) },
    slots: { inject: (_, fn) => fn(), register: (_, fn) => { entry = fn; } },
  };
  client.apply(ctx);

  function render() {
    controls = [];
    index = 0;
    const root = entry({});
    const mcpNode = root.children[3].children[0];
    const page = mcpNode.component(mcpNode);
    function collect(node) {
      if (Array.isArray(node)) { node.forEach(collect); return; }
      if (!node || typeof node !== 'object') return;
      if (typeof node.component === 'function') {
        collect(node.component(node));
        return;
      }
      controls.push(node);
      if (node.children) collect(node.children);
    }
    collect(page);
    effects.splice(0).forEach(fn => fn());
  }

  async function act(fn) {
    await fn();
    render();
    await new Promise(resolve => setImmediate(resolve));
    render();
  }

  render();
  await act(() => {});
  return { getControls: () => controls, requests, act };
}

test('built client.js renders On-demand labels, validates and saves DSH options only for DSH targets', async () => {
  const sampleState = {
    clients: [
      { id: 'dsh', label: { en: 'DeepSeek Harness', zh: 'DeepSeek Harness' }, order: 5, format: 'entry', managed: true, readOnly: false, canWrite: true, installed: true, locations: [{ scope: 'profile', path: '(profile composition)' }] },
      { id: 'cursor', label: { en: 'Cursor', zh: 'Cursor' }, order: 72, format: 'json', managed: false, readOnly: false, canWrite: true, installed: true, locations: [{ scope: 'global', path: '/tmp/cursor.json' }] },
    ],
    sources: [
      {
        id: 'dsh:profile:(profile composition)', clientId: 'dsh', clientLabel: { en: 'DeepSeek Harness' }, scope: 'profile', path: '(profile composition)', format: 'composition', exists: true, serverCount: 2,
        servers: [
          { name: 'od_ready', transport: 'stdio', enabled: true, entryId: 'e1', server: { command: 'node', args: [] } },
          { name: 'od_two', transport: 'stdio', enabled: true, entryId: 'e2', server: { command: 'node', args: [] } },
        ],
      },
      {
        id: 'cursor:global:/tmp/cursor.json', clientId: 'cursor', clientLabel: { en: 'Cursor' }, scope: 'global', path: '/tmp/cursor.json', format: 'json', exists: true, serverCount: 1,
        servers: [
          { name: 'cursor_only', transport: 'stdio', enabled: true, entryId: null, server: { command: 'node', args: [] } },
        ],
      },
    ],
    servers: [
      {
        name: 'od_ready', transport: 'stdio', enabled: true, clientCount: 1, clients: ['dsh'],
        load: { mountName: 'od_ready', status: 'loaded', toolCount: 0, onDemand: true, registry: true },
        dshOptions: { toolLoading: 'on-demand', catalogDescriptionMaxLength: 160, explicit: { toolLoading: true, catalogDescriptionMaxLength: false } },
        targets: [{ clientId: 'dsh', clientLabel: { en: 'DeepSeek Harness' }, scope: 'profile', path: '(profile composition)', enabled: true, entryId: 'e1', dshOptions: { toolLoading: 'on-demand', catalogDescriptionMaxLength: 160 } }],
        canonical: { name: 'od_ready', transport: 'stdio', command: 'node', args: [], env: {}, headers: {}, enabled: true },
      },
      {
        name: 'od_two', transport: 'stdio', enabled: true, clientCount: 1, clients: ['dsh'],
        load: { mountName: 'od_two', status: 'loaded', toolCount: 2, onDemand: true, registry: true },
        dshOptions: { toolLoading: 'on-demand', catalogDescriptionMaxLength: 120, explicit: { toolLoading: true, catalogDescriptionMaxLength: true } },
        targets: [{ clientId: 'dsh', clientLabel: { en: 'DeepSeek Harness' }, scope: 'profile', path: '(profile composition)', enabled: true, entryId: 'e2', dshOptions: { toolLoading: 'on-demand', catalogDescriptionMaxLength: 120 } }],
        canonical: { name: 'od_two', transport: 'stdio', command: 'node', args: [], env: {}, headers: {}, enabled: true },
      },
      {
        name: 'cursor_only', transport: 'stdio', enabled: true, clientCount: 1, clients: ['cursor'],
        load: { mountName: null, status: 'absent', toolCount: 0, onDemand: false, registry: true },
        targets: [{ clientId: 'cursor', clientLabel: { en: 'Cursor' }, scope: 'global', path: '/tmp/cursor.json', enabled: true, entryId: null }],
        canonical: { name: 'cursor_only', transport: 'stdio', command: 'node', args: [], env: {}, headers: {}, enabled: true },
      },
    ],
    literalSecrets: [],
    warnings: [],
    loadSummary: { mounted: 2, loaded: 2, failed: 0, off: 0, pending: 0, unknown: 0, registry: true },
  };

  for (const [localeName, readyText, twoText, saveText, errText] of [
    ['zh', '按需就绪', '按需就绪 · 2 个工具', '保存', '请输入大于等于 4 的整数。'],
    ['en', 'On-demand', 'On-demand · 2 tools', 'Save', 'Enter an integer of at least 4.'],
  ]) {
    const ui = await mountMcpUi(localeName, sampleState);
    // Expand DSH source card.
    const dshToggle = ui.getControls().find(c => c.className === 'mcpm-source-toggle');
    await ui.act(() => dshToggle.onClick());
    const tags = ui.getControls().filter(c => c.className === 'mcpm-tag ok').flatMap(c => c.children);
    assert.ok(tags.includes(readyText), `missing ${readyText} in ${JSON.stringify(tags)}`);
    assert.ok(tags.includes(twoText), `missing ${twoText} in ${JSON.stringify(tags)}`);
    assert.ok(!tags.some(text => /1 tools|1 个工具/.test(String(text))));

    // Open detail modal for DSH server.
    const openRow = ui.getControls().find(c => c.className === 'mcpm-row-copy');
    await ui.act(() => openRow.onClick());
    const numInput = () => ui.getControls().find(c => c.className === 'mcpm-input-num');
    assert.ok(numInput(), 'DSH detail modal must show catalog length input');

    // Invalid value (< 4) shows inline error and sends no API call.
    await ui.act(() => numInput().onChange({ target: { value: '3' } }));
    const saveBtn = () => ui.getControls().find(c => c.children.includes(saveText));
    await ui.act(() => saveBtn().onClick());
    assert.equal(ui.requests.length, 0);
    assert.ok(ui.getControls().some(c => c.className === 'mcpm-form-error' && c.children.includes(errText)));

    // Valid update posts whitelisted payload to dsh-options.
    await ui.act(() => numInput().onChange({ target: { value: '120' } }));
    await ui.act(() => saveBtn().onClick());
    assert.equal(ui.requests.length, 1);
    assert.deepEqual(ui.requests[0], {
      pathname: '/api/dsh-mcp-manager/dsh-options',
      body: { name: 'od_ready', toolLoading: 'on-demand', catalogDescriptionMaxLength: 120, reveal: false },
    });

    // Cursor-only server detail modal hides DSH options.
    const closeBtn = ui.getControls().find(c => c.className === 'mcpm-btn sm quiet' && c.children.includes(localeName === 'zh' ? '关闭' : 'Close'));
    await ui.act(() => closeBtn.onClick());
    const cursorToggle = ui.getControls().filter(c => c.className === 'mcpm-source-toggle')[1];
    await ui.act(() => cursorToggle.onClick());
    const cursorRow = ui.getControls().filter(c => c.className === 'mcpm-row-copy').find(c => c.children.some(child => child?.title === 'cursor_only'));
    await ui.act(() => cursorRow.onClick());
    assert.equal(numInput(), undefined, 'Cursor-only modal must not show DSH options');

    // Add modal shows DSH options for DSH and hides for Cursor.
    const closeCursor = ui.getControls().find(c => c.className === 'mcpm-btn sm quiet' && c.children.includes(localeName === 'zh' ? '关闭' : 'Close'));
    await ui.act(() => closeCursor.onClick());
    const addBtn = ui.getControls().find(c => c.className === 'mcpm-btn primary');
    await ui.act(() => addBtn.onClick());
    assert.ok(numInput(), 'Add modal must show DSH options for DSH target');
    const targetSelect = ui.getControls().find(c => c.className === 'mcpm-select' && c.value === 'dsh');
    await ui.act(() => targetSelect.onChange({ target: { value: 'cursor' } }));
    assert.equal(numInput(), undefined, 'Add modal must hide DSH options for Cursor target');
  }
});

// Finding #3: full-replacement configEditor semantics must not resurrect removed inherited fields or leak old headers.
test('configEditor full replacement does not resurrect removed inherited keys or leak headers across URL changes', async () => {
  const editor = makeFakeEditor([
    {
      entry: { id: 'mcp-no-resurrect', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: {
        serverName: 'no_resurrect',
        transport: 'stdio',
        command: 'node',
        env: { OLD: '1' },
        toolLoading: 'on-demand',
        catalogDescriptionMaxLength: 100,
      },
      override: {
        serverName: 'no_resurrect',
        transport: 'stdio',
        command: 'node',
      },
    },
    {
      entry: { id: 'mcp-http-move', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: {
        serverName: 'http_move',
        transport: 'streamable-http',
        url: 'https://old.example.invalid/mcp',
        headers: { Authorization: 'Bearer old-secret-header-1234' },
      },
      override: {
        serverName: 'http_move',
        transport: 'streamable-http',
        url: 'https://old.example.invalid/mcp',
        headers: { Authorization: 'Bearer old-secret-header-1234' },
      },
    },
  ]);

  const res = await updateDshRowOptions(editor, {
    previous: editor.rows[0],
    catalogDescriptionMaxLength: 90,
  });
  assert.equal(res.ok, true);
  assert.equal('env' in editor.rows[0].entry.options.config, false);
  assert.equal(editor.rows[0].entry.options.config.toolLoading, 'eager');
  assert.equal(editor.rows[0].entry.options.config.catalogDescriptionMaxLength, 90);

  const moved = await upsertDshServer(editor, {
    previous: editor.rows[1],
    server: {
      name: 'http_move',
      transport: 'http-stream',
      url: 'https://new.example.invalid/mcp',
    },
  });
  assert.equal(moved.ok, true);
  assert.equal(editor.rows[1].entry.options.config.url, 'https://new.example.invalid/mcp');
  assert.equal('headers' in editor.rows[1].entry.options.config, false);
});

// Finding #10: CJK-named servers folded across clients keep DSH canonical and preserve on-demand options on omitted updates.
test('CJK folded server promotes DSH canonical and preserves on-demand options when peer canonical omits them', async t => {
  const displayName = '中文按需服务';
  const mountName = dshMountName(displayName);
  const cursorDir = join(home, '.cursor');
  await mkdir(cursorDir, { recursive: true });
  await writeFile(join(cursorDir, 'mcp.json'), JSON.stringify({
    mcpServers: { [displayName]: { command: 'npx', args: ['-y', 'cjk-mcp'], timeoutMs: 60000 } },
  }));

  const editor = makeFakeEditor([{
    entry: { id: `mcp-${mountName}`, options: { name: '@deepseek-ai/dsh-mcp-client' } },
    inherited: {
      serverName: mountName,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'cjk-mcp'],
      toolLoading: 'on-demand',
      catalogDescriptionMaxLength: 72,
    },
    override: {},
  }]);
  const store = createStore({ root: join(home, 'store-cjk-fold') });
  const scanned = scanAll({ store, configEditor: editor, tools: { getAll: () => [{ name: `mcp__${mountName}__load_tools` }] } });
  const folded = scanned.servers.find(item => item.name === displayName);
  assert.ok(folded);
  assert.equal(folded.dshOptions.toolLoading, 'on-demand');
  assert.equal(folded.dshOptions.catalogDescriptionMaxLength, 72);
  assert.equal(folded.canonical.mountName, mountName);
  assert.equal(folded.canonical.toolLoading, 'on-demand');
  assert.equal(folded.canonical.catalogDescriptionMaxLength, 72);
  assert.deepEqual(folded.drift, []);

  // Direct upsert with a peer canonical lacking DSH options preserves on-demand / 72.
  const peerCanonical = { name: displayName, transport: 'stdio', command: 'npx', args: ['-y', 'cjk-mcp'] };
  const up = await upsertDshServer(editor, { previous: editor.rows[0], server: peerCanonical });
  assert.equal(up.ok, true);
  assert.equal(editor.rows[0].entry.options.config.toolLoading, 'on-demand');
  assert.equal(editor.rows[0].entry.options.config.catalogDescriptionMaxLength, 72);

  // Applying via opApply with omitted options also preserves on-demand / 72.
  const manager = mountHost({ configEditor: editor, tools: { getAll: () => [{ name: `mcp__${mountName}__load_tools` }] } });
  t.after(manager.dispose);
  const applyRes = await manager.call('apply', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: displayName, target: { clientId: 'dsh', scope: 'profile' } }),
  });
  assert.equal(applyRes.status, 200);
  assert.equal(editor.rows[0].entry.options.config.toolLoading, 'on-demand');
  assert.equal(editor.rows[0].entry.options.config.catalogDescriptionMaxLength, 72);

  // Pending patch update with a peer canonical lacking DSH options also preserves on-demand / 72.
  const profileDir = await mkdtemp(join(home, 'profile-cjk-preserve-'));
  const patchStore = createStore({ root: join(home, 'store-cjk-patch') });
  writeDshPatchServer({
    server: {
      name: mountName,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'cjk-mcp'],
      toolLoading: 'on-demand',
      catalogDescriptionMaxLength: 72,
    },
    store: patchStore,
    profileDir,
  });
  const patchApply = await applyServerToTarget(
    { store: patchStore, configEditor: makeFakeEditor([]), profileDir },
    { clientId: 'dsh', scope: 'profile', server: peerCanonical },
  );
  assert.equal(patchApply.ok, true);
  const pending = readDshPatchServers(profileDir).find(item => item.name === mountName);
  assert.equal(pending.toolLoading, 'on-demand');
  assert.equal(pending.catalogDescriptionMaxLength, 72);
});

// Findings #11 & #12: quote-aware YAML parsing, flow refusal, 0o600 permissions, backup abort, and lock conflict.
test('dsh-patch handles YAML comments/quoted keys, refuses flow config, preserves 0o600, aborts on backup failure, and detects locks', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-safe-patch-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const store = createStore({ root: join(home, 'store-safe-patch') });

  // Commented & quoted keys survive updates without duplicates.
  const commentedYaml = [
    '- insert:',
    '    - id: mcp-commented',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "commented"',
    '        transport: "stdio"',
    '        command: "npx"',
    '        toolLoading: "on-demand" # keep this note',
    '',
  ].join('\n');
  await writeFile(patchPath, commentedYaml, 'utf8');
  await chmod(patchPath, 0o600);
  const parsedCommented = readDshPatchServers(profileDir).find(item => item.name === 'commented');
  assert.equal(parsedCommented.toolLoading, 'on-demand');

  const lenUpdate = updateDshPatchOptions({ serverName: 'commented', catalogDescriptionMaxLength: 96, store, profileDir });
  assert.equal(lenUpdate.ok, true);
  let content = await readFile(patchPath, 'utf8');
  assert.match(content, /toolLoading: "on-demand" # keep this note/);
  assert.match(content, /catalogDescriptionMaxLength: 96/);
  assert.equal((await stat(patchPath)).mode & 0o777, 0o600);

  // Quoted key updates in place without creating a duplicate key.
  const quotedYaml = [
    '- insert:',
    '    - id: mcp-quoted',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "quoted"',
    '        transport: "stdio"',
    '        command: "npx"',
    '        "toolLoading": "on-demand" # quoted note',
    '',
  ].join('\n');
  await writeFile(patchPath, quotedYaml, 'utf8');
  await chmod(patchPath, 0o600);
  const quotedUpdate = updateDshPatchOptions({ serverName: 'quoted', toolLoading: 'on-demand', catalogDescriptionMaxLength: 88, store, profileDir });
  assert.equal(quotedUpdate.ok, true);
  content = await readFile(patchPath, 'utf8');
  assert.equal((content.match(/toolLoading/g) ?? []).length, 1);
  assert.match(content, /toolLoading: "on-demand" # quoted note/);
  const quotedReset = updateDshPatchOptions({ serverName: 'quoted', toolLoading: 'eager', catalogDescriptionMaxLength: 160, store, profileDir });
  assert.equal(quotedReset.ok, true);
  content = await readFile(patchPath, 'utf8');
  assert.doesNotMatch(content, /toolLoading|catalogDescriptionMaxLength/);

  // Flow config refuses with error.dsh.unparseablePatch without modifying file.
  const flowYaml = [
    '- insert:',
    '    - id: mcp-flow',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config: { serverName: "flow", transport: "stdio", command: "npx" }',
    '',
  ].join('\n');
  await writeFile(patchPath, flowYaml, 'utf8');
  const flowRes = updateDshPatchOptions({ serverName: 'flow', toolLoading: 'on-demand', store, profileDir });
  assert.equal(flowRes.ok, false);
  assert.equal(flowRes.code, 'error.dsh.unparseablePatch');
  assert.equal(await readFile(patchPath, 'utf8'), flowYaml);

  // Backup failure aborts without touching disk.
  await writeFile(patchPath, commentedYaml, 'utf8');
  const throwingStore = { backup() { throw new Error('disk full'); } };
  const failBackup1 = updateDshPatchOptions({ serverName: 'commented', catalogDescriptionMaxLength: 80, store: throwingStore, profileDir });
  assert.equal(failBackup1.ok, false);
  assert.equal(failBackup1.code, 'error.dsh.backupFailed');
  assert.equal(await readFile(patchPath, 'utf8'), commentedYaml);

  const falseStore = { backup: () => ({ ok: false, error: 'backup denied' }) };
  const failBackup2 = updateDshPatchOptions({ serverName: 'commented', catalogDescriptionMaxLength: 80, store: falseStore, profileDir });
  assert.equal(failBackup2.ok, false);
  assert.equal(failBackup2.code, 'error.dsh.backupFailed');
  assert.equal(await readFile(patchPath, 'utf8'), commentedYaml);

  // Active lock files return error.dsh.conflict.
  const patchLock = `${patchPath}.lock`;
  await writeFile(patchLock, 'pid', 'utf8');
  try {
    const locked1 = updateDshPatchOptions({ serverName: 'commented', catalogDescriptionMaxLength: 80, store, profileDir });
    assert.equal(locked1.ok, false);
    assert.equal(locked1.code, 'error.dsh.conflict');
  } finally {
    await unlink(patchLock);
  }
  const hostLock = join(profileDir, 'package.json.lock');
  await writeFile(hostLock, 'pid', 'utf8');
  try {
    const locked2 = updateDshPatchOptions({ serverName: 'commented', catalogDescriptionMaxLength: 80, store, profileDir });
    assert.equal(locked2.ok, false);
    assert.equal(locked2.code, 'error.dsh.conflict');
  } finally {
    await unlink(hostLock);
  }

  // Newly created patch file gets 0o600 permissions.
  const freshDir = await mkdtemp(join(home, 'profile-fresh-perm-'));
  const created = writeDshPatchServer({
    server: { name: 'new_perm', transport: 'stdio', command: 'npx' },
    store,
    profileDir: freshDir,
  });
  assert.equal(created.ok, true);
  assert.equal((await stat(join(freshDir, 'cordis.patch.yml'))).mode & 0o777, 0o600);
});

// Finding #13: mode-aware load attribution and waitForTools disambiguation during retry.
test('retry and scan distinguish eager load_tools, on-demand loader, and underscore mount prefixes', async t => {
  const editor = makeFakeEditor([
    {
      entry: { id: 'mcp-a', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: { serverName: 'a', transport: 'stdio', command: 'node', toolLoading: 'on-demand' },
      override: {},
    },
    {
      entry: { id: 'mcp-a__b', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: { serverName: 'a__b', transport: 'stdio', command: 'node', toolLoading: 'on-demand' },
      override: {},
    },
    {
      entry: { id: 'mcp-eager_ld', options: { name: '@deepseek-ai/dsh-mcp-client' } },
      inherited: { serverName: 'eager_ld', transport: 'stdio', command: 'node', toolLoading: 'eager' },
      override: {},
    },
  ]);

  const pluginManager = { setPluginEnabled: async () => ({ application: 'applied' }) };
  const manager = mountHost({
    configEditor: editor,
    pluginManager,
    retryTimeoutMs: 50,
    tools: {
      getAll: () => [
        { name: 'mcp__a__b__load_tools' },
        { name: 'mcp__eager_ld__load_tools' },
      ],
    },
  });
  t.after(manager.dispose);

  const { data } = await (await manager.call('state')).json();
  const nodeA = data.servers.find(item => item.name === 'a');
  const nodeAB = data.servers.find(item => item.name === 'a__b');
  const nodeEager = data.servers.find(item => item.name === 'eager_ld');
  assert.equal(nodeA.load.status, 'failed');
  assert.equal(nodeA.load.ready, false);
  assert.equal(nodeAB.load.status, 'loaded');
  assert.equal(nodeAB.load.onDemand, true);
  assert.equal(nodeAB.load.toolCount, 0);
  assert.equal(nodeAB.load.ready, true);
  assert.equal(nodeEager.load.status, 'loaded');
  assert.equal(nodeEager.load.onDemand, false);
  assert.equal(nodeEager.load.toolCount, 1);
  assert.equal(nodeEager.load.ready, true);

  // Retrying `a` must not be satisfied by `mcp__a__b__load_tools`.
  const retryA = await (await manager.call('retry', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'a' }),
  })).json();
  assert.equal(retryA.data.loaded, false);
  assert.equal(retryA.data.toolCount, 0);

  // Retrying on-demand `a__b` with only its loader reports loaded: true, toolCount: 0.
  const retryAB = await (await manager.call('retry', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'a__b' }),
  })).json();
  assert.equal(retryAB.data.loaded, true);
  assert.equal(retryAB.data.toolCount, 0);
  assert.equal(retryAB.data.load.onDemand, true);
  assert.equal(retryAB.data.load.ready, true);
});

// Finding #14: invalid object values in toolLoading / catalogDescriptionMaxLength are not hoisted and remain redacted.
test('decodeEntry refuses hoisting invalid DSH option objects so redactServer scrubs nested secrets', async t => {
  const kNest = fakeVal('sk', 'synthetic', 'nested', '123456');
  const tNest = fakeVal('tok', 'synthetic', 'nested', '999999');
  const decoded = decodeEntry('secret_opt', {
    command: 'node',
    toolLoading: { apiKey: kNest },
    catalogDescriptionMaxLength: { token: tNest },
  }, CLIENT_BY_ID.get('cursor').dialect);
  assert.equal(decoded.toolLoading, undefined);
  assert.equal(decoded.catalogDescriptionMaxLength, undefined);
  const redacted = redactServer(decoded, false);
  assert.equal(redacted.toolLoading, undefined);
  assert.equal(redacted.catalogDescriptionMaxLength, undefined);
  assert.ok(!JSON.stringify(redacted).includes(kNest));
  assert.ok(!JSON.stringify(redacted).includes(tNest));

  // opAdd targeting DSH still rejects invalid raw toolLoading with 400.
  const manager = mountHost({
    profileDir: await mkdtemp(join(home, 'profile-redact-add-')),
    configEditor: makeFakeEditor([]),
    tools: { getAll: () => [] },
  });
  t.after(manager.dispose);
  const badAdd = await manager.call('add', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      target: { clientId: 'dsh', scope: 'profile' },
      config: { mcpServers: { bad_obj: { command: 'node', toolLoading: { apiKey: kNest } } } },
    }),
  });
  assert.equal(badAdd.status, 400);
});

// Round-2 High 1: multi-entry `- insert:` blocks, empty `[]` patch files, and flow config refusal on writeDshPatchServer.
test('dsh-patch handles multi-entry insert blocks, empty [] files, and refuses flow config on write', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-multi-insert-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const store = createStore({ root: join(home, 'store-multi-insert') });

  const multi = [
    '- insert:',
    '    - id: mcp-a',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "a"',
    '        transport: "stdio"',
    '        command: "node-a"',
    '        toolLoading: "on-demand"',
    '    - id: mcp-b',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "b"',
    '        transport: "stdio"',
    '        command: "node-b"',
    '        env:',
    '          KEEP_B: "secret-b-1234"',
    '',
  ].join('\n');
  await writeFile(patchPath, multi, 'utf8');

  const both = readDshPatchServers(profileDir);
  assert.deepEqual(both.map(item => item.name), ['a', 'b']);

  const updatedOpts = updateDshPatchOptions({ serverName: 'a', catalogDescriptionMaxLength: 92, store, profileDir });
  assert.equal(updatedOpts.ok, true);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').catalogDescriptionMaxLength, 92);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'b').env.KEEP_B, 'secret-b-1234');

  const rewrittenA = writeDshPatchServer({
    server: { name: 'a', transport: 'stdio', command: 'node-a-v2' },
    store,
    profileDir,
  });
  assert.equal(rewrittenA.ok, true);
  const afterRewrite = readDshPatchServers(profileDir);
  assert.deepEqual(afterRewrite.map(item => item.name), ['a', 'b']);
  assert.equal(afterRewrite.find(item => item.name === 'a').command, 'node-a-v2');
  assert.equal(afterRewrite.find(item => item.name === 'b').env.KEEP_B, 'secret-b-1234');

  const removedA = removeDshPatchServer({ serverName: 'a', store, profileDir });
  assert.equal(removedA.ok, true);
  assert.equal(removedA.changed, true);
  const onlyB = readDshPatchServers(profileDir);
  assert.deepEqual(onlyB.map(item => item.name), ['b']);
  assert.equal(onlyB[0].env.KEEP_B, 'secret-b-1234');

  // Empty `[]\n` file produces clean YAML without `[]`.
  const emptyDir = await mkdtemp(join(home, 'profile-empty-seq-'));
  const emptyPath = join(emptyDir, 'cordis.patch.yml');
  await writeFile(emptyPath, '# empty patch\n[]\n', 'utf8');
  const addedEmpty = writeDshPatchServer({
    server: { name: 'alpha', transport: 'stdio', command: 'npx' },
    store,
    profileDir: emptyDir,
  });
  assert.equal(addedEmpty.ok, true);
  const emptyAfter = await readFile(emptyPath, 'utf8');
  assert.doesNotMatch(emptyAfter, /^\[\]/m);
  assert.match(emptyAfter, /^# empty patch\n- insert:/m);
  assert.equal(readDshPatchServers(emptyDir)[0].name, 'alpha');

  // Flow config refuses writeDshPatchServer without modifying disk.
  const flowPath = join(profileDir, 'cordis.patch.yml');
  const flowText = [
    '- insert:',
    '    - id: mcp-a',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config: { serverName: "a", transport: "stdio", command: "node" }',
    '',
  ].join('\n');
  await writeFile(flowPath, flowText, 'utf8');
  const refused = writeDshPatchServer({
    server: { name: 'a', transport: 'stdio', command: 'node-new' },
    store,
    profileDir,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'error.dsh.unparseablePatch');
  assert.equal(await readFile(flowPath, 'utf8'), flowText);
});

// Round-2 High 2: comments at col 0 / configIndent do not terminate config block, and `? toolLoading` is rejected.
test('dsh-patch skips comments inside config without duplicating keys and rejects explicit ? keys', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-comment-block-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const store = createStore({ root: join(home, 'store-comment-block') });

  const commented = [
    '- insert:',
    '    - id: mcp-cmt',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "cmt"',
    '        transport: "stdio"',
    '        command: "node"',
    '# col 0 comment',
    '      # configIndent comment',
    '        toolLoading: "on-demand"',
    '',
  ].join('\n');
  await writeFile(patchPath, commented, 'utf8');
  const res = updateDshPatchOptions({ serverName: 'cmt', catalogDescriptionMaxLength: 84, store, profileDir });
  assert.equal(res.ok, true);
  const after = await readFile(patchPath, 'utf8');
  assert.equal((after.match(/toolLoading/g) ?? []).length, 1);
  assert.match(after, /catalogDescriptionMaxLength: 84/);

  const explicitKey = [
    '- insert:',
    '    - id: mcp-qkey',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "qkey"',
    '        transport: "stdio"',
    '        command: "node"',
    '        ? toolLoading',
    '        : "on-demand"',
    '',
  ].join('\n');
  await writeFile(patchPath, explicitKey, 'utf8');
  const qRes = updateDshPatchOptions({ serverName: 'qkey', catalogDescriptionMaxLength: 84, store, profileDir });
  assert.equal(qRes.ok, false);
  assert.equal(qRes.code, 'error.dsh.unparseablePatch');
  assert.equal(await readFile(patchPath, 'utf8'), explicitKey);
});

// Round-2 High 3: shared host lock held during backup and pre-rename CAS abort.
test('writePatchFileSafely holds package.json.lock during backup and aborts before rename on concurrent change', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-host-lock-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const hostLock = join(profileDir, 'package.json.lock');
  const initial = [
    '- insert:',
    '    - id: mcp-cas',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "cas"',
    '        transport: "stdio"',
    '        command: "node"',
    '',
  ].join('\n');
  await writeFile(patchPath, initial, 'utf8');

  let lockSeenDuringBackup = false;
  let lockIsRegularPidFile = false;
  const checkingStore = {
    backup() {
      lockSeenDuringBackup = existsSync(hostLock);
      if (lockSeenDuringBackup) {
        lockIsRegularPidFile = statSync(hostLock).isFile() && readFileSync(hostLock, 'utf8') === `${process.pid}\n`;
      }
      return { ok: true };
    },
  };
  const okRes = updateDshPatchOptions({ serverName: 'cas', toolLoading: 'on-demand', store: checkingStore, profileDir });
  assert.equal(okRes.ok, true);
  assert.equal(lockSeenDuringBackup, true);
  assert.equal(lockIsRegularPidFile, true);
  assert.equal(existsSync(hostLock), false);

  const concurrentText = `${initial}# concurrent edit\n`;
  const racyStore = {
    backup() {
      writeFileSync(patchPath, concurrentText, 'utf8');
      return { ok: true };
    },
  };
  const conflictRes = updateDshPatchOptions({ serverName: 'cas', catalogDescriptionMaxLength: 90, store: racyStore, profileDir });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.code, 'error.dsh.conflict');
  assert.equal(await readFile(patchPath, 'utf8'), concurrentText);
  assert.equal(existsSync(hostLock), false);
});

// Round-2 Medium 5: DSH passthrough fields survive upsert; oauth kept on same URL and cleared on URL change.
test('dsh preserves passthrough fields and manages oauth safely across URL changes', async () => {
  const editor = makeFakeEditor([{
    entry: { id: 'mcp-pass', options: { name: '@deepseek-ai/dsh-mcp-client' } },
    inherited: {},
    override: {
      serverName: 'pass',
      transport: 'streamable-http',
      url: 'https://oauth.example.invalid/mcp',
      oauth: { clientId: 'cid-123' },
      startupTimeoutMs: 15000,
      closeTimeoutMs: 8000,
      expandTemplates: true,
      maxInstructionBytes: 65536,
      failOnStartupError: true,
      reconnect: { enabled: true, maxAttempts: 5 },
    },
  }]);
  const decoded = decodeDshEntry(editor.rows[0].entry, editor.rows[0].override);
  assert.equal(decoded.extra.expandTemplates, true);
  assert.equal(decoded.extra.startupTimeoutMs, 15000);
  assert.equal(decoded.extra.closeTimeoutMs, 8000);
  assert.equal(decoded.extra.maxInstructionBytes, 65536);
  assert.deepEqual(decoded.extra.oauth, { clientId: 'cid-123' });

  // Same URL without Authorization header preserves oauth and all passthrough fields.
  const sameUrl = await upsertDshServer(editor, {
    previous: editor.rows[0],
    server: { name: 'pass', transport: 'http-stream', url: 'https://oauth.example.invalid/mcp' },
  });
  assert.equal(sameUrl.ok, true);
  const afterSame = editor.rows[0].entry.options.config;
  assert.equal(afterSame.expandTemplates, true);
  assert.equal(afterSame.startupTimeoutMs, 15000);
  assert.equal(afterSame.closeTimeoutMs, 8000);
  assert.equal(afterSame.maxInstructionBytes, 65536);
  assert.deepEqual(afterSame.oauth, { clientId: 'cid-123' });

  // Different URL drops oauth while preserving non-auth passthrough fields.
  const newUrl = await upsertDshServer(editor, {
    previous: editor.rows[0],
    server: { name: 'pass', transport: 'http-stream', url: 'https://other.example.invalid/mcp' },
  });
  assert.equal(newUrl.ok, true);
  const afterMove = editor.rows[0].entry.options.config;
  assert.equal('oauth' in afterMove, false);
  assert.equal(afterMove.expandTemplates, true);
  assert.equal(afterMove.maxInstructionBytes, 65536);
});

// Round-2 Medium 6: explicit empty entry.options.config = {} must not fall back to inherited.
test('explicit empty entry.options.config does not resurrect inherited fields on disabled row edit', async () => {
  const editor = makeFakeEditor([{
    entry: {
      id: 'mcp-empty-cfg',
      disabled: true,
      options: { name: '@deepseek-ai/dsh-mcp-client', config: {} },
    },
    inherited: {
      serverName: 'empty_cfg',
      transport: 'stdio',
      command: 'legacy-cmd',
      env: { OLD_SECRET: fakeVal('should', 'not', 'resurrect') },
      toolLoading: 'on-demand',
    },
    override: {},
  }]);
  const res = await updateDshOptions(
    { store: createStore({ root: join(home, 'store-m6') }), configEditor: editor },
    { name: 'empty_cfg', mountName: 'empty_cfg', entryId: 'mcp-empty-cfg', catalogDescriptionMaxLength: 80 },
  );
  assert.equal(res.ok, true);
  const next = editor.rows[0].entry.options.config;
  assert.equal('command' in next, false);
  assert.equal('env' in next, false);
  assert.equal(next.toolLoading, 'eager');
  assert.equal(next.catalogDescriptionMaxLength, 80);
});

// Round-2 Medium 7: redactServer replaces invalid toolLoading/catalogDescriptionMaxLength and scrubs object args.
test('redactServer scrubs invalid DSH option strings and object entries nested in raw.args', () => {
  const a777 = fakeVal('nested', 'arg', 'sample', '777');
  const rawOptSample = fakeVal('sk', 'raw', 'option', '123456');
  const a999 = fakeVal('nested', 'arg', 'sample', '999');
  const decoded = decodeEntry('m7_srv', {
    command: 'node',
    args: [{ token: a777 }],
    toolLoading: rawOptSample,
    catalogDescriptionMaxLength: { args: [{ token: a999 }] },
  }, CLIENT_BY_ID.get('cursor').dialect);
  const redacted = redactServer(decoded, false);
  const serialized = JSON.stringify(redacted);
  assert.ok(!serialized.includes(rawOptSample));
  assert.ok(!serialized.includes(a999));
  assert.ok(!serialized.includes(a777));
  assert.equal(redacted.raw.toolLoading, '[invalid]');
  assert.equal(redacted.raw.catalogDescriptionMaxLength, '[invalid]');
});

// Round-2 Medium 8: hyphenated mount name `-a` is preserved instead of colliding with `a`.
test('updateDshOptions preserves leading hyphen mountName -a without touching live row a', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-hyphen-'));
  const store = createStore({ root: join(home, 'store-hyphen') });
  writeDshPatchServer({
    server: { name: '-a', transport: 'stdio', command: 'node-hyphen' },
    store,
    profileDir,
  });
  const editor = makeFakeEditor([{
    entry: { id: 'mcp-a', options: { name: '@deepseek-ai/dsh-mcp-client' } },
    inherited: { serverName: 'a', transport: 'stdio', command: 'node-plain' },
    override: {},
  }]);
  const res = await updateDshOptions(
    { store, configEditor: editor, profileDir },
    { name: '-a', mountName: '-a', toolLoading: 'on-demand', catalogDescriptionMaxLength: 100 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.via, 'patch');
  assert.equal(editor.rows[0].entry.options.config.toolLoading, undefined);
  const pending = readDshPatchServers(profileDir).find(item => item.name === '-a');
  assert.equal(pending.toolLoading, 'on-demand');
  assert.equal(pending.catalogDescriptionMaxLength, 100);
});

// Round-2 Medium 11: CRLF patch files with quoted/commented id lines preserve pure CRLF.
test('dsh-patch parses CRLF files with quoted commented ids and preserves pure CRLF on write', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-crlf-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const store = createStore({ root: join(home, 'store-crlf') });
  const crlf = [
    '- insert:',
    '    - id: "mcp-crlf" # comment',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "crlf"',
    '        transport: "stdio"',
    '        command: "node"',
    '        toolLoading: "on-demand" # note',
    '',
  ].join('\r\n');
  await writeFile(patchPath, crlf, 'utf8');

  const parsed = readDshPatchServers(profileDir);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'crlf');
  assert.equal(parsed[0].toolLoading, 'on-demand');

  const res = updateDshPatchOptions({ serverName: 'crlf', catalogDescriptionMaxLength: 104, store, profileDir });
  assert.equal(res.ok, true);
  const after = await readFile(patchPath, 'utf8');
  assert.equal((after.replace(/\r\n/g, '').match(/\n/g) ?? []).length, 0);
  assert.match(after, /toolLoading: "on-demand" # note\r\n/);
  assert.match(after, /catalogDescriptionMaxLength: 104\r\n/);
});

// Round-2 Pending 2: opSync supports explicit DSH options without leaking to other clients, and preserves on omission.
test('opSync preserves DSH on-demand when omitted and resets when explicitly requested without leaking to Cursor', async t => {
  const cursorPath = join(await mkdtemp(join(home, 'sync-cursor-')), 'mcp.json');
  await writeFile(cursorPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  const editor = makeFakeEditor([{
    entry: { id: 'mcp-sync_srv', options: { name: '@deepseek-ai/dsh-mcp-client' } },
    inherited: {
      serverName: 'sync_srv',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'sync-mcp'],
      toolLoading: 'on-demand',
      catalogDescriptionMaxLength: 92,
    },
    override: {},
  }]);
  const manager = mountHost({
    configEditor: editor,
    tools: { getAll: () => [{ name: 'mcp__sync_srv__load_tools' }] },
  });
  t.after(manager.dispose);

  const keepRes = await manager.call('sync', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'sync_srv',
      targets: [
        { clientId: 'dsh', scope: 'profile' },
        { clientId: 'cursor', scope: 'global', path: cursorPath },
      ],
    }),
  });
  assert.equal(keepRes.status, 200);
  assert.equal(editor.rows[0].entry.options.config.toolLoading, 'on-demand');
  assert.equal(editor.rows[0].entry.options.config.catalogDescriptionMaxLength, 92);
  assert.doesNotMatch(await readFile(cursorPath, 'utf8'), /toolLoading|catalogDescriptionMaxLength/);

  const resetRes = await manager.call('sync', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'sync_srv',
      toolLoading: 'eager',
      catalogDescriptionMaxLength: 160,
      targets: [
        { clientId: 'dsh', scope: 'profile' },
        { clientId: 'cursor', scope: 'global', path: cursorPath },
      ],
    }),
  });
  assert.equal(resetRes.status, 200);
  assert.equal(editor.rows[0].entry.options.config.toolLoading, 'eager');
  assert.equal(editor.rows[0].entry.options.config.catalogDescriptionMaxLength, 160);
  assert.doesNotMatch(await readFile(cursorPath, 'utf8'), /toolLoading|catalogDescriptionMaxLength/);
});

// Round-3 Item 1: foreign plugin isolation, quoted flow child id detection, and top-level override compatibility.
test('dsh-patch isolates foreign plugins, blocks quoted flow children, and supports top-level config overrides', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-r3-item1-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const store = createStore({ root: join(home, 'store-r3-item1') });

  // (a) Foreign child sharing id mcp-a and (b) top-level other-plugin nesting config.id/disabled must stay untouched.
  const mixed = [
    '- insert:',
    '    - id: mcp-a',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "a"',
    '        transport: "stdio"',
    '        command: "node-a"',
    '    - id: mcp-a',
    "      name: 'other-pkg'",
    '      config: { flow: true }',
    '- id: other-plugin',
    '  config:',
    '    id: mcp-a',
    '    disabled: true',
    '',
  ].join('\n');
  await writeFile(patchPath, mixed, 'utf8');

  const upd = updateDshPatchOptions({ serverName: 'a', toolLoading: 'on-demand', store, profileDir });
  assert.equal(upd.ok, true);
  let text = await readFile(patchPath, 'utf8');
  assert.match(text, /name: 'other-pkg'\n      config: \{ flow: true \}/);
  assert.match(text, /- id: other-plugin\n  config:\n    id: mcp-a\n    disabled: true/);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').enabled, true);

  const rem = removeDshPatchServer({ serverName: 'a', store, profileDir });
  assert.equal(rem.ok, true);
  text = await readFile(patchPath, 'utf8');
  assert.match(text, /name: 'other-pkg'\n      config: \{ flow: true \}/);
  assert.match(text, /- id: other-plugin\n  config:\n    id: mcp-a\n    disabled: true/);
  assert.equal(readDshPatchServers(profileDir).length, 0);

  // (c) Quoted flow child matching mcp-a refuses writeDshPatchServer with error.dsh.unparseablePatch.
  const quotedFlow = [
    '- insert:',
    '    - { "id": "mcp-a", "name": "@deepseek-ai/dsh-mcp-client", "config": {} }',
    '',
  ].join('\n');
  await writeFile(patchPath, quotedFlow, 'utf8');
  const refused = writeDshPatchServer({ server: { name: 'a', transport: 'stdio', command: 'node' }, store, profileDir });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'error.dsh.unparseablePatch');
  assert.equal(await readFile(patchPath, 'utf8'), quotedFlow);

  // (d) Top-level config override read, toggled without losing config, and reset cleanly to eager without config: null.
  const withOverride = [
    '- insert:',
    '    - id: mcp-a',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "a"',
    '        transport: "stdio"',
    '        command: "node-a"',
    '- id: mcp-a',
    '  config:',
    '    toolLoading: on-demand',
    '',
  ].join('\n');
  await writeFile(patchPath, withOverride, 'utf8');
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').toolLoading, 'on-demand');

  const disabledRes = setDshPatchDisabled({ serverName: 'a', disabled: true, store, profileDir });
  assert.equal(disabledRes.ok, true);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').enabled, false);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').toolLoading, 'on-demand');

  const enabledRes = setDshPatchDisabled({ serverName: 'a', disabled: false, store, profileDir });
  assert.equal(enabledRes.ok, true);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').enabled, true);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').toolLoading, 'on-demand');

  const resetRes = updateDshPatchOptions({ serverName: 'a', toolLoading: 'eager', store, profileDir });
  assert.equal(resetRes.ok, true);
  text = await readFile(patchPath, 'utf8');
  assert.doesNotMatch(text, /toolLoading|config: null/);
  assert.doesNotMatch(text, /^- id: mcp-a$/m);
  assert.equal(readDshPatchServers(profileDir).find(item => item.name === 'a').toolLoading, 'eager');
});

// Round-3 Item 2: writeDshPatchServer refuses malformed `?` keys and duplicates; updateDshPatchOptions rejects nested dup keys.
test('dsh-patch strictly rejects malformed keys on write and duplicate keys inside nested env maps', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-r3-item2-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const store = createStore({ root: join(home, 'store-r3-item2') });

  const qKey = [
    '- insert:',
    '    - id: mcp-bad',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "bad"',
    '        transport: "stdio"',
    '        command: "node"',
    '        ? toolLoading',
    '        : "on-demand"',
    '',
  ].join('\n');
  await writeFile(patchPath, qKey, 'utf8');
  const badWrite = writeDshPatchServer({ server: { name: 'bad', transport: 'stdio', command: 'node-2' }, store, profileDir });
  assert.equal(badWrite.ok, false);
  assert.equal(badWrite.code, 'error.dsh.unparseablePatch');
  assert.equal(await readFile(patchPath, 'utf8'), qKey);

  const dupEnv = [
    '- insert:',
    '    - id: mcp-dupenv',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: "dupenv"',
    '        transport: "stdio"',
    '        command: "node"',
    '        env:',
    '          FOO: "1"',
    '          FOO: "2"',
    '',
  ].join('\n');
  await writeFile(patchPath, dupEnv, 'utf8');
  const dupRes = updateDshPatchOptions({ serverName: 'dupenv', toolLoading: 'on-demand', store, profileDir });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.code, 'error.dsh.unparseablePatch');
  assert.equal(await readFile(patchPath, 'utf8'), dupEnv);
});

// Round-3 Items 3 & 5: single locked RMW preserves pending DSH options, passthrough fields, and same-URL oauth.
test('applyServerToTarget onto pending patch preserves on-demand options, passthrough fields, and same-URL oauth under one lock', async () => {
  const profileDir = await mkdtemp(join(home, 'profile-r3-item35-'));
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const hostLock = join(profileDir, 'package.json.lock');
  const store = createStore({ root: join(home, 'store-r3-item35') });

  writeDshPatchServer({
    server: {
      name: 'pending_oauth',
      transport: 'http-stream',
      url: 'https://oauth.example.invalid/mcp',
      toolLoading: 'on-demand',
      catalogDescriptionMaxLength: 108,
      extra: {
        startupTimeoutMs: 15000,
        expandTemplates: true,
        oauth: { clientId: 'cid-patch-1' },
      },
    },
    store,
    profileDir,
  });

  // Update same URL from an external peer canonical (no DSH options / passthrough / oauth).
  let lockSeenAsFile = false;
  const checkingStore = {
    recordOwnership: (...args) => store.recordOwnership(...args),
    backup() {
      lockSeenAsFile = existsSync(hostLock) && statSync(hostLock).isFile() && readFileSync(hostLock, 'utf8') === `${process.pid}\n`;
      return { ok: true };
    },
  };
  const sameUrlRes = await applyServerToTarget(
    { store: checkingStore, configEditor: makeFakeEditor([]), profileDir },
    {
      clientId: 'dsh',
      scope: 'profile',
      server: { name: 'pending_oauth', transport: 'http-stream', url: 'https://oauth.example.invalid/mcp', headers: { 'X-Trace': '1' } },
    },
  );
  assert.equal(sameUrlRes.ok, true);
  assert.equal(lockSeenAsFile, true);
  const kept = readDshPatchServers(profileDir).find(item => item.name === 'pending_oauth');
  assert.equal(kept.toolLoading, 'on-demand');
  assert.equal(kept.catalogDescriptionMaxLength, 108);
  assert.equal(kept.extra.startupTimeoutMs, 15000);
  assert.equal(kept.extra.expandTemplates, true);
  assert.deepEqual(kept.extra.oauth, { clientId: 'cid-patch-1' });
  assert.deepEqual(kept.headers, { 'X-Trace': '1' });

  // Changing URL drops oauth while preserving non-auth passthroughs and on-demand options.
  const movedRes = await applyServerToTarget(
    { store, configEditor: makeFakeEditor([]), profileDir },
    {
      clientId: 'dsh',
      scope: 'profile',
      server: { name: 'pending_oauth', transport: 'http-stream', url: 'https://other.example.invalid/mcp' },
    },
  );
  assert.equal(movedRes.ok, true);
  const moved = readDshPatchServers(profileDir).find(item => item.name === 'pending_oauth');
  assert.equal(moved.toolLoading, 'on-demand');
  assert.equal(moved.extra.startupTimeoutMs, 15000);
  assert.equal(moved.extra.expandTemplates, true);
  assert.equal('oauth' in moved.extra, false);

  // Adding Authorization header on same URL also drops oauth.
  await writeFile(patchPath, await readFile(patchPath, 'utf8'), 'utf8');
  writeDshPatchServer({
    server: {
      name: 'pending_oauth',
      transport: 'http-stream',
      url: 'https://other.example.invalid/mcp',
      extra: { oauth: { clientId: 'cid-patch-2' } },
    },
    store,
    profileDir,
  });
  const authRes = await applyServerToTarget(
    { store, configEditor: makeFakeEditor([]), profileDir },
    {
      clientId: 'dsh',
      scope: 'profile',
      server: {
        name: 'pending_oauth',
        transport: 'http-stream',
        url: 'https://other.example.invalid/mcp',
        headers: { Authorization: 'Bearer explicit-token-123456' },
      },
    },
  );
  assert.equal(authRes.ok, true);
  assert.equal('oauth' in readDshPatchServers(profileDir).find(item => item.name === 'pending_oauth').extra, false);
});

// Round-3 Item 6: deep redaction of nested args/secret objects/invalid DSH keys + DSH_ONLY_EXTRA_KEYS isolation.
test('redactServer deeply scrubs nested args and invalid keys, and external dialects strip all DSH-only extra keys', () => {
  const sample = {
    name: 'deep_sec',
    transport: 'stdio',
    command: 'node',
    args: [],
    env: {},
    headers: {},
    extra: {
      toolLoading: 'on-demand',
      catalogDescriptionMaxLength: 90,
      startupTimeoutMs: 12000,
      closeTimeoutMs: 3000,
      expandTemplates: true,
      failOnStartupError: true,
      maxInstructionBytes: 4096,
      reconnect: { enabled: false },
      oauth: { clientId: 'cid-1' },
      keepExternal: 'yes',
    },
    raw: {
      args: [['--api-key=sec-111'], { token: { value: 'sec-222' } }],
      nested: { toolLoading: 'sec-333', catalogDescriptionMaxLength: 'sec-444' },
    },
  };
  const redacted = redactServer(sample, false);
  const serialized = JSON.stringify(redacted);
  assert.ok(!serialized.includes('sec-111'));
  assert.ok(!serialized.includes('sec-222'));
  assert.ok(!serialized.includes('sec-333'));
  assert.ok(!serialized.includes('sec-444'));
  assert.equal(redacted.raw.nested.toolLoading, '[invalid]');
  assert.equal(redacted.raw.nested.catalogDescriptionMaxLength, '[invalid]');

  const encoded = encodeEntry(sample, CLIENT_BY_ID.get('cursor').dialect);
  assert.equal(encoded.keepExternal, 'yes');
  for (const key of ['toolLoading', 'catalogDescriptionMaxLength', 'startupTimeoutMs', 'closeTimeoutMs', 'expandTemplates', 'failOnStartupError', 'maxInstructionBytes', 'reconnect', 'oauth']) {
    assert.equal(key in encoded, false, `cursor leaked ${key}`);
  }
  assert.equal(sameDefinition(sample, { ...sample, extra: { keepExternal: 'yes' } }), true);
});
