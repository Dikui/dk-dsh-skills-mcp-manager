const React = require('react');
const h = React.createElement;
const id = 'dk-dsh-skills-mcp-manager';

const API_PREFIX = '/api/michengai/dsh-skills-manager';
const IS_ZH = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '');

const TEXT = IS_ZH ? {
  install: '安装批次',
  title: '从本地目录安装技能',
  hint: '可指定技能组。留空时，技能集合自动分组，独立技能安装到根目录。',
  batchName: '技能组（可选）',
  automatic: '留空自动选择',
  sourcePath: '来源目录（绝对路径）',
  conflict: '同名技能',
  skip: '跳过',
  overwrite: '覆盖',
  installAction: '安装',
  installing: '正在安装…',
  close: '关闭',
  imported: '导入完成',
  skipped: '跳过',
  failed: '失败',
} : {
  install: 'Install batch',
  title: 'Install skills from a local folder',
  hint: 'Choose a skill group, or leave blank to group collections automatically and install standalone skills at the root.',
  batchName: 'Skill group (optional)',
  automatic: 'Automatic if blank',
  sourcePath: 'Source directory (absolute path)',
  conflict: 'On duplicate',
  skip: 'Skip',
  overwrite: 'Overwrite',
  installAction: 'Install',
  installing: 'Installing…',
  close: 'Close',
  imported: 'Imported',
  skipped: 'Skipped',
  failed: 'Failed',
};

