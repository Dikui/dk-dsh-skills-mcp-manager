import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// small/spec — the generated Skills page must place batches inside the source
// list and keep the members out of the normal category rows.
test('generated Skills page renders batches as collapsible source groups', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const start = source.indexOf('function BatchSection(');
  const end = source.indexOf('function Ke(a,n,f,N){var w=(f||$)', start);
  assert.ok(start > 0 && end > start, 'batch group anchors missing');
  assert.ok(source.includes('dssm-cat dssm-batch'), 'batch group class missing');
  assert.ok(source.includes('dsh-batch-install'), 'batch install event missing');
  assert.ok(!source.includes('Skill batches'), 'standalone batch panel should be removed');
  assert.ok(!source.includes('function BatchPanel'), 'standalone batch panel should be removed');

  const calls = [];
  const actions = [];
  const context = {
    o: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
    e: key => key,
    U: new Proxy({}, { get: () => true }),
    z: () => {},
    ce: '',
    K: {},
    k: false,
    Rr: skill => skill.enabled !== false,
    oo: (checked, label, disabled, onClick) => ({ type: 'switch', checked, label, disabled, onClick }),
    Kt: (label, icon, onClick) => ({ type: 'action', label, onClick }),
    Ha: () => ({ type: 'chevron' }),
    jr: () => ({ type: 'folder-open' }),
    lr: () => ({ type: 'folder' }),
    it: () => ({ type: 'icon' }),
    ae: (...args) => actions.push(args),
    Hr0: (...args) => { calls.push(args); return { type: 'hr0', args }; },
    window: { dispatchEvent: () => {} },
    CustomEvent: function CustomEvent() {},
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.__Hr = Hr;`, context);

  const batchSkills = [
    { skill: { name: 'alpha', batch: 'gungnir', categoryId: '', enabled: true, loadable: true } },
    { skill: { name: 'beta', batch: 'gungnir', categoryId: '', enabled: true, loadable: true } },
  ];
  const rootSkill = { skill: { name: 'solo', categoryId: '', enabled: true, loadable: true } };
  const rows = [...batchSkills, rootSkill];
  const root = {
    key: 'dsh', mutable: true, enabled: true, categories: [], categoryOrder: {},
    batches: [{ name: 'gungnir', path: '/tmp/dsh/skills/gungnir', enabled: true, available: true }],
  };

  const tree = context.__Hr(root, rows, undefined, undefined, rows);
  assert.equal(tree.type, 'div');
  assert.equal(tree.children.length, 2);
  const section = tree.children[0];
  assert.equal(section.type, 'section');
  assert.match(section.props.className, /dssm-batch/);
  assert.equal(section.props['aria-label'], 'gungnir');

  const [batchCall, restCall] = calls;
  assert.deepEqual(Array.from(batchCall[1], item => item.skill.name), ['alpha', 'beta']);
  assert.deepEqual(Array.from(restCall[1], item => item.skill.name), ['solo']);

  const headerActions = section.children[0].children[1];
  const toggle = headerActions.children.find(item => item && item.type === 'switch');
  assert.ok(toggle, 'batch toggle missing');
  assert.equal(toggle.checked, true);
  toggle.onClick();
  assert.equal(actions[0][0], '/batch-disable');
  assert.equal(actions[0][1].root, 'dsh');
  assert.equal(actions[0][1].batch, 'gungnir');
});

// small/spec — repository and catalog installs must send the optional batch
// selected in the destination picker, and repository dialogs default it to the
// source owner.
test('generated Skills page forwards install batches to the backend', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function BatchPayload('), 'batch payload helper missing');
  assert.ok(source.includes('BatchPayload(Ce(c),c)'), 'repository install payload missing batch');
  assert.ok(source.includes('BatchPayload(Ce(te),te)'), 'bulk/catalog install payload missing batch');
  assert.ok(source.includes('value:te.batch'), 'batch destination field missing');
  assert.ok(source.includes('String(s.owner).toLowerCase()'), 'repository batch default missing');
  assert.ok(source.includes('t.installedRoot==="dsh"?{batch:t.batch||""}'), 'copy batch payload missing');

  const context = {
    Object,
    o: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
  };
  vm.runInNewContext(`${source.slice(source.indexOf('function BatchPayload('), source.indexOf('function BatchSection('))}\nthis.__payload = BatchPayload;`, context);
  const base = { root: 'dsh' };
  const payload = context.__payload(base, { batch: ' gungnir ' });
  assert.equal(payload.root, 'dsh');
  assert.equal(payload.batch, 'gungnir');
  assert.equal(context.__payload(base, { batch: '   ' }), base);
  assert.equal(context.__payload(base, null), base);
});
