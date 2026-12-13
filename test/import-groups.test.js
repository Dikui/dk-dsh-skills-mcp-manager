import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { createSkill, importSkill, importUploadedSkill, reloadRootPathOverrides, userRoots } from '../vendor/skills/lib/core.js';

// Local installs must use the same one-level groups shown by the DSH skills list.
async function fixture(t) {
  const tmp = await realpath(tmpdir());
  const home = await mkdtemp(join(tmp, 'dsh-import-groups-'));
  const env = { ...process.env };
  Object.assign(process.env, { HOME: home, DSH_HOME: join(home, '.dsh'), DSH_AGENTS_HOME: join(home, '.agents') });
  reloadRootPathOverrides();
  t.after(async () => {
    for (const key of ['HOME', 'DSH_HOME', 'DSH_AGENTS_HOME']) {
      if (key in env) process.env[key] = env[key];
      else delete process.env[key];
    }
    reloadRootPathOverrides();
    assert.equal(dirname(await realpath(home)), tmp);
    assert.match(basename(home), /^dsh-import-groups-[a-z0-9]+$/i);
    await rm(home, { recursive: true, force: true });
  });
  const root = userRoots().find(item => item.key === 'dsh').path;
  assert.equal(root, join(home, '.dsh', 'skills'));
  return { home, root };
}

const doc = name => `---\nname: ${name}\ndescription: test ${name}\n---\nBody\n`;
const entry = (path, text) => ({ path, data: Buffer.from(text).toString('base64') });
async function member(dir, name) {
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(join(dir, name, 'SKILL.md'), doc(name));
}

test('preview and install put a local collection under its own normalized name', async t => {
  const { home, root } = await fixture(t);
  const source = join(home, 'My Tools');
  await member(source, 'alpha');
  await writeFile(join(source, 'beta.md'), doc('beta'));
  const plan = await importSkill(source, undefined, { dryRun: true, batch: '' });
  assert.equal(plan.batch, 'my-tools');
  assert.deepEqual(plan.pending.map(p => p.dest).sort(), [join(root, 'my-tools/alpha'), join(root, 'my-tools/beta.md')]);
  await assert.rejects(stat(root), { code: 'ENOENT' });
  const result = await importSkill(source);
  assert.equal(result.batch, 'my-tools');
  assert.equal(await readFile(join(root, 'my-tools/alpha/SKILL.md'), 'utf8'), doc('alpha'));
  assert.equal(await readFile(join(root, 'my-tools/beta.md'), 'utf8'), doc('beta'));
  assert.equal((await importSkill(source)).skipped.length, 2);
});

test('a repository skills folder and later single members share the repository group', async t => {
  const { home, root } = await fixture(t);
  const repo = join(home, 'Gungnir');
  const skills = join(repo, 'skills');
  await member(skills, 'alpha');
  await member(skills, 'beta');
  await writeFile(join(repo, 'README.md'), 'documentation');
  const plan = await importSkill(repo, undefined, { dryRun: true });
  assert.equal(plan.batch, 'gungnir');
  assert.deepEqual(plan.pending.map(p => p.name).sort(), ['alpha', 'beta']);
  assert.equal((await importSkill(skills)).batch, 'gungnir');
  await member(skills, 'gamma');
  const file = join(skills, 'gamma/SKILL.md');
  assert.equal((await importSkill(file)).batch, 'gungnir');
  assert.equal(await readFile(join(root, 'gungnir/gamma/SKILL.md'), 'utf8'), doc('gamma'));
  const override = await importSkill(file, undefined, { batch: 'custom' });
  assert.equal(override.batch, 'custom');
  assert.equal(await readFile(join(root, 'custom/gamma/SKILL.md'), 'utf8'), doc('gamma'));
});

test('a directly selected first member belongs to the named collection when it has a peer', async t => {
  const { home, root } = await fixture(t);
  const skills = join(home, 'Gungnir/skills');
  await member(skills, 'alpha');
  const memberPath = join(skills, 'alpha');
  const single = await importSkill(memberPath, undefined, { dryRun: true });
  assert.equal(single.batch, null);
  await member(skills, 'beta');
  const plan = await importSkill(memberPath, undefined, { dryRun: true });
  assert.equal(plan.batch, 'gungnir');
  const installed = await importSkill(join(memberPath, 'SKILL.md'));
  assert.equal(installed.batch, 'gungnir');
  assert.equal(await readFile(join(root, 'gungnir/alpha/SKILL.md'), 'utf8'), doc('alpha'));
  await assert.rejects(stat(join(root, 'gungnir/beta')), { code: 'ENOENT' });
});

