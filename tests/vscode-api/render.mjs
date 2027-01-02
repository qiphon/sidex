// No remote assets. Insert all declaration and test data as text.
export function render(data) {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SideX · VS Code 扩展 API 对照</title>
<style>
*{box-sizing:border-box}body{margin:auto;max-width:1120px;padding:32px 22px 80px;font:15px/1.6 system-ui,sans-serif;color:#172733;background:#f5f7fa}
h1{font-size:26px;line-height:1.35;margin:8px 0}h3{font-size:15px}p{margin:8px 0;color:#425469}
a{color:#125994}nav,summary,.metrics{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.metrics{margin:22px 0}.metrics div{background:white;border:1px solid #dce3ec;border-radius:8px;padding:12px 18px;flex:1;min-width:128px}
b{display:block;font:600 24px ui-monospace,monospace;color:#135765}
footer{margin-top:24px}nav{position:sticky;top:0;background:#f5f7fa;padding:12px 0;z-index:1}
input,select{border-radius:6px;font:inherit;padding:8px 10px;background:white;color:inherit;border:1px solid #a2adba;max-width:100%}
input{flex:1;min-width:190px}details{background:white;border:1px solid #dce3ec;border-radius:7px;margin:7px 0;overflow-wrap:anywhere}
summary{cursor:pointer;padding:12px 14px}summary:before{content:'›';color:#63778d}details[open] summary:before{transform:rotate(90deg)}
code,pre{font:14px/1.55 ui-monospace,monospace;white-space:pre-wrap}code{margin-right:auto;font-weight:600}pre{background:#f3f6f9;padding:14px}
section{padding:0 20px 16px}small{font-size:13px;color:#445a70}span{padding:3px 8px;border-radius:4px;background:#eef2f7;color:#445a70;font-size:13px}
.warn{background:#ffe9d4;color:#843b0b}.ok{background:#d9f3ec;color:#085649}button{padding:9px 18px;font:inherit;border:1px solid #9dabb9;border-radius:5px;background:white;cursor:pointer}
</style>
<h1>SideX · VS Code 扩展 API 对照</h1>
<p>参考 VS Code 稳定声明 <a href="https://github.com/microsoft/vscode/blob/${data.upstream}/src/vscode-dts/vscode.d.ts">${data.upstream.slice(0,8)}</a>。每个重载独立编号。仅核对结构或声明的项目仍需验证实际调用。</p>
<div class="metrics"></div>
<p id="scope"></p>
<p>行为断言来自独立宿主或模拟工作台的专项测试。可单独筛选原有 22 项限制对应的回归场景。独立断言覆盖具体成员，接口、类和命名空间等声明按结构另行核对。报告不包含提案 API 和所有平台的桌面实测。</p>
<nav><input type="search" placeholder="搜索 API、参数、测试或文档" aria-label="搜索"><select aria-label="运行时检查" id="runtime"></select><select id="sdk" aria-label="声明差异"></select><select id="evidence" aria-label="行为测试"></select><select id="finding" aria-label="已知差距"></select></nav>
<small id="count" aria-live="polite"></small><main></main><button type="button">加载更多</button>
<footer><small>VS Code API declarations © Microsoft Corporation · MIT License</small></footer>
<script type="application/json" id="data">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>
<script>
const $=q=>document.querySelector(q);
const {summary:s,cases:rows}=JSON.parse($('#data').textContent);
const kinds={missing:'未找到',error:'结果不符',review:'需复核',type:'声明检查',optional:'可选成员',unobserved:'未取得实例',shape:'结构检查',value:'枚举值',constructed:'实例验证',event:'事件订阅',registration:'注册与释放'};
const sdk={match:'声明一致',signature:'签名有差异',absent:'本地缺少声明'};
function add(root,tag,text,style=''){const el=document.createElement(tag);el.textContent=text;el.className=style;root.append(el);return el}
for(const [n,label] of [[s.total,'独立用例'],[s.unique,'不同 API 名'],[s.behavior,'有行为断言'],[s.total-s.sdk.match,'声明差异']]){
  const el=add($('.metrics'),'div','');add(el,'b',n);add(el,'small',label);
}
if(s.functions)$('#scope').textContent='命名空间函数 '+s.functions.tested+' / '+s.functions.total+'　公开类方法 '+s.classMethods.tested+' / '+s.classMethods.total+'　接口方法 '+s.interfaceMethods.tested+' / '+s.interfaceMethods.total+'　事件 '+s.events.tested+' / '+s.events.total+'　属性 '+s.properties.tested+' / '+s.properties.total+'　已通过回归 '+s.resolved+' 项　已知限制涉及 '+s.partial+' 项　隐私策略涉及 '+s.policy+' 项';
function options(selector,map,all){$(selector).add(new Option(all,''));for(const [k,v] of Object.entries(map))$(selector).add(new Option(v,k))}
options('#finding',{resolved:'已通过回归',partial:'已知限制',policy:'隐私策略'},'全部结果');
options('#runtime',kinds,'全部运行时检查');options('#sdk',sdk,'全部声明');options('#evidence',{yes:'有断言记录',no:'待补行为断言'},'全部行为测试');
let results=[],shown=0;
function more(){
  const main=$('main');
  for(const c of results.slice(shown,shown+80)){
    const d=add(main,'details',''),h=add(d,'summary',''); add(h,'code',c.id);
    add(h,'span',sdk[c.sdk],c.sdk==='match'?'':'warn');add(h,'span',kinds[c.check.status],['error','review','missing'].includes(c.check.status)?'warn':'');
    if(c.limitation?.kind==='resolved')add(h,'span','已通过回归','ok');
    else if(c.limitation)add(h,'span',c.limitation.kind==='policy'?'隐私策略':'已知限制','warn');
    if(c.evidence.length)add(h,'span','行为断言 '+c.evidence.length,'ok');
    const body=add(d,'section','');add(body,'pre',c.signature);
    if(c.limitation)add(body,'p',c.limitation.detail,c.limitation.kind==='resolved'?'ok':'warn');
    if(c.documentation)add(body,'p',c.documentation);
    add(body,'h3','建议验证步骤');
    const steps=add(body,'ol','');for(const step of c.steps)add(steps,'li',step);
    if(c.check.detail&&!c.limitation)add(body,'p',c.check.detail);
    add(body,'h3',c.evidence.length?'已通过的行为断言':'尚无单独登记的行为断言');
    for(const name of c.evidence)add(body,'p',name);
    add(body,'a','查看声明第 '+c.line+' 行').href='https://github.com/microsoft/vscode/blob/${data.upstream}/src/vscode-dts/vscode.d.ts#L'+c.line;
  }
  shown=main.childElementCount;$('button').hidden=shown>=results.length;$('#count').textContent='共 '+results.length+' 项，已显示 '+shown+' 项';
}
function search(){
  const q=$('input').value.trim().toLowerCase(),r=$('#runtime').value,t=$('#sdk').value,e=$('#evidence').value,f=$('#finding').value;
  results=rows.filter(c=>(!f||c.limitation?.kind===f)&&(!r||c.check.status===r)&&(!t||c.sdk===t)&&(!e||!!c.evidence.length===(e==='yes'))&&(!q||[c.id,c.signature,c.documentation,c.limitation?.detail,...c.evidence].join(' ').toLowerCase().includes(q)));
  $('main').replaceChildren();shown=0;more();
}
$('nav').addEventListener('input',search);$('button').onclick=more;search();
</script></html>`;
}
