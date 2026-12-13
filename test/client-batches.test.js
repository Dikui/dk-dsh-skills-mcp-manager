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

// small/regression — exercise callbacks from the actual generated settings slot.
// Supply only the external host hooks, element capture and HTTP transport. Keep
// the whole factory intact: extracting BatchPayload hid a scope error in 0.0.6.
async function settings({ copies = [], catalogRefreshFails = false } = {}) {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const requests = [], hooks = [], controls = [], effects = [];
  const installRoots = ['dsh', 'agents'].map(key => ({ key, available: true, path: `/${key}` }));
  const repo = { id: 'repo', owner: 'example', name: 'toolkit', skills: [{
    name: 'alpha', path: 'alpha', status: copies.length ? 'installed' : 'available', installations: copies,
  }] };
  let entry, bundle, index;
  const window = new EventTarget();
  window.__ModuleLoader__ = { load: value => { bundle = value; } };
  const fetch = async (url, init) => {
    const path = url.split('dsh-skills-manager')[1].split('?')[0];
    if (path === '/workspace-skills') return Response.json({ ok: true, data: { roots: [] } });
    if (init?.body) requests.push({ path, body: JSON.parse(init.body) });
    if (catalogRefreshFails && path === '/repositories' && requests.some(r => r.path === '/catalog/install')) {
      throw new Error('offline');
    }
    const data = {
      '/catalog/install': { name: 'alpha', batch: 'toolkit' },
      '/import': { imported: [{ name: 'one' }], batch: 'tools' },
      '/state': { roots: [{ key: 'dsh', mutable: true, path: '/dsh', enabled: true,
        skills: [{ name: 'tools/alpha', batch: 'tools', enabled: true, installSource: { id: 'repo', path: 'alpha' } }],
        batches: [{ name: 'tools', enabled: true, skills: ['tools/alpha'] }],
      }], writeDestinations: installRoots },
      '/repositories': { installRoots, repositories: [repo] },
      '/workspaces': { items: [{ name: 'project', path: '/work', projectRoot: '/work', registeredPaths: ['/work'], available: true }] },
      '/clawhub/list': { items: [{ ownerHandle: 'example', slug: 'alpha' }] },
      '/repositories/preview': { changes: [{ path: 'SKILL.md', kind: 'changed' }], token: 'reviewed', localModified: false },
    }[path] ?? { name: 'alpha', results: [] };
    return Response.json({ ok: true, data });
  };
  vm.runInNewContext(source, { window, fetch, Headers, URLSearchParams, AbortController, CustomEvent, btoa });
  const react = {
    createElement: (component, props, ...children) => ({ ...props, component, children }),
    useState(initial) {
      const key = index++;
      if (!(key in hooks)) hooks[key] = typeof initial === 'function' ? initial() : initial;
      return [hooks[key], value => { hooks[key] = typeof value === 'function' ? value(hooks[key]) : value; }];
    },
    useRef: value => hooks[index++] ??= { current: value },
    useMemo: fn => fn(),
    useEffect(fn, deps) {
      const key = index++, prev = hooks[key];
      if (!deps || !prev || deps.some((v, i) => v !== prev[i])) effects.push(fn);
      hooks[key] = deps;
    },
  };
  const client = bundle.factory(name => name === 'react' ? react : { Input: {} });
  client.apply({
    effect: fn => fn(), locale: { register() {}, bind: () => key => key },
    slots: { inject: (_, fn) => fn(), register: (_, fn) => { entry = fn; } },
  });
  function visit() {
    controls.length = index = 0;
    const pane = entry({}).children[2].children[0];
    const [skills, local] = pane.component(pane).children;
    const page = skills.component(skills);
    function capture(node) {
      if (Array.isArray(node)) return node.forEach(capture);
      if (!node?.children) return;
      controls.push(node);
      capture(node.children);
      capture(node.footer);
      if (node.userDestinations) capture(node.component(node));
    }
    capture(page.component(page));
    capture(local.component(local));
    effects.splice(0).forEach(fn => fn());
  }
  async function act(callback) {
    await callback();
    visit();
    await new Promise(resolve => setImmediate(resolve));
    visit();
  }
  const find = label => {
    const item = controls.findLast(c => c['aria-label'] === label || c.className === label || c.label === label || c.children.includes(label));
    assert.ok(item, `Missing ${label}: ${controls.map(c => c['aria-label'] || c.label || c.children.find(x => typeof x === 'string' && x.length < 60)).filter(Boolean).join(', ')}`);
    return item;
  };
  const click = label => act(() => {
    const item = find(label);
    assert.ok(!item.disabled, `${label} is disabled`);
    return item.onClick();
  });
  await act(() => {});
  const repositories = async () => {
    await act(() => find('dssm-scope-tabs').onChange('repositories'));
    await click('dssm-source-toggle');
  };
  const batch = () => controls.find(c => c.component === 'input' && c.type === 'text');
  const enterBatch = value => act(() => batch().onChange({ target: { value } }));
  const upload = async paths => {
    await act(() => find('btn.add').onChange('import'));
    const files = paths.map(path => ({
      name: path.split('/').at(-1), webkitRelativePath: path, size: 1,
      arrayBuffer: async () => Uint8Array.of(97).buffer,
    }));
    const picker = controls.find(c => paths.some(path => path.includes('/')) ? c.webkitdirectory === '' : c.accept === '.zip,.md');
    await act(() => picker.onChange({ target: { files } }));
  };
  const changeDestination = patch => act(() => controls.findLast(c => c.userDestinations).onChange(patch));
  return { requests, find, act, click, repositories, controls, enterBatch, batch, changeDestination, upload };
}

