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

// Batch groups are rendered inside the normal source list. The upstream
// category renderer is kept as Hr0; BatchSection and the new Hr wrapper sit
// between it and the source component.
const categoryAnchor = 'function Hr(a,n,f,N,w){var L=a.categories||[],H=function';
assert(skills.includes(categoryAnchor), 'Skills category group anchor changed');
skills = skills.replace(categoryAnchor, categoryAnchor.replace('function Hr(', 'function Hr0('));
const sourceAnchor = 'function Ke(a,n,f,N){var w=(f||$)';
assert(skills.includes(sourceAnchor), 'Skills source component anchor changed');
const batchRuntime = `function BatchSection(a,b,rows,scope,f,N){
  var key=JSON.stringify(["batch",N||"",a.key,b.name]);
  var open=U[key]===void 0?!!(ce||K.status):U[key];
  var all=scope||rows;
  var usable=rows.filter(function(d){return d.skill.loadable!==!1});
  var enabled=usable.filter(function(d){return Rr(d.skill)}).length;
  var allEnabled=usable.length>0&&enabled===usable.length;
  var toScope=function(d){return f?Object.assign({},d,{workspace:f}):d};
  var cats=(a.categories||[]).filter(function(cat){return rows.some(function(d){return d.skill.categoryId===cat.id})});
  var batchRoot=Object.assign({},a,{categories:cats});
  var zh=e("format.locale")==="zh-CN";
  return o("section",{key:a.key+":batch:"+b.name,className:"dssm-cat dssm-batch","aria-label":b.name,title:b.path},
    o("div",{className:"dssm-cat-head"},
      o("button",{type:"button",className:"dssm-cat-main","aria-expanded":open,onClick:function(){z(function(d){var y={};y[key]=!open;return Object.assign({},d,y)})}},
        Ha(o,open),
        o("span",{className:"dssm-cat-title"},o(open?jr:lr),b.name),
        o("span",{className:"dssm-prov-badge"},zh?"\\u6279\\u6B21":"Batch"),
        o("span",{className:"dssm-count"},e("category.progress",{count:rows.length,enabled:enabled,usable:usable.length}))),
      o("span",{className:"dssm-source-actions",onClick:function(d){d.stopPropagation()}},
        Kt(e("format.locale")==="zh-CN"?"\\u5B89\\u88C5\\u5230\\u6B64\\u6279\\u6B21":"Install into this batch",it("M8 2.5v11M2.5 8h11"),function(){window.dispatchEvent(new CustomEvent("dsh-batch-install",{detail:{batch:b.name}}))},!1,k),
        oo(b.enabled!==!1,e("category.toggle")+" "+b.name,k||a.enabled===!1||b.available===!1,function(){
          ae(b.enabled!==!1?"/batch-disable":"/batch-enable",toScope({root:a.key,batch:b.name}))
        }))),
    open?(rows.length?Hr0(batchRoot,rows,f,N,all):o("div",{className:"dssm-empty"},e("category.empty"))):null
  )
}
function Hr(a,n,f,N,w){
  var B=Array.isArray(a.batches)?a.batches:[],M=Object.create(null),rows=n||[],scope=w||rows,rest=[],out=[];
  if(a.key!=="dsh"||!B.length)return Hr0(a,n,f,N,w);
  B.forEach(function(b){M[b.name]=b});
  rows.forEach(function(d){if(!(d.skill&&M[d.skill.batch]))rest.push(d)});
  if(rest.length)scope=scope.filter(function(d){return !(d.skill&&M[d.skill.batch])});
  B.forEach(function(b){
    var own=rows.filter(function(d){return d.skill&&d.skill.batch===b.name});
    var ownScope=(w||rows).filter(function(d){return d.skill&&d.skill.batch===b.name});
    if(own.length||!(ce||K.status))out.push(BatchSection(a,b,own,ownScope,f,N));
  });
  var restCats=(a.categories||[]).filter(function(cat){return rest.some(function(d){return d.skill.categoryId===cat.id})});
  if(rest.length)out.push(Hr0(Object.assign({},a,{categories:restCats}),rest,f,N,scope));
  return o("div",null,out);
}
`;
skills = skills.replace(sourceAnchor, batchRuntime + sourceAnchor);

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
  a.batches.forEach(function(b){if(b.name!==n.batch)s.push({value:"batch:"+b.name,label:(batchZh?"\\u79FB\\u52A8\\u5230\\u6279\\u6B21 ":"Move to batch ")+b.name})});
  if(n.batch)s.push({value:"batch:",label:batchZh?"\\u79FB\\u52A8\\u5230\\u6839\\u76EE\\u5F55":"Move to root"});
})(),
${batchMenuAnchor}`);

const batchMoveHandler = 'R==="update"&&(za.focusSource(n.installSource,n.name),B("repositories"))';
assert(skills.includes(batchMoveHandler), 'Skills batch move handler anchor changed');
skills = skills.replace(batchMoveHandler, `if(R.indexOf("batch:")===0){var batchTarget=R.slice(6);ae("/batch-move",N({root:a.key,name:n.name,batch:batchTarget}))}
${batchMoveHandler.replace('n.installSource,n.name', 'n.installSource,n.name.split("/").pop()')}`);
const categoryCreateAnchor = 'K.group!=="repo"&&w.push(Kt(e("category.create"),it("M8 2.5v11M2.5 8h11"),function(){me(""),I({type:"category-create",root:a.key,workspace:n})},!1,k))';
assert(skills.includes(categoryCreateAnchor), 'Skills source action anchor changed');
skills = skills.replace(categoryCreateAnchor, `${categoryCreateAnchor},a.key==="dsh"&&w.push(Kt(e("format.locale")==="zh-CN"?"\\u5B89\\u88C5\\u6279\\u6B21":"Install batch",it("M2 5.5h3l1.2 1.5H13v6H2zM7.5 8.5v3M6 10h3"),function(){window.dispatchEvent(new CustomEvent("dsh-batch-install"))},!1,k))`);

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