const labelStyle = { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #666)' };
const inputStyle = {
  width: '100%', boxSizing: 'border-box', padding: '7px 9px',
  border: '1px solid var(--dsw-alias-border-secondary, #ccc)', borderRadius: 6,
  background: 'var(--dsw-alias-bg-primary, #fff)',
  color: 'var(--dsw-alias-label-primary, #111)', fontSize: 13,
};
const buttonStyle = {
  padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: 13,
  border: '1px solid var(--dsw-alias-border-secondary, #ccc)',
  background: 'var(--dsw-alias-bg-secondary, #f5f5f5)',
  color: 'var(--dsw-alias-label-primary, #111)',
};
const fieldStyle = { display: 'grid', gap: 4 };

function apiUrl(path) {
  const full = API_PREFIX + path;
  if (typeof skills.resolveApiUrl === 'function') return String(skills.resolveApiUrl(full));
  const base = document.baseURI.endsWith('/') ? document.baseURI : document.baseURI + '/';
  return new URL(full.replace(/^\//, ''), base).href;
}

function errorText(payload, status) {
  const value = payload && payload.error;
  if (typeof value === 'string' && value) return value;
  if (value && typeof value.message === 'string' && value.message) return value.message;
  return `HTTP ${status}`;
}

async function request(path, body) {
  const options = body === undefined
    ? { method: 'GET' }
    : {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-skills-manager': '1' },
      body: JSON.stringify(body),
    };
  const response = await fetch(apiUrl(path), options);
  let payload = null;
  try { payload = await response.json(); } catch { /* keep null */ }
  if (!response.ok || !payload || payload.ok === false) {
    throw new Error(errorText(payload, response.status));
  }
  return payload.data;
}

function summaryOf(result, t) {
  const count = list => Array.isArray(list) ? list.length : 0;
  const target = result?.batch ? ` · ${result.batch}/` : '';
  return `${t.imported} ${count(result?.imported)} / ${t.skipped} ${count(result?.skipped)} / ${t.failed} ${count(result?.failed)}${target}`;
}

// Batches are rendered inside skills.Page by build.js. This component only
// provides the install form, kept out of the list so batch rows are not
// duplicated above the Skills section.
function BatchInstall(props) {
  const t = TEXT;
  const [open, setOpen] = React.useState(false);
  const [batchName, setBatchName] = React.useState('');
  const [source, setSource] = React.useState('');
  const [conflict, setConflict] = React.useState('skip');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [notice, setNotice] = React.useState(null);

  React.useEffect(() => {
    const onOpen = event => {
      const name = event && event.detail && event.detail.batch;
      setBatchName(typeof name === 'string' ? name : '');
      setSource('');
      setConflict('skip');
      setOpen(true);
    };
    window.addEventListener('dsh-batch-install', onOpen);
    return () => window.removeEventListener('dsh-batch-install', onOpen);
  }, []);

  async function submit(event) {
    event.preventDefault();
    const name = batchName.trim();
    const from = source.trim();
    if (!from) {
      setError(t.sourcePath);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await request('/import', {
        root: 'dsh', source: from, ...(name ? { batch: name } : {}), conflict,
      });
      setNotice(summaryOf(result, t));
      setSource('');
      if (props.onInstalled) props.onInstalled();
    } catch (caught) {
      setError(String(caught && caught.message ? caught.message : caught));
    } finally {
      setBusy(false);
    }
  }

  function close() {
    if (busy) return;
    setOpen(false);
    setError(null);
    setNotice(null);
  }

  return open ? h('div', {
      style: {
        position: 'fixed', inset: 0, zIndex: 100, padding: 16,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(0,0,0,.35)',
      },
      onMouseDown: event => { if (event.target === event.currentTarget) close(); },
    },
      h('form', {
        onSubmit: submit,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t.title,
        style: {
          width: 'min(560px, calc(100vw - 32px))', maxHeight: 'calc(100vh - 32px)',
          overflow: 'auto', padding: 20, borderRadius: 12, display: 'grid', gap: 12,
          background: 'var(--dsw-alias-bg-primary, #fff)',
          color: 'var(--dsw-alias-label-primary, #111)',
          boxShadow: '0 24px 80px rgba(0,0,0,.28)',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('h3', { style: { margin: 0, fontSize: 16 } }, t.title),
          h('button', {
            type: 'button', onClick: close, style: { ...buttonStyle, marginLeft: 'auto' },
          }, t.close)),
        h('div', { style: labelStyle }, t.hint),
        h('label', { style: fieldStyle },
          h('span', { style: labelStyle }, t.batchName),
          h('input', {
            value: batchName, style: inputStyle, placeholder: t.automatic,
            onChange: event => setBatchName(event.target.value),
          })),
        h('label', { style: fieldStyle },
          h('span', { style: labelStyle }, t.sourcePath),
          h('input', {
            value: source, style: inputStyle, placeholder: '/path/to/skills',
            onChange: event => setSource(event.target.value),
          })),
        h('label', { style: fieldStyle },
          h('span', { style: labelStyle }, t.conflict),
          h('select', {
            value: conflict, style: inputStyle,
            onChange: event => setConflict(event.target.value),
          },
            h('option', { value: 'skip' }, t.skip),
            h('option', { value: 'overwrite' }, t.overwrite))),
        notice ? h('div', { style: { ...labelStyle, fontSize: 12 } }, notice) : null,
        error ? h('div', {
          role: 'alert',
          style: { color: 'var(--dsw-alias-label-danger, #b42318)', fontSize: 12 },
        }, error) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          h('button', { type: 'button', onClick: close, style: buttonStyle }, t.close),
          h('button', { type: 'submit', style: buttonStyle, disabled: busy }, busy ? t.installing : t.installAction))))
    : null;
}

function SkillsPane(props) {
  const [version, setVersion] = React.useState(0);
  return h('div', null,
    h(skills.Page, { ...props, key: version }),
    h(BatchInstall, { onInstalled: () => setVersion(value => value + 1) }));
}

return {
  inject: ['slots', 'locale'],
  apply(ctx) {
    skills.apply(ctx);
    mcp.apply(ctx);
    function Manager(props) {
      const [active, setActive] = React.useState('skills');
      return h('section', null,
        h('h2', null, 'Skills & MCP'),
        h('div', { role: 'group', 'aria-label': 'Skills / MCP', style: { display: 'flex', gap: 8, marginBottom: 16 } },
          ...['skills', 'mcp'].map(key => h('button', {
            key, type: 'button', 'aria-pressed': active === key,
            onClick: () => setActive(key),
            style: { padding: '6px 16px', cursor: 'pointer', fontWeight: active === key ? 700 : 400 },
          }, key === 'skills' ? 'Skills' : 'MCP'))),
        h('div', { hidden: active !== 'skills' }, h(SkillsPane, props)),
        h('div', { hidden: active !== 'mcp' }, h(mcp.Page, { ...props, __ctx: ctx })));
    }
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id, order: 25, label: () => 'Skills & MCP', icon: 'skill',
    }, Manager));
  },
};
