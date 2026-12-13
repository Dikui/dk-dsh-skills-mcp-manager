import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../vendor/skills/lib/index.js';

test('an upload preview reports the group without installing or notifying the catalog', async t => {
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
  assert.equal(preview.data.batch, 'game');
  assert.equal(changes, 0);
  assert.equal(preview.data.pending.length, 2);
  await assert.rejects(readFile(join(home, 'skills/game/alpha/SKILL.md')), { code: 'ENOENT' });
  const result = await send(false);
  assert.equal(result.data.batch, 'game');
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