test('a flat Markdown member recognizes a sibling skill but not a README', async t => {
  const { home, root } = await fixture(t);
  const dir = join(home, 'Toolkit/skills');
  await mkdir(dir, { recursive: true });
  const first = join(dir, 'alpha.md');
  await writeFile(first, doc('alpha'));
  await writeFile(join(dir, 'README.md'), '# Documentation');
  assert.equal((await importSkill(first, undefined, { dryRun: true })).batch, null);
  await writeFile(join(dir, 'beta.md'), doc('beta'));
  assert.equal((await importSkill(first)).batch, 'toolkit');
  assert.equal(await readFile(join(root, 'toolkit/alpha.md'), 'utf8'), doc('alpha'));
});

test('folder uploads use a real collection name with or without the browser directory prefix', async t => {
  const { root } = await fixture(t);
  const upload = { name: 'Gungnir', entries: [
    entry('Gungnir/README.md', 'documentation'),
    entry('Gungnir/skills/alpha/SKILL.md', doc('alpha')),
    entry('Gungnir/skills/beta/SKILL.md', doc('beta')),
  ] };
  const plan = await importUploadedSkill(upload, undefined, { dryRun: true });
  assert.equal(plan.batch, 'gungnir');
  assert.deepEqual(plan.pending.map(p => p.dest).sort(), [join(root, 'gungnir/alpha'), join(root, 'gungnir/beta')]);
  await assert.rejects(stat(root), { code: 'ENOENT' });
  const result = await importUploadedSkill(upload);
  assert.equal(result.batch, 'gungnir');
  assert.equal(await readFile(join(root, 'gungnir/beta/SKILL.md'), 'utf8'), doc('beta'));
  const other = await importUploadedSkill({ name: '工具集', entries: [
    entry('alpha/SKILL.md', doc('alpha')), entry('beta.md', doc('beta')),
  ] });
  assert.equal(other.batch, '工具集');
  assert.equal(await readFile(join(root, '工具集/beta.md'), 'utf8'), doc('beta'));
});

function archive(name, files) {
  const bytes = zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)])));
  return { name, zip: Buffer.from(bytes).toString('base64') };
}

test('ZIP collections use the wrapper or archive name and never a temporary upload directory', async t => {
  const { root } = await fixture(t);
  const repo = archive('download.zip', {
    'Unity-main/skills/alpha/SKILL.md': doc('alpha'), 'Unity-main/skills/beta/SKILL.md': doc('beta'),
    'Unity-main/README.md': 'documentation', '__MACOSX/._stuff': 'metadata',
  });
  assert.equal((await importUploadedSkill(repo)).batch, 'unity');
  assert.equal(await readFile(join(root, 'unity/alpha/SKILL.md'), 'utf8'), doc('alpha'));
  const flat = archive('My Kit.zip', { 'one/SKILL.md': doc('one'), 'two/SKILL.md': doc('two') });
  assert.equal((await importUploadedSkill(flat)).batch, 'my-kit');
  assert.equal((await importUploadedSkill(flat, undefined, { batch: 'custom' })).batch, 'custom');
  assert.equal((await importUploadedSkill({ zip: flat.zip })).code, 'error.batch.invalid');
  assert.equal((await importUploadedSkill({ ...flat, name: '../unsafe.zip' })).code, 'error.batch.invalid');
});

test('one skill with supporting documents stays independent, including a managed root SKILL.md package', async t => {
  const { home, root } = await fixture(t);
  const local = join(home, 'notes');
  await member(local, 'alpha');
  await writeFile(join(local, 'README.md'), 'documentation');
  await writeFile(join(local, 'CHANGELOG.md'), 'release notes');
  const one = await importSkill(local);
  assert.equal(one.batch, null);
  assert.deepEqual(one.imported.map(i => i.name), ['alpha']);
  const zip = archive('one.zip', { 'repo/README.md': 'text', 'repo/solo/SKILL.md': doc('solo') });
  assert.equal((await importUploadedSkill(zip)).batch, null);
  assert.equal(await readFile(join(root, 'solo/SKILL.md'), 'utf8'), doc('solo'));
  await member(join(root, 'batch'), 'other');
  const pack = { name: 'batch', entries: [entry('SKILL.md', doc('member')), entry('guide.md', 'resource')] };
  assert.equal((await importUploadedSkill(pack)).batch, null);
  assert.equal(await readFile(join(root, 'member/guide.md'), 'utf8'), 'resource');
  const selected = await importUploadedSkill(pack, undefined, { batch: 'tools' });
  assert.equal(selected.batch, 'tools');
  assert.equal(await readFile(join(root, 'tools/member/guide.md'), 'utf8'), 'resource');
});

