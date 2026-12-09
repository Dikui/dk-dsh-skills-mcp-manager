import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createRepositoryManager } from '../vendor/skills/lib/repositories.js';
import { reloadRootPathOverrides } from '../vendor/skills/lib/core.js';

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

test('repository installs stay in their own batch and move updates the source record', async () => {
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
      manager.install({ id: janestreet.id, path: 'beta', root: 'dsh', batch: 'gungnir' }),
      error => error.code === 'error.batch.source',
    );
    await assert.rejects(
      manager.install({ id: gungnir.id, path: 'alpha', root: 'dsh', batch: 'janestreet' }),
      error => error.code === 'error.batch.source',
    );
    await assert.rejects(
      manager.installMany({ root: 'dsh', batch: 'gungnir', items: [
        { id: gungnir.id, path: 'alpha' },
        { id: janestreet.id, path: 'beta' },
      ] }),
      error => error.code === 'error.batch.source',
    );
    await mkdir(join(home, '.dsh', 'skills', 'local'), { recursive: true });
    await writeFile(join(home, '.dsh', 'skills', 'local', 'SKILL.md'), document('local'));
    await assert.rejects(
      manager.moveSkill('dsh', 'local', 'gungnir'),
      error => error.code === 'error.batch.source',
    );

    let list = await manager.list();
    let alpha = list.repositories.find(repo => repo.id === gungnir.id).skills.find(skill => skill.path === 'alpha');
    assert.deepEqual(alpha.installations.map(item => item.batch), ['gungnir']);
    assert.deepEqual(alpha.installations.map(item => item.installedRoot), ['dsh']);

    await assert.rejects(
      manager.moveSkill('dsh', 'janestreet/beta', 'gungnir'),
      error => error.code === 'error.batch.source',
    );
    const rooted = await manager.moveSkill('dsh', 'janestreet/beta', '');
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