test('repository install submits without a group by default, even for a known owner', async () => {
  const ui = await settings();
  await ui.repositories();
  await ui.click('repo.install');
  await ui.click('repo.install');
  assert.deepEqual(ui.requests.at(-1), { path: '/repositories/install', body: { root: 'dsh', id: 'repo', path: 'alpha' } });
});

test('a repository group applies to just one submission, not the next dialog', async () => {
  const ui = await settings();
  await ui.repositories();
  await ui.click('repo.install');
  await ui.enterBatch(' team ');
  await ui.click('repo.install');
  assert.equal(ui.requests.at(-1).body.batch, 'team');
  await ui.click('repo.install');
  assert.equal(ui.batch().value, '');
});

test('bulk install offers the same optional DSH group as single installs', async () => {
  const ui = await settings();
  await ui.repositories();
  await ui.act(() => ui.find('repo.bulk.selectSkill').onChange(true));
  await ui.click('repo.bulk.install');
  assert.ok(ui.batch(), 'missing optional group in bulk review');
  await ui.enterBatch(' toolkit ');
  await ui.click('repo.bulk.apply');
  assert.deepEqual(ui.requests.at(-1), {
    path: '/repositories/installMany', body: { items: [{ id: 'repo', path: 'alpha' }], root: 'dsh', batch: 'toolkit' },
  });
});

test('market installs accept a custom group without inheriting a cancelled repository choice', async () => {
  const ui = await settings();
  await ui.repositories();
  await ui.click('repo.install');
  await ui.enterBatch('cancelled');
  await ui.click('repo.cancel');
  await ui.click('repo.subsource.clawhub');
  await ui.click('repo.install');
  assert.equal(ui.batch().value, '');
  await ui.enterBatch(' desired ');
  await ui.click('repo.install');
  assert.deepEqual(ui.requests.at(-1), {
    path: '/catalog/install', body: { catalog: 'clawhub', owner: 'example', slug: 'alpha', name: 'alpha', root: 'dsh', batch: 'desired' },
  });
});

test('market uninstall keeps the server-selected group if refresh fails', async () => {
  const ui = await settings({ catalogRefreshFails: true });
  await ui.repositories();
  await ui.click('repo.subsource.clawhub');
  await ui.click('repo.install');
  await ui.enterBatch('   ');
  await ui.click('repo.install');
  assert.ok(!('batch' in ui.requests.at(-1).body));
  await ui.click('repo.uninstall');
  await ui.click('repo.confirmUninstall');
  assert.deepEqual(ui.requests.at(-1), { path: '/delete', body: { root: 'dsh', name: 'toolkit/alpha' } });
});

test('changing to Agents hides and discards the DSH group', async () => {
  const ui = await settings();
  await ui.repositories();
  await ui.click('repo.install');
  await ui.enterBatch('unused');
  await ui.changeDestination({ location: 'agents' });
  assert.equal(ui.batch(), undefined);
  await ui.click('repo.install');
  assert.deepEqual(ui.requests.at(-1).body, { root: 'agents', id: 'repo', path: 'alpha' });
});

test('local install preselects the clicked group and defaults to automatic from the root', async () => {
  const ui = await settings();
  const fields = () => ui.controls.filter(c => c.component === 'input');
  const submit = async source => {
    await ui.act(() => fields()[1].onChange({ target: { value: source } }));
    await ui.act(() => ui.controls.find(c => c.component === 'form').onSubmit({ preventDefault() {} }));
  };
  await ui.click('dssm-source-toggle');
  await ui.click('Install into this batch');
  assert.equal(fields()[0].value, 'tools');
  await submit('/incoming/one');
  assert.deepEqual(ui.requests.at(-1), { path: '/import', body: { root: 'dsh', source: '/incoming/one', batch: 'tools', conflict: 'skip' } });
  await ui.click('Close');
  await ui.click('Install batch');
  assert.equal(fields()[0].value, '');
  await submit('/incoming/kit');
  assert.deepEqual(ui.requests.at(-1), { path: '/import', body: { root: 'dsh', source: '/incoming/kit', conflict: 'skip' } });
  assert.ok(ui.controls.some(c => c.children.some(text => typeof text === 'string' && text.includes('tools/'))), 'actual destination missing from import feedback');
});