test('a wrapped single skill cannot overwrite a group or implicitly join its own namesake', async t => {
  const { root } = await fixture(t);
  await member(join(root, 'tools'), 'keep');
  const input = { name: 'tools', entries: [entry('tools/SKILL.md', doc('tools'))] };
  for (const dryRun of [true, false]) {
    const result = await importUploadedSkill(input, undefined, { conflict: 'overwrite', dryRun });
    assert.equal(result.ok, false);
    assert.equal(result.failed[0].code, 'error.import.namespace');
  }
  assert.equal(await readFile(join(root, 'tools/keep/SKILL.md'), 'utf8'), doc('keep'));
  await assert.rejects(stat(join(root, 'tools/tools')), { code: 'ENOENT' });
});

test('flat skills at archive root take precedence over a lone resource folder', async t => {
  const { root } = await fixture(t);
  const upload = archive('FlatTools.zip', {
    'one.md': doc('one'), 'two.md': doc('two'), 'docs/guide.md': 'guide',
  });
  const result = await importUploadedSkill(upload);
  assert.equal(result.batch, 'flat-tools');
  assert.equal(await readFile(join(root, 'flat-tools/one.md'), 'utf8'), doc('one'));
});

test('creation honors the selected group, not an unsafe, occupied or unsupported directory', async t => {
  const { home, root } = await fixture(t);
  const input = { name: 'new-skill', description: 'Test', body: 'Instructions' };
  const create = (batch, target) => createSkill(input, undefined, { batch, ...target && { root: target } });
  const created = await create('custom');
  assert.equal(created.batch, 'custom');
  assert.equal(created.name, 'new-skill');
  assert.equal(created.path, join(root, 'custom/new-skill/SKILL.md'));
  assert.match(await readFile(created.path, 'utf8'), /name: new-skill/);
  assert.equal((await create('custom')).code, 'error.create.conflict');
  assert.equal((await create('../unsafe')).code, 'error.batch.invalid');
  assert.equal((await create(['team'])).code, 'error.batch.invalid');
  assert.equal((await create('custom', userRoots().find(item => item.key === 'agents'))).code, 'error.batch.unsupported');
  const solo = await create('');
  assert.equal(solo.path, join(root, 'new-skill/SKILL.md'));
  assert.equal((await create('new-skill')).code, 'error.batch.conflict');
  await symlink(home, join(root, 'redirect'));
  assert.equal((await create('redirect')).code, 'error.batch.unsafe');
  await assert.rejects(stat(join(home, 'new-skill')), { code: 'ENOENT' });
});

test('grouped imports and creation refuse writes below linked destinations', async t => {
  const { home, root } = await fixture(t);
  const src = join(home, 'Team');
  await member(src, 'alpha');
  await member(src, 'beta');
  const outside = join(home, 'outside');
  await mkdir(outside);
  await mkdir(dirname(root), { recursive: true });
  await symlink(outside, root);
  for (const dryRun of [true, false]) {
    assert.equal((await importSkill(src, undefined, { dryRun })).code, 'error.root.unsafe');
  }
  const input = { name: 'sample', description: 'Test', body: 'Body' };
  assert.equal((await createSkill(input, undefined, { batch: 'team' })).code, 'error.root.unsafe');
  await assert.rejects(stat(join(outside, 'team')), { code: 'ENOENT' });
});

test('unsafe or ambiguous group destinations are never replaced or silently flattened', async t => {
  const { home, root } = await fixture(t);
  const source = join(home, 'My Kit');
  await member(source, 'alpha');
  await member(source, 'beta');
  await mkdir(root, { recursive: true });
  await symlink(home, join(root, 'my-kit'));
  await member(root, 'occupied');
  for (const dryRun of [true, false]) {
    assert.equal((await importSkill(source, undefined, { dryRun })).code, 'error.batch.unsafe');
    assert.equal((await importSkill(source, undefined, { dryRun, batch: 'occupied' })).code, 'error.batch.conflict');
    assert.equal((await importSkill(join(root, 'occupied'), undefined, { dryRun, batch: 'copy' })).code, 'error.import.overlap');
  }
  await assert.rejects(stat(join(root, 'alpha')), { code: 'ENOENT' });
  await assert.rejects(stat(join(home, 'alpha')), { code: 'ENOENT' });
});

test('non-DSH destinations keep their flat import behavior', async t => {
  const { home } = await fixture(t);
  const agents = userRoots().find(item => item.key === 'agents');
  const src = join(home, 'Team');
  await member(src, 'one');
  await member(src, 'two');
  assert.equal((await importSkill(src, undefined, { root: agents })).batch, null);
  assert.equal(await readFile(join(agents.path, 'one/SKILL.md'), 'utf8'), doc('one'));
  const pack = archive('Kit.zip', { 'a/SKILL.md': doc('a'), 'b/SKILL.md': doc('b') });
  assert.equal((await importUploadedSkill(pack, undefined, { root: agents })).batch, null);
  assert.equal(await readFile(join(agents.path, 'a/SKILL.md'), 'utf8'), doc('a'));
  assert.equal((await importSkill(src, undefined, { root: agents, batch: 'team' })).code, 'error.batch.unsupported');
});
