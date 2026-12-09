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
const batchRuntime = `function BatchPayload(p,d){
  var b=d&&typeof d.batch==="string"?d.batch.trim():"";
  return b?Object.assign({},p,{batch:b}):p;
}
function BatchSection(a,b,rows,scope,f,N){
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

// Repository and catalog installs carry the destination's batch into the
// existing install endpoints. Uploaded/local imports keep their own modal.
const repoInstallPayload = 'let i=s==="install"?Ce(c):t.copy&&ne(t.copy)';
assert(skills.includes(repoInstallPayload), 'Skills repository install payload anchor changed');
skills = skills.replace(repoInstallPayload, 'let i=s==="install"?BatchPayload(Ce(c),c):t.copy&&ne(t.copy)');
const bulkInstallPayload = 'let y=t.op==="install"?Ce(te):null;';
assert(skills.includes(bulkInstallPayload), 'Skills bulk install payload anchor changed');
skills = skills.replace(bulkInstallPayload, 'let y=t.op==="install"?BatchPayload(Ce(te),te):null;');
const catalogInstallPayload = 's=Ce(te);return X(async()=>{let c=await k("/catalog/install"';
assert(skills.includes(catalogInstallPayload), 'Skills catalog install payload anchor changed');
skills = skills.replace(catalogInstallPayload, 's=BatchPayload(Ce(te),te);return X(async()=>{let c=await k("/catalog/install"');

// Default the batch field to the repository owner when an install dialog
// opens, so repository skills land under their source by default.
const installDialog = 'function Ea(t,s,c,i){xe.current||t==="uninstall"&&(!i||!i.canUninstall||!ne(i))||(J(null),Z({type:t,repo:s,skill:c,copy:i}))}';
assert(skills.includes(installDialog), 'Skills install dialog anchor changed');
skills = skills.replace(installDialog, 'function Ea(t,s,c,i){xe.current||t==="uninstall"&&(!i||!i.canUninstall||!ne(i))||(J(null),t==="install"&&s&&s.owner&&dt(function(x){return Object.assign({},x,{batch:String(s.owner).toLowerCase().replace(/[^a-z0-9._-]+/g,"-")})}),Z({type:t,repo:s,skill:c,copy:i}))}');

const copyPayload = 'return t.installedRoot==="dsh"||t.installedRoot==="agents"?{root:t.installedRoot}:null';
assert(skills.includes(copyPayload), 'Skills copy payload anchor changed');
skills = skills.replace(copyPayload, 'return t.installedRoot==="dsh"||t.installedRoot==="agents"?{root:t.installedRoot,...t.installedRoot==="dsh"?{batch:t.batch||""}:{}}:null');

const destinationPicker = 'l(be,{t:u,value:te,disabled:W,allowAgents:!0,workspaces:Re,userDestinations:ie,onChange:i=>{xe.current||dt({...te,...i})}})';
assert.equal(skills.split(destinationPicker).length - 1, 2, 'Skills destination picker anchor changed');
const destinationPickerWithReset = destinationPicker.replace('dt({...te,...i})', 'dt({...te,...i,...((i.scope&&i.scope!=="user")||(i.location&&i.location!=="dsh"))?{batch:""}:{}})');
const batchField = `,te.scope==="user"&&te.location==="dsh"?l("label",{className:"dssm-field"},l("span",{className:"dssm-label"},u("format.locale")==="zh-CN"?"\\u6279\\u6B21":"Batch"),l("input",{type:"text",value:te.batch||"",placeholder:u("format.locale")==="zh-CN"?"\\u6765\\u6E90\\u540D\\uFF0C\\u5982 gungnir\\uFF1B\\u7559\\u7A7A\\u5B89\\u88C5\\u5230\\u6839\\u76EE\\u5F55":"Source name, e.g. gungnir; empty for root",onChange:i=>{xe.current||dt({...te,batch:i.target.value})},style:{width:"100%",padding:"8px 10px",borderRadius:"8px",border:"1px solid var(--dsw-alias-border-secondary, #d0d0d0)",background:"var(--dsw-alias-bg-primary, #fff)",color:"inherit"}}),l("p",{className:"dssm-note"},u("format.locale")==="zh-CN"?"\\u6279\\u6B21\\u53EA\\u80FD\\u7528\\u4E8E DSH \\u7528\\u6237\\u6280\\u80FD\\u76EE\\u5F55\\uFF0C\\u4E14\\u540C\\u4E00\\u6279\\u6B21\\u53EA\\u80FD\\u653E\\u540C\\u4E00\\u6765\\u6E90\\u3002":"Batches are DSH user skills only; one batch holds one source.")):null`;
skills = skills.replaceAll(destinationPicker, destinationPickerWithReset + batchField);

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
${batchMoveHandler}`);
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
