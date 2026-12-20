import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { apply } from '../index.js';

test('the plugin does not inject an installation policy', async () => {
  apply({ plugin() {}, inject(services) { assert.ok(!services.includes('systemPrompt')); } });
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.files.includes('install-skill.js'));
});

const run = promisify(execFile);
const installer = fileURLToPath(new URL('../install-skill.js', import.meta.url));

test('scripts preview and import through the same grouping and conflict rules as settings', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'group-installer-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, DSH_HOME: join(home, 'custom-home') };
  const root = join(env.DSH_HOME, 'skills');
  const call = async (...args) => JSON.parse((await run(process.execPath, [installer, ...args], { env, timeout: 10000 })).stdout);
  async function member(parent, name) {
    const dir = join(home, parent, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Sample\n---\nOriginal`);
    return dir;
  }
  const collection = join(home, 'Game Tools');
  const first = await member('Game Tools/skills', 'first');
  await member('Game Tools/skills', 'second');
  const standalone = await member('inbox', 'solo');
  const plan = await call('--dry-run', collection);
  assert.equal(plan.batch, null);
  assert.equal(plan.pending.length, 2);
  await assert.rejects(stat(root), { code: 'ENOENT' });
  assert.equal((await call(collection)).imported.length, 2);
  await writeFile(join(first, 'SKILL.md'), 'Changed');
  assert.equal((await call(collection)).skipped.length, 2);
  assert.match(await readFile(join(root, 'first/SKILL.md'), 'utf8'), /Original/);
  await assert.rejects(call('--group', '../outside', standalone), /error.batch.invalid/);
  assert.equal((await call('--group', 'custom', standalone)).batch, 'custom');
  assert.equal((await call(standalone)).batch, null);
  assert.match(await readFile(join(root, 'solo/SKILL.md'), 'utf8'), /Original/);
});

test('an explicit group is not reused across imports', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'group-append-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, DSH_HOME: join(home, '.dsh') };
  const call = async (...args) => JSON.parse((await run(process.execPath, [installer, ...args], { env })).stdout);
  const collection = join(home, 'Unity');
  for (const name of ['one', 'two', 'three']) {
    const dir = join(collection, 'skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Sample\n---\nBody`);
  }
  const one = join(collection, 'skills/one');
  await call('--dry-run', '--group', 'ignored', one);
  assert.equal((await call('--dry-run', collection)).batch, null);
  await call('--group', 'game', one);
  assert.equal((await call('--dry-run', collection)).batch, null);
  assert.equal((await call(join(collection, 'skills/two'))).batch, null);
  const other = join(home, 'another/Unity');
  await mkdir(other, { recursive: true });
  for (const name of ['four', 'five']) await writeFile(join(other, `${name}.md`), `---\nname: ${name}\ndescription: Sample\n---\nBody`);
  assert.equal((await call(other)).batch, null);
});
