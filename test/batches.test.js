import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assignSkillCategory, createCategory, deleteSkill, getProviderSkill, importSkill,
  listProviderCandidates, listTrash, moveSkill, readManagerState, reloadRootPathOverrides,
  resolveEntry, restoreTrash, scanEntries, setBatchEnabled, setSkillEnabled, setSkillNote,
  skillDetail, skillEntryPath, state, userRoots,
} from '../vendor/skills/lib/core.js';

function document(name, body = `${name} body`) {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`;
}

test('DSH batches are discovered, switched, managed and imported as one level', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-skill-batches-')));
  const env = { ...process.env };
  Object.assign(process.env, { HOME: home, DSH_HOME: join(home, '.dsh'), DSH_AGENTS_HOME: join(home, '.agents') });
  reloadRootPathOverrides();
  try {
    const user = userRoots().find(root => root.key === 'dsh');
    assert.ok(user);
    const teamA = join(user.path, 'team-a');
    const teamB = join(user.path, 'team-b');
    const alphaDoc = document('alpha');
    const betaDoc = document('beta');
    const gammaDoc = document('gamma');
    const deltaDoc = document('delta');
    for (const [batch, skill, content] of [
      [teamA, 'alpha', alphaDoc], [teamA, 'beta', betaDoc], [teamB, 'gamma', gammaDoc],
    ]) {
      await mkdir(join(batch, skill), { recursive: true });
      await writeFile(join(batch, skill, 'SKILL.md'), content);
    }
    await mkdir(join(user.path, 'solo'), { recursive: true });
    await writeFile(join(user.path, 'solo', 'SKILL.md'), document('solo'));

    const scan = await scanEntries(user);
    assert.deepEqual(scan.entries.map(entry => entry.name), ['solo', 'team-a/alpha', 'team-a/beta', 'team-b/gamma']);
    assert.equal((await resolveEntry(user, 'team-a/alpha')).docPath, join(teamA, 'alpha', 'SKILL.md'));
    assert.equal(skillEntryPath(user.path, 'team-a/alpha'), join(teamA, 'alpha'));
    assert.equal(skillEntryPath(user.path, 'team-a/alpha/deep'), null);
    assert.equal(skillEntryPath(join(home, 'other'), 'team-a/alpha'), null);

    let snapshot = await state();
    let dsh = snapshot.roots.find(root => root.key === 'dsh');
    assert.deepEqual(dsh.batches.map(batch => batch.name), ['team-a', 'team-b']);
    assert.equal(dsh.batches[0].enabled, true);
    assert.deepEqual(dsh.batches[0].skills, ['team-a/alpha', 'team-a/beta']);
    let alpha = dsh.skills.find(skill => skill.name === 'team-a/alpha');
    assert.equal(alpha.batch, 'team-a');
    assert.equal(alpha.batchDisabled, false);
    assert.equal(alpha.sourceReadOnly, false);
    assert.equal(alpha.batch, 'team-a');
    assert.equal(dsh.skills.find(skill => skill.name === 'solo').batch, null);

    const detail = await skillDetail('dsh', 'team-a/alpha');
    assert.equal(detail.batch, 'team-a');
    assert.equal(detail.batchDisabled, false);
    assert.equal(detail.sourceReadOnly, false);
    assert.equal(detail.body, 'alpha body');

    const off = await setBatchEnabled(user, 'team-a', false);
    assert.equal(off.enabled, false);
    assert.equal(off.changed, true);
    assert.deepEqual(off.skills.sort(), ['team-a/alpha', 'team-a/beta']);
    assert.equal((await setBatchEnabled(user, 'team-a', false)).changed, false);

    snapshot = await state();
    dsh = snapshot.roots.find(root => root.key === 'dsh');
    assert.equal(dsh.batches.find(batch => batch.name === 'team-a').enabled, false);
    alpha = dsh.skills.find(skill => skill.name === 'team-a/alpha');
    assert.equal(alpha.enabled, false);
    assert.equal(alpha.batchDisabled, true);
    assert.equal(alpha.managerEnabled, false);
    assert.equal(alpha.effectiveModelInvocable, false);
    assert.equal(alpha.effectiveUserInvocable, false);
    const candidates = await listProviderCandidates();
    const alphaCandidate = candidates.find(item => item.locator.rootKey === 'dsh' && item.name === 'alpha');
    assert.ok(alphaCandidate, 'disabled batch candidate still participates in policy overlay');
    assert.equal(alphaCandidate.invocation.modelInvocable, false);
    assert.equal(alphaCandidate.invocation.userInvocable, false);
    assert.equal(alphaCandidate.resourceBase.path, join(teamA, 'alpha'));
    assert.equal(alphaCandidate.metadata.dshSkillsManager.batch, 'team-a');
    assert.equal(alphaCandidate.metadata.dshSkillsManager.batchDisabled, true);
    assert.ok(await getProviderSkill(alphaCandidate));

    await mkdir(join(teamA, 'delta'), { recursive: true });
    await writeFile(join(teamA, 'delta', 'SKILL.md'), deltaDoc);
    snapshot = await state();
    dsh = snapshot.roots.find(root => root.key === 'dsh');
    const inherited = dsh.skills.find(skill => skill.name === 'team-a/delta');
    assert.equal(inherited.batch, 'team-a');
    assert.equal(inherited.batchDisabled, true);
    assert.equal(inherited.enabled, false);

    await setSkillEnabled(user, 'team-a/alpha', true);
    snapshot = await state();
    alpha = snapshot.roots.find(root => root.key === 'dsh').skills.find(skill => skill.name === 'team-a/alpha');
    assert.equal(alpha.managerOverride, true);
    assert.equal(alpha.batchDisabled, true);
    assert.equal(alpha.enabled, false, 'batch switch outranks a per-skill enable');

    assert.equal((await setBatchEnabled(user, 'team-a', true)).changed, true);
    snapshot = await state();
    dsh = snapshot.roots.find(root => root.key === 'dsh');
    assert.equal(dsh.batches.find(batch => batch.name === 'team-a').enabled, true);
    assert.equal(dsh.skills.find(skill => skill.name === 'team-a/alpha').enabled, true);
    assert.equal(dsh.skills.find(skill => skill.name === 'team-a/delta').enabled, true);

    await setSkillEnabled(user, 'team-a/alpha', false);
    const created = await createCategory('dsh', 'Batch test');
    assert.ok(created.category);
    const categoryId = created.category.id;
    await assignSkillCategory('dsh', 'team-b/gamma', categoryId);
    await setSkillNote('dsh', 'team-b/gamma', 'kept note');
    await setSkillEnabled(user, 'team-b/gamma', false);

    const moved = await moveSkill(user, 'team-b/gamma', 'team-a');
    assert.equal(moved.batch, 'team-a');
    assert.equal(moved.destination, 'team-a/gamma');
    assert.equal(moved.path, join(teamA, 'gamma'));
    await assert.rejects(stat(join(teamB, 'gamma')), error => error.code === 'ENOENT');
    snapshot = await state();
    dsh = snapshot.roots.find(root => root.key === 'dsh');
    const gamma = dsh.skills.find(skill => skill.name === 'team-a/gamma');
    assert.ok(gamma);
    assert.equal(gamma.enabled, false, 'per-skill disable follows the moved name');
    assert.equal(gamma.categoryId, categoryId, 'category membership follows the moved name');
    assert.equal(gamma.customNote, 'kept note', 'custom note follows the moved name');
    assert.equal(dsh.skills.some(skill => skill.name === 'team-b/gamma'), false);

    const back = await moveSkill(user, 'team-a/gamma', '');
    assert.equal(back.batch, null);
    assert.equal(back.path, join(user.path, 'gamma'));
    snapshot = await state();
    dsh = snapshot.roots.find(root => root.key === 'dsh');
    assert.equal(dsh.skills.find(skill => skill.name === 'gamma').categoryId, categoryId);
    assert.equal(dsh.skills.find(skill => skill.name === 'gamma').customNote, 'kept note');
    assert.equal(dsh.batches.some(batch => batch.name === 'team-b'), false);

    const removed = await deleteSkill(user, 'team-a/delta');
    assert.equal(removed.name, 'team-a/delta');
    await assert.rejects(stat(join(teamA, 'delta')), error => error.code === 'ENOENT');
    const trashed = (await listTrash()).find(item => item.name === 'team-a/delta');
    assert.ok(trashed, 'batch skill is moved to the trash with its nested name');
    const restored = await restoreTrash(trashed.id);
    assert.equal(restored.name, 'team-a/delta');
    assert.equal(await readFile(join(teamA, 'delta', 'SKILL.md'), 'utf8'), deltaDoc);

    assert.equal((await deleteSkill(user, 'team-a')).code, 'error.skill.notFound');
    assert.ok((await stat(teamA)).isDirectory());

    const incoming = join(home, 'incoming');
    await mkdir(join(incoming, 'one'), { recursive: true });
    await mkdir(join(incoming, 'two'), { recursive: true });
    await writeFile(join(incoming, 'one', 'SKILL.md'), document('one'));
    await writeFile(join(incoming, 'two', 'SKILL.md'), document('two'));
    const imported = await importSkill(incoming, undefined, { root: user, batch: 'team-c', conflict: 'skip' });
    assert.equal(imported.batch, 'team-c');
    assert.deepEqual(imported.imported.map(item => item.name).sort(), ['one', 'two']);
    assert.equal(await readFile(join(user.path, 'team-c', 'one', 'SKILL.md'), 'utf8'), document('one'));
    snapshot = await state();
    assert.ok(snapshot.roots.find(root => root.key === 'dsh').batches.some(batch => batch.name === 'team-c'));

    const invalid = await importSkill(incoming, undefined, { root: user, batch: 'bad/name' });
    assert.equal(invalid.code, 'error.batch.invalid');
    const reserved = await importSkill(incoming, undefined, { root: user, batch: 'node_modules' });
    assert.equal(reserved.code, 'error.batch.invalid');
    assert.equal((await setBatchEnabled(user, 'team-a/alpha', false)).code, 'error.batch.invalid');
    const agents = userRoots().find(root => root.key === 'agents');
    assert.ok(agents);
    await mkdir(agents.path, { recursive: true });
    assert.equal((await setBatchEnabled(agents, 'team-a', false)).code, 'error.batch.unsupported');
    assert.equal((await moveSkill(agents, 'solo', 'team-a')).code, 'error.batch.unsupported');

    const policy = await readManagerState();
    assert.ok(policy.state.disabledBatches);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    reloadRootPathOverrides();
    await rm(home, { recursive: true, force: true });
  }
});
