import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zipSync } from 'fflate';
import { createRepositoryManager } from '../vendor/skills/lib/repositories.js';
import { reloadRootPathOverrides } from '../vendor/skills/lib/core.js';
import { apply } from '../vendor/skills/lib/index.js';

const execFile = promisify(execFileCallback);

function document(name) {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n${name} body\n`;
}

async function makeRepository(base, owner, skills) {
  const dir = join(base, owner, 'skills');
  for (const skill of skills) {
    await mkdir(join(dir, skill), { recursive: true });
    await writeFile(join(dir, skill, 'SKILL.md'), document(skill));
  }
  await execFile('git', ['init', '-q', dir]);
  await execFile('git', ['-C', dir, 'add', '.']);
  await execFile('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']);
  return dir;
}

async function repositoryFixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-repo-groups-')));
  const previous = { ...process.env };
  Object.assign(process.env, { HOME: home, DSH_HOME: join(home, '.dsh'), DSH_AGENTS_HOME: join(home, '.agents') });
  reloadRootPathOverrides();
  t.after(async () => {
    for (const key of ['HOME', 'DSH_HOME', 'DSH_AGENTS_HOME']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    reloadRootPathOverrides();
    await rm(home, { recursive: true, force: true });
  });
  const trees = new Map();
  const manager = createRepositoryManager({
    log: () => {}, registeredWorkspaces: () => [],
    // Synthetic Git remotes; exercise the real scanner, install records and filesystem.
    async gitFetch(repo, dest) {
      const { paths, revision } = trees.get(repo.id);
      for (const path of paths) {
        await mkdir(join(dest, path), { recursive: true });
        await writeFile(join(dest, path, 'SKILL.md'), document(path.split('/').at(-1) || repo.name) + revision);
      }
      return { commit: revision.padStart(40, '0') };
    },
  });
  async function add(url, paths, subdirectory) {
    const { id } = await manager.add({ url, subdirectory });
    trees.set(id, { paths, revision: '1' });
    await manager.refresh({ id });
    return id;
  }
  return { manager, add, trees, root: join(home, '.dsh', 'skills') };
}

test('installing just one member of a collection groups it by repository, not owner', async t => {
  const { manager, add, root } = await repositoryFixture(t);
  const id = await add('Dikui/Gungnir', ['skills/alpha', 'skills/beta']);
  const installed = await manager.install({ id, path: 'skills/alpha', root: 'dsh' });
  assert.equal(installed.batch, 'gungnir');
  assert.equal(await readFile(join(root, 'gungnir/alpha/SKILL.md'), 'utf8'), document('alpha') + '1');
});

test('new members reuse the unique custom group of their collection, not other groups of the author', async t => {
  const { manager, add } = await repositoryFixture(t);
  const id = await add('example/toolkit', ['one', 'two', 'three']);
  const other = await add('example/other', ['four', 'five']);
  await manager.install({ id, path: 'one', batch: 'my-tools' });
  assert.equal((await manager.install({ id, path: 'two', batch: '  ' })).batch, 'my-tools');
  assert.equal((await manager.install({ id: other, path: 'four' })).batch, 'other');
  assert.equal((await manager.install({ id, path: 'three', batch: 'manual' })).batch, 'manual');
});

test('filtering a repository to one member does not discard its collection', async t => {
  const { manager, add } = await repositoryFixture(t);
  const id = await add('publisher/Gungnir', ['skills/one', 'skills/two'], 'skills/one');
  assert.equal((await manager.install({ id, path: 'skills/one' })).batch, 'gungnir');
  const mono = await add('publisher/packs', ['unity/skills/left', 'unity/skills/right'], 'unity/skills');
  assert.equal((await manager.install({ id: mono, path: 'unity/skills/left' })).batch, 'unity');
  const solo = await add('publisher/standalone', ['standalone']);
  assert.equal((await manager.install({ id: solo, path: 'standalone' })).batch, null);
});

test('sparse checkout of a single skill in a local collection retains the parent group', async t => {
  const { root } = await repositoryFixture(t);
  const dir = await makeRepository(join(root, '../../repos'), 'Gungnir', ['alpha', 'beta']);
  const manager = createRepositoryManager({ log: () => {}, registeredWorkspaces: () => [] });
  const { id } = await manager.add({ url: dir, subdirectory: 'alpha', skipProbe: true });
  await manager.refresh({ id });
  assert.equal((await manager.install({ id, path: 'alpha' })).batch, 'gungnir');
});

test('a mixed install resolves groups per collection, keeping independent packages at root', async t => {
  const { manager, add, root } = await repositoryFixture(t);
  const id = await add('publisher/tool-kit', ['first', 'shared', 'last']);
  const other = await add('studio/Unity', ['shared', 'other']);
  const solo = await add('publisher/tutor', ['']);
  await manager.install({ id, path: 'first', batch: 'custom' });
  const { results } = await manager.installMany({ root: 'dsh', items: [
    { id, path: 'shared' }, { id: other, path: 'shared' }, { id: solo, path: '' },
    { id, path: 'first' }, { id, path: 'last' },
  ] });
  assert.deepEqual(results.map(r => r.ok ? r.batch : r.code), ['custom', 'unity', null, 'error.repo.conflict', 'custom']);
  for (const path of ['custom/shared', 'unity/shared', 'tutor', 'custom/last']) {
    assert.match(await readFile(join(root, path, 'SKILL.md'), 'utf8'), /description:/);
  }
});

test('catalog installs recognize named collections but not author-only or self-named packages', async t => {
  const { manager, root } = await repositoryFixture(t);
  const install = (id, name, batch) => manager.installCatalog(id, {
    name, entries: [{ path: 'SKILL.md', data: Buffer.from(document(name)).toString('base64') }],
  }, { batch });
  assert.equal((await install('skillsh:example/Gungnir/tdd', 'tdd')).batch, 'gungnir');
  assert.equal((await install('skillsh:example/tutor/tutor', 'tutor')).batch, null);
  assert.equal((await install('clawhub:example/solo', 'solo')).batch, null);
  assert.equal((await install('skillsh:studio/game/one', 'one', 'unity')).batch, 'unity');
  assert.equal((await install('skillsh:studio/game/two', 'two')).batch, 'unity');
  assert.equal((await install('clawhub:another/three', 'three', 'unity')).batch, 'unity');
  for (const path of ['gungnir/tdd', 'tutor', 'solo', 'unity/one', 'unity/two', 'unity/three']) {
    assert.match(await readFile(join(root, path, 'SKILL.md'), 'utf8'), /description:/);
  }
});

test('a catalog archive wrapper cannot change a standalone skill’s tracked destination', async t => {
  const { manager, add, root } = await repositoryFixture(t);
  const id = await add('publisher/tools', ['one', 'two']);
  await manager.install({ id, path: 'one' });
  const zip = zipSync({ 'tools/solo/SKILL.md': Buffer.from(document('solo')) });
  const result = await manager.installCatalog('clawhub:studio/solo', { name: 'solo', zip: Buffer.from(zip).toString('base64') });
  assert.equal(result.batch, null);
  assert.equal(await readFile(join(root, 'solo/SKILL.md'), 'utf8'), document('solo'));
  assert.equal((await manager.list()).catalogCopies[0].name, 'solo');
});

test('GitHub and skills.sh additions reuse the group of the same collection in either direction', async t => {
  const { manager, add } = await repositoryFixture(t);
  const install = (name, batch) => manager.installCatalog(`skillsh:Studio/Tools/${name}`, {
    name, entries: [{ path: 'SKILL.md', data: Buffer.from(document(name)).toString('base64') }],
  }, { batch });
  const id = await add('studio/tools', ['alpha', 'bravo']);
  await install('one', 'custom');
  assert.equal((await manager.install({ id, path: 'alpha' })).batch, 'custom');
  await manager.moveSkill('dsh', 'custom/one', 'renamed');
  await manager.moveSkill('dsh', 'custom/alpha', 'renamed');
  assert.equal((await install('two')).batch, 'renamed');
  const kits = await add('studio/kits', ['foo', 'bar']);
  await manager.install({ id: kits, path: 'foo', batch: 'other' });
  const result = await manager.installCatalog('skillsh:Studio/Kits/baz', {
    name: 'baz', entries: [{ path: 'SKILL.md', data: Buffer.from(document('baz')).toString('base64') }],
  });
  assert.equal(result.batch, 'other');
});

test('update and rollback follow the selected copy even after moving it to a different group', async t => {
  const { manager, add, trees, root } = await repositoryFixture(t);
  const id = await add('example/toolbox', ['alpha', 'beta']);
  const item = { id, path: 'alpha' };
  await manager.install(item);
  trees.get(id).revision = '2';
  await manager.refresh({ id });
  const preview = await manager.preview(item);
  await manager.update({ ...item, token: preview.token });
  assert.equal(await readFile(join(root, 'toolbox/alpha/SKILL.md'), 'utf8'), document('alpha') + '2');
  await manager.moveSkill('dsh', 'toolbox/alpha', 'custom');
  const rollback = await manager.preview({ ...item, batch: 'custom', rollback: true });
  await manager.rollback({ ...item, batch: 'custom', token: rollback.token });
  assert.equal(await readFile(join(root, 'custom/alpha/SKILL.md'), 'utf8'), document('alpha') + '1');
});

test('the settings state exposes the tracked source at the actual grouped path', async t => {
  const { manager, add } = await repositoryFixture(t);
  const id = await add('example/tools', ['alpha', 'beta']);
  await manager.install({ id, path: 'alpha' });
  let state;
  // Capture only the host's settings endpoint, without starting an HTTP server.
  apply({
    effect: install => install(), on: () => () => {}, skills: { registerProvider: () => () => {} },
    connection: { fetch: { register(route) { if (route.path.endsWith('/state')) state = route; return () => {}; } } },
  });
  const response = await state.fetch(new Request(`http://localhost${state.path}`));
  const { data } = await response.json();
  const skill = data.roots.find(r => r.key === 'dsh').skills.find(s => s.name === 'tools/alpha');
  assert.equal(skill.installSource?.id, id);
  assert.equal(skill.installSource.batch, 'tools');
});

