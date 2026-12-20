import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const read = async path => (await readFile(new URL(path, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
let skills = await read('./vendor/skills/lib/client.js');
let mcp = await read('./vendor/mcp/lib/client.js');
// ponytail: pinned bundle anchors; revalidate this adapter when upgrading upstream.
const feedbackLinks = /,o\("div",\{className:"dssm-feedback-links"\}.*?e\("link.feedback"\)\)\)/;
assert(feedbackLinks.test(skills), 'Skills feedback links anchor changed');
skills = skills.replace(feedbackLinks, '');
const trashGuard = 'a.mutable&&n.linked!==!0&&s.push({value:"trash"';
assert(skills.includes(trashGuard), 'Skills delete action anchor changed');
skills = skills.replace(trashGuard, 'a.mutable&&n.linked!==!0&&n.sourceReadOnly!==!0&&s.push({value:"trash"');

function replaceOnce(anchor, replacement) {
  assert.equal(skills.split(anchor).length, 2, `Skills client anchor changed: ${anchor}`);
  skills = skills.replace(anchor, () => replacement);
}

// kr and rs are the upstream destination serializer and picker shared by
// single, bulk, catalog, upload and creation. Keep grouping at this boundary,
// not inside the unrelated source-list component.
const destinationPayload = 'function kr(r){return r.scope==="workspace"?{workspace:r.workspace}:{root:r.location==="agents"?"agents":"dsh"}}';
replaceOnce(destinationPayload, `function kr(r){
  if(r.scope==="workspace")return {workspace:r.workspace};
  if(r.location==="agents")return {root:"agents"};
  const batch=r.batch?.trim();
  return batch?{root:"dsh",batch}:{root:"dsh"};
}`);

// Preserve the chosen location between dialogs, but never the last group.
for (const open of ['Z({type:t,repo:s,skill:c,copy:i})', 'Z({type:"catalog-install",target:t})', 'Z({type:"bulk-review"})']) {
  replaceOnce(open, `dt(prev=>({...prev,batch:""})),${open}`);
}

const copyPayload = 'return t.installedRoot==="dsh"||t.installedRoot==="agents"?{root:t.installedRoot}:null';
replaceOnce(copyPayload, 'return t.installedRoot==="dsh"||t.installedRoot==="agents"?{root:t.installedRoot,...t.installedRoot==="dsh"?{batch:t.batch||""}:{}}:null');

// DSH can have several copies of the same skill under a single user root.
// Include the group in row/selection keys and distinguish it in the displayed path.
replaceOnce('+(c.installedWorkspace||"")}', '+(c.installedWorkspace||"")+"\\x01"+(c.batch||"")}');
replaceOnce('+(C.workspace||""),C)', '+(C.workspace||"")+"\\x01"+(C.batch||""),C)');
replaceOnce('de.root===i.root&&de.workspace===i.workspace', 'de.root===i.root&&de.workspace===i.workspace&&de.batch===i.batch');
replaceOnce('key:JSON.stringify([c.installedRoot,c.installedWorkspace||""])', 'key:d');
replaceOnce('path:y}}function rt(t)', 'path:t.batch?y+"/"+t.batch:y}}function rt(t)');
const uninstallTarget = '...C.copy?.installedWorkspace?{workspace:C.copy.installedWorkspace}:{}';
replaceOnce(uninstallTarget, `${uninstallTarget},...C.copy.installedRoot==="dsh"&&!C.copy.installedWorkspace?{batch:C.copy.batch||""}:{}`);

// The catalog's optimistic row must match the server row even if refresh fails:
// /delete uses the complete relative name rather than a separate batch field.
replaceOnce('key:JSON.stringify([c.id,c.installedRoot,c.installedWorkspace||""])', 'key:JSON.stringify([c.id,c.installedRoot,c.installedWorkspace||"",c.name])');
replaceOnce('let d=s.root||"dsh";Jt(A=>A.some(x=>x.id===i&&x.installedRoot===d&&x.installedWorkspace===s.workspace)?A:[...A,{id:i,name:c.name,installedRoot:d,',
  `let d=s.root||"dsh",batch=c.batch||null,name=batch?batch+"/"+c.name:c.name;
  Jt(A=>A.some(x=>x.id===i&&x.installedRoot===d&&x.installedWorkspace===s.workspace&&x.name===name)?A:[...A,{id:i,name,batch,installedRoot:d,`);
replaceOnce('i.id===t.id&&i.installedRoot===t.installedRoot&&i.installedWorkspace===t.installedWorkspace',
  'i.id===t.id&&i.installedRoot===t.installedRoot&&i.installedWorkspace===t.installedWorkspace&&i.name===t.name');

// All non-DSH changes clear the field before switching back to the user root.
const picker = 'function rs({react:r,SourceSelect:e,translateError:m}){';
replaceOnce(picker, `function rs(options){
  const h=options.react.createElement, Picker=basePicker(options);
  return function GroupDestination(props){
    const {value,disabled,onChange,t,groupRequired}=props;
    const zh=t("format.locale")==="zh-CN";
    const label=groupRequired?(zh?"技能组（必填）":"Skill group (required)"):(zh?"技能组（可选）":"Skill group (optional)");
    const hint=groupRequired?(zh?"所选文件没有共同目录，请指定技能组。":"These files have no common folder. Enter a skill group."):
      (zh?"留空时，技能集合自动分组，独立技能安装到根目录。":"Leave blank to group collections automatically and install standalone skills at the root.");
    function change(patch){
      if(disabled)return;
      const next={...value,...patch};
      if(next.scope!=="user"||next.location!=="dsh")next.batch="";
      onChange(next);
    }
    return h(options.react.Fragment,null,
      h(Picker,{...props,onChange:change}),
      value.scope==="user"&&value.location==="dsh"?h("label",{className:"dssm-field"},
        h("span",{className:"dssm-label"},label),
        h("input",{type:"text",disabled,required:groupRequired,value:value.batch||"",placeholder:groupRequired?"":zh?"留空自动选择":"Automatic if blank",
          onChange:event=>change({batch:event.target.value}),
          style:{width:"100%",padding:"8px 10px",borderRadius:"8px",border:"1px solid var(--dsw-alias-border-l2)",background:"var(--dsw-alias-bg-layer-1)",color:"inherit"}}),
        h("span",{className:"dssm-note"},hint)):null);
  }
}
${picker.replace('function rs(', 'function basePicker(')}`);

// Let the backend validate frontmatter and exclude ordinary Markdown docs.
// Keep the upstream file count, per-file size, total size and ZIP checks.
replaceOnce('var m=e.some(function(M){return Sr(M).includes("/")});if(m){', String.raw`var m=e.some(file=>Sr(file).includes("/"));
if(m||e.length>1&&e.every(file=>/\.md$/i.test(Sr(file))&&!/^skill\.md$/i.test(Sr(file)))){
  const first=Sr(e[0]).split("/")[0];
  const folder=e.every(file=>Sr(file).startsWith(first+"/"))?first:"";`);
replaceOnce('kind:"folder",name:Sr(e[0]).split("/")[0]', 'kind:"folder",name:folder');
replaceOnce(String.raw`/(^|\/)skill\.md$/i.test(Sr(M))`, String.raw`/\.md$/i.test(Sr(M))`);
replaceOnce('type:"file",accept:".zip,.md"', 'type:"file",multiple:true,accept:".zip,.md"');
replaceOnce('function $a(){!ke||!Wt(Je,ve,nt)||Es(ke)', `function needsUploadGroup(){
  return ke?.kind==="folder"&&!ke.name&&Je.scope==="user"&&Je.location==="dsh";
}
function uploadReady(){return ke&&Wt(Je,ve,nt)&&(!needsUploadGroup()||!!Je.batch?.trim())}
function $a(){!uploadReady()||Es(ke)`);
replaceOnce('k||!ke||!Wt(Je,ve,nt)', 'k||!uploadReady()');
replaceOnce('o(No,{t:e,value:Je,disabled:k', 'o(No,{t:e,value:Je,groupRequired:needsUploadGroup(),disabled:k');
replaceOnce('e("upload.drop.copy")', 'e("format.locale")==="zh-CN"?"支持 ZIP、技能文件夹、单个 SKILL.md 或多个 Markdown 技能":"Supports ZIP, skill folders, a single SKILL.md, or multiple Markdown skills"');
replaceOnce('e("upload.requirement.skill")', 'e("format.locale")==="zh-CN"?"请选择技能包或 Markdown 技能。独立 .md 文件的开头须含 name 和 description 元数据。":"Select skill folders or Markdown skills. Standalone .md files must start with name and description in frontmatter."');

const batchMenuAnchor = 'n.installSource&&n.linked!==!0&&s.push({value:"update",label:e("repo.manageUpdate")})';
assert(skills.includes(batchMenuAnchor), 'Skills batch move menu anchor changed');
skills = skills.replace(batchMenuAnchor, `a.key==="dsh"&&a.mutable&&n.sourceReadOnly!==!0&&Array.isArray(a.batches)&&(function(){
  var batchZh=e("format.locale")==="zh-CN";
  const current=a.batches.find(b=>b.name===n.batch);
  if(current){
    s.push({value:"install-here",label:batchZh?"安装到此目录":"Install into this batch"});
    if(a.enabled!==false&&current.available!==false)s.push({value:"toggle-batch",label:(current.enabled===false?(batchZh?"启用整个目录 ":"Enable batch "):(batchZh?"禁用整个目录 ":"Disable batch "))+current.name});
  }
  a.batches.forEach(function(b){if(b.name!==n.batch)s.push({value:"batch:"+b.name,label:(batchZh?"\\u79FB\\u52A8\\u5230\\u6279\\u6B21 ":"Move to batch ")+b.name})});
  if(n.batch)s.push({value:"batch:",label:batchZh?"\\u79FB\\u52A8\\u5230\\u6839\\u76EE\\u5F55":"Move to root"});
})(),
${batchMenuAnchor}`);

const batchMoveHandler = 'R==="update"&&(za.focusSource(n.installSource,n.name),B("repositories"))';
assert(skills.includes(batchMoveHandler), 'Skills batch move handler anchor changed');
skills = skills.replace(batchMoveHandler, `if(R.indexOf("batch:")===0){var batchTarget=R.slice(6);ae("/batch-move",N({root:a.key,name:n.name,batch:batchTarget}))}
if(R==="install-here")window.dispatchEvent(new CustomEvent("dsh-batch-install",{detail:{batch:n.batch}}));
if(R==="toggle-batch")ae(a.batches.find(b=>b.name===n.batch).enabled===false?"/batch-enable":"/batch-disable",N({root:a.key,batch:n.batch}));
${batchMoveHandler.replace('n.installSource,n.name', 'n.installSource,n.name.split("/").pop()')}`);
// Keep source management independent of the filtered list. Remove the upstream
// category, source and repository renderers, not the workspace loading/error states.
function replaceRange(first, after, replacement) {
  const start = skills.indexOf(first);
  const end = skills.indexOf(after, start + first.length);
  assert(start >= 0 && end > start && skills.lastIndexOf(first) === start, `Skills range changed: ${first}`);
  replaceOnce(skills.slice(start, end), replacement);
}
replaceRange('K.group!=="repo"&&w.push(Kt(e("category.create")', '!n&&a.mutable',
  `a.key==="dsh"&&w.push(Kt(e("format.locale")==="zh-CN"?"本地安装":"Install batch",it("M2 5.5h3l1.2 1.5H13v6H2zM7.5 8.5v3M6 10h3"),function(){window.dispatchEvent(new CustomEvent("dsh-batch-install"))},!1,k)),`);
replaceRange('function lr(){return o("svg",{viewBox:"0 0 1024 1024"', 'return a&&(Ve.error?', `function ur(){
  var a=D==="project",n=a?v:void 0;
  var f=o("div",null,
    ot.filter(root=>!X||root.key===X).map(root=>{
      const label=Ye(e,root);
      return o("div",{key:root.key,className:"dssm-source-head"},
        o("div",{className:"dssm-source-label"},ar(root.key),o("span",{className:"dssm-source-title"},label),
          o("span",{className:"dssm-source-path",title:root.path},root.path)),nr(root,n,label));
    }),
    La.length?o("div",{className:"dssm-skill-list"},La.map(row=>Na(row.root,row.skill,n))):
      o("div",{className:"dssm-empty"},ce||K.status?e("empty.search"):e("empty.source")));
  `);
replaceRange('Wr=[{type:"label",label:e("group.label")}', '{type:"label",label:e("filter.status")}', 'Wr=[');
replaceRange('Kr=K.group==="repo"', 'a.startsWith("status:")', 'Kr=mr;function qr(a){');
replaceOnce('values:["group:"+(K.group||""),"status:"', 'values:["status:"');
// Dragging between unrelated sources must not silently reassign categories.
replaceRange(',c=K.group==="repo"?[]:a.categories', 'a.key==="dsh"&&a.mutable&&n.sourceReadOnly', ';');
replaceRange('if(R==="detail"&&ft(a,n,f),R.indexOf("category:")', 'if(R.indexOf("batch:")', 'if(R==="detail")ft(a,n,f);');
replaceRange(',S=K.group!=="repo"', ',O=x?n.description', '');
replaceRange(',draggable:S,onDragStart:K.group', 'o("div",{className:"dssm-skill-copy"}', '},');
replaceOnce('o("div",{className:"dssm-name"},A,Mr(n))',
  'o("div",{className:"dssm-name"},A,o("span",{className:"dssm-prov-badge",title:n.name},Ye(e,a)),Mr(n))');

const skillsDescription = ',o("p",{className:"dssm-desc"},e("desc"))';
const mcpDescription = "        h('p', { className: 'mcpm-desc', key: 'desc' }, t('desc')),\n";
assert(skills.includes(skillsDescription) && mcp.includes(mcpDescription), 'Page description anchors changed');
skills = skills.replace(skillsDescription, '');
mcp = mcp.replace(mcpDescription, '');
const primaryButton = '.mcpm-btn.primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: #fff; }';
assert(mcp.includes(primaryButton), 'MCP primary button anchor changed');
mcp = mcp.replace(primaryButton, primaryButton.replaceAll('--dsw-alias-brand-primary', '--dsw-alias-button-primary-fill').replace('#fff', 'var(--dsw-alias-label-primary-foreground)'));
const start = skills.indexOf('function an(r){');
const initEnd = skills.indexOf('var e;', start);
const end = skills.indexOf('module.exports.formatTrashTime=', initEnd);
assert(start > 0 && initEnd > start && end > initEnd, 'Skills activation anchors changed');
skills = skills.slice(0, initEnd) + '}module.exports.Page=ro;' + skills.slice(end);
const mcpStart = mcp.lastIndexOf('    return {\n      inject:');
assert(mcpStart > 0, 'MCP activation anchor changed');
mcp = mcp.slice(0, mcpStart) + `    return { Page: McpManagerPage, apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, DICT));
    } };
  },
});
`;
const wrap = source => {
  assert.equal(source.split('window.__ModuleLoader__.load(').length, 2);
  return source.replace('window.__ModuleLoader__.load(', '((module) => modules.push(module.factory))(');
};
const output = `// Generated by build.js; upstream licenses are in vendor/.
window.__ModuleLoader__.load({
  id: 'dk-dsh-skills-mcp-manager',
  factory(require) {
    const modules = [];
    ${wrap(skills)}
    ${wrap(mcp)}
    const skills = modules[0](require);
    const mcp = modules[1](require);
    ${await read('./client-main.js')}
  }
});
`;
await writeFile(new URL('./client.js', import.meta.url), output);
