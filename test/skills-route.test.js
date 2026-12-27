import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../vendor/skills/lib/index.js';

test('an upload preview defaults to the root without installing or notifying the catalog', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-group-upload-')));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  let upload, changes = 0;
  apply({
    effect: install => install(), on: () => () => {}, emit: () => changes++,
    skills: { registerProvider: () => () => {} },
    connection: { fetch: { register(route) { if (route.path.endsWith('/upload')) upload = route; return () => {}; } } },
  });
  const entries = ['alpha', 'beta'].map(name => ({ path: `${name}/SKILL.md`,
    data: Buffer.from(`---\nname: ${name}\ndescription: Test\n---\nBody`).toString('base64') }));
  const send = (dryRun, batch) => upload.fetch(new Request(`http://localhost${upload.path}`, {
    method: 'POST', headers: { 'x-dsh-skills-manager': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Game', entries, dryRun, batch }),
  })).then(r => r.json());
  for (const batch of [['tools'], 'one\ntwo', '../outside']) {
    assert.equal((await send(true, batch)).code, 'error.batch.invalid');
  }
  const preview = await send(true);
  assert.equal(preview.data.batch, null);
  assert.equal(changes, 0);
  assert.equal(preview.data.pending.length, 2);
  await assert.rejects(readFile(join(home, 'skills/alpha/SKILL.md')), { code: 'ENOENT' });
  const result = await send(false);
  assert.equal(result.data.batch, null);
  assert.equal(result.data.imported.length, 2);
  assert.ok(changes > 0);
});

// small/spec — keep settings-side creation and catalog refresh, not the create_skill chat tool.
test('Skills manager creates via the settings route without registering create_skill', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-skills-route-')));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const routes = new Map(), registrations = [], events = [];
    let invalidations = 0;
    const ctx = {
      get(name) { return this[name]; },
      effect: install => install(),
      emit: event => events.push(event),
      on() { return () => {}; },
      skills: { registerProvider(factory) { factory({ invalidate: () => invalidations++ }); return () => {}; } },
      tools: { register(tool) { registrations.push(tool.name); return () => {}; } },
      connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } },
    };
    apply(ctx);
    const route = routes.get('/api/michengai/dsh-skills-manager/create');
    const response = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'x-dsh-skills-manager': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'sample', description: 'Test skill', body: 'Example instructions.' }),
    }));
    assert.equal(response.status, 200);
    assert.match(await readFile(join(home, 'skills', 'sample', 'SKILL.md'), 'utf8'), /Example instructions\./);
    assert.ok(events.includes('commands/change'));
    assert.ok(!registrations.includes('create_skill'), 'create_skill must not be registered');
    assert.ok(invalidations > 0, 'refresh the registered skill provider after creation');
    const grouped = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'x-dsh-skills-manager': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'member', batch: 'game', description: 'Member', body: 'Grouped skill.' }),
    }));
    assert.equal(grouped.status, 200);
    assert.match(await readFile(join(home, 'skills', 'game', 'member', 'SKILL.md'), 'utf8'), /Grouped skill\./);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

// DSH 0.4 removed Workspace.path; the settings workspace list resolves each main environment.
test('Skills manager lists workspaces from DSH 0.4 environments and keeps 0.3 paths', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-route-')));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const workspace = join(home, 'project');
  await mkdir(join(workspace, '.dsh', 'skills', 'demo'), { recursive: true });
  await writeFile(join(workspace, 'package.json'), '{}');
  await writeFile(join(workspace, '.dsh', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---\nBody\n');
  const resolved = [];
  const shapes = [
    {
      list: () => [{ id: 'w1', defaultEnvironmentId: 'env-main' }],
      environments: { mainDirectory(id) { resolved.push(id); return workspace; } },
    },
    { list: () => [{ path: workspace, cwd: workspace }] },
  ];
  for (const workspaceRegistry of shapes) {
    const routes = new Map();
    const ctx = {
      get(name) { return name === 'workspaceRegistry' ? workspaceRegistry : this[name]; },
      effect: install => install(),
      emit() {},
      on: () => () => {},
      skills: { registerProvider: () => () => {} },
      connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } },
    };
    apply(ctx);
    const route = routes.get('/api/michengai/dsh-skills-manager/workspaces');
    const response = await route.fetch(new Request(`http://localhost${route.path}`, { method: 'GET' }));
    const payload = await response.json();
    assert.equal(response.status, 200);
    const row = payload.data.items.find(item => item.path === workspace || item.registeredPaths?.includes(workspace));
    assert.ok(row, `workspace missing for registry shape ${JSON.stringify(payload)}`);
    assert.equal(row.available, true);
  }
  assert.deepEqual(resolved, ['env-main']);
});

// A 0.4 workspace with a defaultEnvironmentId must never fall back to stale path/cwd.
test('Skills workspace list ignores unresolved DSH 0.4 environments even when stale paths exist', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-negative-')));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const stale = join(home, 'stale-workspace');
  await mkdir(join(stale, '.dsh', 'skills', 'stale_demo'), { recursive: true });
  await writeFile(join(stale, 'package.json'), '{}');
  await writeFile(join(stale, '.dsh', 'skills', 'stale_demo', 'SKILL.md'), '---\nname: stale_demo\ndescription: Stale\n---\nBody\n');
  const item = { id: 'w-broken', defaultEnvironmentId: 'env-main', path: stale, cwd: stale };
  const registries = [
    { list: () => [item] },
    { list: () => [item], environments: {} },
    { list: () => [item], environments: { mainDirectory() { throw new Error('environment unavailable'); } } },
    { list: () => [item], environments: { mainDirectory() { return ''; } } },
    { list: () => [item], environments: { mainDirectory() { return '   '; } } },
  ];
  for (const workspaceRegistry of registries) {
    const routes = new Map();
    const ctx = {
      get(name) { return name === 'workspaceRegistry' ? workspaceRegistry : this[name]; },
      effect: install => install(),
      emit() {},
      on: () => () => {},
      skills: { registerProvider: () => () => {} },
      connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } },
    };
    apply(ctx);
    const route = routes.get('/api/michengai/dsh-skills-manager/workspaces');
    const response = await route.fetch(new Request(`http://localhost${route.path}`, { method: 'GET' }));
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.ok(!JSON.stringify(payload).includes(stale), `stale workspace leaked into response: ${JSON.stringify(payload)}`);
  }
});