test('moving local and tracked skills across publishers preserves source and trash identity', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-repo-batches-')));
  const env = { ...process.env };
  Object.assign(process.env, { HOME: home, DSH_HOME: join(home, '.dsh'), DSH_AGENTS_HOME: join(home, '.agents') });
  reloadRootPathOverrides();
  try {
    const repos = join(home, 'repos');
    const gungnirDir = await makeRepository(repos, 'gungnir', ['alpha']);
    const janestreetDir = await makeRepository(repos, 'janestreet', ['beta']);
    const manager = createRepositoryManager({ log: () => {}, registeredWorkspaces: () => [] });

    const gungnir = await manager.add({ url: gungnirDir, skipProbe: true });
    const janestreet = await manager.add({ url: janestreetDir, skipProbe: true });
    await manager.refresh({ id: gungnir.id });
    await manager.refresh({ id: janestreet.id });

    const installed = await manager.install({ id: gungnir.id, path: 'alpha', root: 'dsh', batch: 'gungnir' });
    assert.equal(installed.batch, 'gungnir');
    assert.equal(await readFile(join(home, '.dsh', 'skills', 'gungnir', 'alpha', 'SKILL.md'), 'utf8'), document('alpha'));
    const sources = await manager.sources();
    assert.ok(Object.values(sources).some(source => source.id === gungnir.id && source.batch === 'gungnir'), 'source index should key the batch copy');

    const own = await manager.install({ id: janestreet.id, path: 'beta', root: 'dsh', batch: 'janestreet' });
    assert.equal(own.batch, 'janestreet');

    await assert.rejects(
      manager.install({ id: gungnir.id, path: 'alpha', root: 'dsh', batch: '../escape' }),
      error => error.code === 'error.batch.invalid',
    );
    await assert.rejects(
      manager.install({ id: gungnir.id, path: 'alpha', root: 'agents', batch: 'other' }),
      error => error.code === 'error.batch.unsupported',
    );
    await mkdir(join(home, '.dsh', 'skills', 'local'), { recursive: true });
    await writeFile(join(home, '.dsh', 'skills', 'local', 'SKILL.md'), document('local'));
    assert.equal((await manager.moveSkill('dsh', 'local', 'gungnir')).destination, 'gungnir/local');

    let list = await manager.list();
    let alpha = list.repositories.find(repo => repo.id === gungnir.id).skills.find(skill => skill.path === 'alpha');
    assert.deepEqual(alpha.installations.map(item => item.batch), ['gungnir']);
    assert.deepEqual(alpha.installations.map(item => item.installedRoot), ['dsh']);

    const grouped = await manager.moveSkill('dsh', 'janestreet/beta', 'gungnir');
    assert.equal(grouped.destination, 'gungnir/beta');
    assert.ok(Object.values(await manager.sources()).some(s => s.id === janestreet.id && s.batch === 'gungnir'));
    const rooted = await manager.moveSkill('dsh', 'gungnir/beta', '');
    assert.equal(rooted.batch, null);
    list = await manager.list();
    const rootedBeta = list.repositories.find(repo => repo.id === janestreet.id).skills.find(skill => skill.path === 'beta');
    assert.deepEqual(rootedBeta.installations.map(item => item.batch), [null]);

    const moved = await manager.moveSkill('dsh', 'beta', 'janestreet');
    assert.equal(moved.batch, 'janestreet');
    list = await manager.list();
    const beta = list.repositories.find(repo => repo.id === janestreet.id).skills.find(skill => skill.path === 'beta');
    assert.deepEqual(beta.installations.map(item => item.batch), ['janestreet']);

    const removed = await manager.uninstall({ id: gungnir.id, path: 'alpha', root: 'dsh', batch: 'gungnir' });
    assert.ok(removed.id);
    await assert.rejects(readFile(join(home, '.dsh', 'skills', 'gungnir', 'alpha', 'SKILL.md')), error => error.code === 'ENOENT');

    const restored = await manager.restoreTrash(removed.id);
    assert.equal(restored.name, 'gungnir/alpha');
    assert.equal(await readFile(join(home, '.dsh', 'skills', 'gungnir', 'alpha', 'SKILL.md'), 'utf8'), document('alpha'));
    list = await manager.list();
    alpha = list.repositories.find(repo => repo.id === gungnir.id).skills.find(skill => skill.path === 'alpha');
    assert.deepEqual(alpha.installations.map(item => item.batch), ['gungnir']);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    reloadRootPathOverrides();
    await rm(home, { recursive: true, force: true });
  }
});
