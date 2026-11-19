import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../vendor/skills/lib/index.js';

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
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