test('new skills can be created in a named group using the shared DSH destination', async () => {
  const ui = await settings();
  await ui.act(() => ui.find('btn.add').onChange('create'));
  await ui.enterBatch(' utilities ');
  for (const key of ['name', 'description', 'body']) {
    await ui.act(() => ui.controls.find(c => c.placeholder === `create.${key}.placeholder`).onChange({ target: { value: key } }));
  }
  await ui.click('btn.create.now');
  assert.deepEqual(ui.requests.at(-1), {
    path: '/create', body: { name: 'name', description: 'description', body: 'body', root: 'dsh', batch: 'utilities' },
  });
});

test('ZIP uploads preserve the archive name and never send user groups to a workspace', async () => {
  const ui = await settings();
  await ui.upload(['Toolkit.zip']);
  await ui.enterBatch('other');
  await ui.act(() => ui.find('dest.scope').onChange('workspace'));
  await ui.act(() => ui.find('dest.workspace').onChange('/work'));
  assert.equal(ui.batch(), undefined);
  await ui.click('btn.import.now');
  assert.deepEqual(ui.requests.at(-1), { path: '/upload', body: { workspace: '/work', name: 'Toolkit.zip', zip: 'YQ==' } });
});

test('folder uploads keep the original collection name and relative Markdown paths', async () => {
  const ui = await settings();
  await ui.upload(['Toolkit/alpha.md', 'Toolkit/beta.md']);
  await ui.click('btn.import.now');
  assert.deepEqual(ui.requests.at(-1), { path: '/upload', body: { root: 'dsh', name: 'Toolkit', entries: [
    { path: 'Toolkit/alpha.md', data: 'YQ==' }, { path: 'Toolkit/beta.md', data: 'YQ==' },
  ] } });
});

for (const paths of [['alpha/SKILL.md', 'beta/SKILL.md'], ['alpha.md', 'beta.md']]) {
  test(`unrelated uploads (${paths[0]}, ${paths[1]}) require a group instead of using the first filename`, async () => {
    const ui = await settings();
    await ui.upload(paths);
    assert.equal(ui.find('btn.import.now').disabled, true);
    await ui.enterBatch(' together ');
    await ui.click('btn.import.now');
    assert.deepEqual(ui.requests.at(-1), { path: '/upload', body: { root: 'dsh', name: '', batch: 'together',
      entries: paths.map(path => ({ path, data: 'YQ==' })),
    } });
  });
}

const installed = { installedRoot: 'dsh', batch: 'tools', tracked: true, canUninstall: true, updateAvailable: true };

test('manage update finds a grouped skill by its repository name', async () => {
  const ui = await settings({ copies: [installed] });
  await ui.click('dssm-source-toggle');
  await ui.click('dssm-cat-main');
  await ui.act(() => ui.find('btn.more').onChange('update'));
  await ui.click('repo.review');
  assert.equal(ui.requests.at(-1).body.batch, 'tools');
});

test('update preview, update and uninstall identify the same DSH group', async () => {
  const ui = await settings({ copies: [installed] });
  await ui.repositories();
  await ui.click('repo.review');
  await ui.click('repo.confirmUpdate');
  await ui.click('repo.uninstall');
  await ui.click('repo.confirmUninstall');
  const copy = { root: 'dsh', id: 'repo', path: 'alpha', batch: 'tools' };
  assert.deepEqual(ui.requests, [
    { path: '/repositories/preview', body: { ...copy, rollback: false } },
    { path: '/repositories/update', body: { ...copy, token: 'reviewed', overwrite: false } },
    { path: '/repositories/uninstall', body: copy },
  ]);
});

test('bulk uninstall targets only the selected copy of the same skill across groups', async () => {
  const ui = await settings({ copies: [installed, { ...installed, batch: 'other' }] });
  await ui.repositories();
  await ui.act(() => ui.find('repo.bulk.selectCopy').onChange(true));
  await ui.click('repo.bulk.uninstall');
  await ui.click('repo.bulk.apply');
  assert.deepEqual(ui.requests.at(-1), {
    path: '/repositories/uninstallMany', body: { items: [{ id: 'repo', path: 'alpha', root: 'dsh', batch: 'other' }] },
  });
});
