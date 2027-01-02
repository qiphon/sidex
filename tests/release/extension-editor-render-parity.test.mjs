import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// A real worker, JSON boundary, workbench dispatchers and Monaco registries.
// Keep isolated browser globals and the extension import shim out of other tests.
function exercise(run) {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath,'-e',`
      import assert from 'node:assert/strict';
      globalThis.window = { location:{href:'https://localhost/'} };
      globalThis.CSS = { escape:value=>value.replace(/[^a-zA-Z0-9_-]/g, char=>String.fromCharCode(92)+char) };
      const {LanguageConfigurationRegistry} = await import('./src/vs/editor/common/languages/languageConfigurationRegistry.ts');
      const {AbstractCodeEditorService} = await import('./src/vs/editor/browser/services/abstractCodeEditorService.ts');
      const {Range} = await import('./src/vs/editor/common/core/range.ts');
      const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
      const methods = ['_onLanguageConfigurationChanged','_onTrySetDecorations','_onRegisterDecorationType','_onRemoveDecorationType'].map(name=>{
        const start = source.indexOf('private '+name+'(');
        return source.slice(start,source.indexOf('\\n\\t}',start)+3);
      });
      const script = new Bun.Transpiler({loader:'ts'}).transformSync('class Desktop { '+methods.join('\\n')+' }');
      const Desktop = new Function('Range',script+'return Desktop;')(Range);
      const registry = new LanguageConfigurationRegistry();
      const css = [];
      const service = new AbstractCodeEditorService({getColorTheme:()=>({})});
      service._getOrCreateStyleSheet = () => ({
        ref(){},unref(){},insertRule(selector,rule){ css.push({selector,rule}); },removeRulesContainingSelector(){}
      });
      const updates = [];
      const editor = { setDecorationsByType(owner,key,items){updates.push({owner,key,items});} };
      const desktop = Object.assign(new Desktop(),{
        _decorationTypes:new Map(), _langConfigDisposables:new Map(), _findTrackedEditor:id=>id==='e'?editor:undefined,
        codeEditorService:service, langConfigService:registry, logService:{warn(...args){throw Error(String(args))}}
      });
      const host=require('./src-tauri/extension-host/host.cjs');
      const v=require('vscode');
      const messages=[];
      host.on('event',event=>{
        const msg = JSON.parse(JSON.stringify(event));
        messages.push(msg);
        if (msg.type==='languageConfigurationChanged') desktop._onLanguageConfigurationChanged(msg.language,msg.configuration);
        if (msg.type==='registerDecorationType') desktop._onRegisterDecorationType(msg.key,msg.options);
        if (msg.type==='removeDecorationType') desktop._onRemoveDecorationType(msg.key);
        if (msg.type==='trySetDecorations') desktop._onTrySetDecorations(msg.editorId,msg.key,msg.ranges);
      });
      try { await (${run})(); } catch (e) { console.error(e.stack); process.exit(1); }
      process.exit(0);
    `], {env:{...process.env,SIDEX_BUN_SHIM_DIR:shim.root,NODE_PATH:shim.modules},timeout:7000});
    assert.equal(result.exitCode,0,result.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase(['LineCommentRule.comment','LineCommentRule.noIndent','CommentRule.lineComment','CommentRule.blockComment',
  'IndentationRule.decreaseIndentPattern','IndentationRule.increaseIndentPattern','IndentationRule.indentNextLinePattern',
  'IndentationRule.unIndentedLinePattern','EnterAction.indentAction','EnterAction.appendText','EnterAction.removeText',
  'OnEnterRule.beforeText','OnEnterRule.afterText','OnEnterRule.previousLineText','OnEnterRule.action',
  'AutoClosingPair.open','AutoClosingPair.close','AutoClosingPair.notIn','LanguageConfiguration.comments',
  'LanguageConfiguration.brackets','LanguageConfiguration.wordPattern','LanguageConfiguration.indentationRules',
  'LanguageConfiguration.onEnterRules','LanguageConfiguration.autoClosingPairs','LanguageConfiguration.__electricCharacterSupport',
  'LanguageConfiguration.__characterPairSupport','languages.setLanguageConfiguration'],
'Language rules survive IPC with regular expression flags and drive Monaco comment, indentation, Enter and pair support',()=>exercise(()=>{
  const options={
    comments:{lineComment:{comment:'#',noIndent:true},blockComment:['/*','*/']},
    brackets:[['[',']']], wordPattern:/[\p{L}-]+/u,
    indentationRules:{increaseIndentPattern:/^begin$/i,decreaseIndentPattern:/^end$/i,indentNextLinePattern:/^then$/i,unIndentedLinePattern:/^skip$/i},
    onEnterRules:[{beforeText:/^open$/i,afterText:/^close$/i,previousLineText:/^parent$/i,
      action:{indentAction:v.IndentAction.IndentOutdent,appendText:'* ',removeText:1}}],
    autoClosingPairs:[{open:'[',close:']',notIn:[v.SyntaxTokenType.String,v.SyntaxTokenType.Comment]}],
    __electricCharacterSupport:{docComment:{open:'/**',close:' */',scope:'old',lineStart:' * '}},
    __characterPairSupport:{autoClosingPairs:[{open:'a',close:'b'}]}
  };
  const reg=v.languages.setLanguageConfiguration('demo',options);
  const language=registry.getLanguageConfiguration('demo');
  const config=language.underlyingConfig;
  assert.deepEqual(config.comments,options.comments);
  assert.equal(language.comments.lineCommentNoIndent,true);
  assert.equal(language.comments.lineCommentToken,'#');
  assert.equal(language.comments.blockCommentStartToken,'/*');
  assert.equal(language.comments.blockCommentEndToken,'*/');
  assert.deepEqual(config.brackets,options.brackets);
  assert.equal(config.wordPattern.exec('1一-two')[0],'一-two');
  assert.deepEqual(config.autoClosingPairs,[{open:'[',close:']',notIn:['string','comment']}]);
  assert(language.indentRulesSupport.shouldIncrease('BEGIN'));
  assert(language.indentRulesSupport.shouldDecrease('END'));
  assert(language.indentRulesSupport.shouldIndentNextLine('THEN'));
  assert(language.indentRulesSupport.shouldIgnore('SKIP'));
  assert(!language.indentRulesSupport.shouldIncrease('prefix begin'));
  assert.deepEqual(language.onEnter(4,'PARENT','OPEN','CLOSE'),options.onEnterRules[0].action);
  assert.equal(language.onEnter(4,'other','OPEN','CLOSE'),null);
  assert.equal(language.onEnter(4,'PARENT','OPEN','other'),null);
  assert.equal(language.onEnter(4,'PARENT','other','CLOSE'),null);
  assert.deepEqual(config.__electricCharacterSupport.docComment,{open:'/**',close:' */'});
  const old=v.languages.setLanguageConfiguration('demo',{__characterPairSupport:options.__characterPairSupport});
  assert.deepEqual(registry.getLanguageConfiguration('demo').underlyingConfig.autoClosingPairs,[{open:'a',close:'b'}]);
  old.dispose();
  assert.equal(registry.getLanguageConfiguration('demo').onEnter(4,'PARENT','OPEN','CLOSE').appendText,'* ');
  reg.dispose();
  assert.equal(registry.getLanguageConfiguration('demo'),null);
}));

apiCase(['ThemableDecorationRenderOptions.outline','ThemableDecorationRenderOptions.outlineColor',
  'ThemableDecorationRenderOptions.outlineStyle','ThemableDecorationRenderOptions.outlineWidth','ThemableDecorationRenderOptions.border',
  'ThemableDecorationRenderOptions.borderColor','ThemableDecorationRenderOptions.borderRadius','ThemableDecorationRenderOptions.borderSpacing',
  'ThemableDecorationRenderOptions.borderStyle','ThemableDecorationRenderOptions.borderWidth','ThemableDecorationRenderOptions.fontStyle',
  'ThemableDecorationRenderOptions.fontWeight','ThemableDecorationRenderOptions.textDecoration','ThemableDecorationRenderOptions.cursor',
  'ThemableDecorationRenderOptions.color','ThemableDecorationRenderOptions.opacity','ThemableDecorationRenderOptions.letterSpacing',
  'ThemableDecorationRenderOptions.gutterIconPath','ThemableDecorationRenderOptions.gutterIconSize','ThemableDecorationRenderOptions.overviewRulerColor',
  'ThemableDecorationRenderOptions.before','ThemableDecorationRenderOptions.after','ThemableDecorationAttachmentRenderOptions.contentText',
  'ThemableDecorationAttachmentRenderOptions.contentIconPath','ThemableDecorationAttachmentRenderOptions.border',
  'ThemableDecorationAttachmentRenderOptions.borderColor','ThemableDecorationAttachmentRenderOptions.fontStyle',
  'ThemableDecorationAttachmentRenderOptions.fontWeight','ThemableDecorationAttachmentRenderOptions.textDecoration',
  'ThemableDecorationAttachmentRenderOptions.color','ThemableDecorationAttachmentRenderOptions.backgroundColor',
  'ThemableDecorationAttachmentRenderOptions.margin','ThemableDecorationAttachmentRenderOptions.width','ThemableDecorationAttachmentRenderOptions.height',
  'DecorationRenderOptions.isWholeLine','DecorationRenderOptions.rangeBehavior','DecorationRenderOptions.overviewRulerLane',
  'DecorationRenderOptions.light','DecorationRenderOptions.dark','DecorationOptions.renderOptions',
  'ThemableDecorationInstanceRenderOptions.before','ThemableDecorationInstanceRenderOptions.after',
  'DecorationInstanceRenderOptions.light','DecorationInstanceRenderOptions.dark'],
'Decoration theme and attachment properties produce valid Monaco rules, icon URIs and range-specific overrides',()=>exercise(()=>{
  const before={contentText:'prefix',border:'1px solid',borderColor:'purple',fontStyle:'italic',fontWeight:'700',textDecoration:'underline',
    color:'#abc',backgroundColor:'#def',margin:'3px',width:'20px',height:'10px'};
  const options={outline:'2px solid',outlineColor:'red',outlineStyle:'dotted',outlineWidth:'4px',
    border:'3px solid',borderColor:'blue',borderRadius:'6px',borderSpacing:'5px',borderStyle:'dashed',borderWidth:'8px',
    fontStyle:'oblique',fontWeight:'600',textDecoration:'overline',cursor:'pointer',color:'black',opacity:'0.5',letterSpacing:'2px',
    gutterIconPath:'/tmp/gutter.png',gutterIconSize:'contain',overviewRulerColor:'green',before,after:{contentIconPath:v.Uri.file('/tmp/post.svg')},
    light:{color:'#111'},dark:{color:'#222',overviewRulerColor:'lime',before:{contentIconPath:'/tmp/dark.svg'}},
    isWholeLine:true,rangeBehavior:v.DecorationRangeBehavior.ClosedClosed,overviewRulerLane:v.OverviewRulerLane.Left};
  const reg=v.window.createTextEditorDecorationType(options);
  const wire=messages.find(m=>m.type==='registerDecorationType').options;
  assert.equal(wire.gutterIconPath.scheme,'file');
  assert.equal(wire.dark.before.contentIconPath.scheme,'file');
  const dec=service.resolveDecorationOptions(reg.key,false);
  assert.equal(dec.isWholeLine,true);
  assert.equal(dec.stickiness,1);
  assert.deepEqual(dec.overviewRuler,{color:'green',darkColor:'lime',position:1});
  const rules=css.map(c=>c.rule).join('\n').replaceAll(String.fromCharCode(92),'');
  for(const rule of ['outline:2px solid','outline-color:red','outline-style:dotted','outline-width:4px','border:3px solid',
    'border-color:blue','border-radius:6px','border-spacing:5px','border-style:dashed','border-width:8px','font-style:oblique',
    'font-weight:600','text-decoration:overline','cursor:pointer','color:black','opacity:0.5','letter-spacing:2px',
    'gutter.png','background-size:contain',"content:'prefix'",'post.svg','dark.svg','border:1px solid','border-color:purple',
    'font-style:italic','font-weight:700','text-decoration:underline','color:#abc','background-color:#def','margin:3px','width:20px','height:10px']) {
    assert(rules.includes(rule),rule+' missing from '+rules);
  }
  assert(css.some(c=>c.selector.includes('.vs-dark') && c.rule.includes('#222')));
  assert(css.some(c=>c.selector.startsWith('.vs.') && c.rule.includes('#111')));
  const instance={before:{contentText:'left'},after:{contentText:'right'},light:{before:{contentText:'light'}},dark:{after:{contentIconPath:'/tmp/instance.svg'}}};
  host._editors.set('e',{options:{},uri:'file:///example.ts'});
  host._createEditorValue('e').setDecorations(reg,[{range:new v.Range(0,0,0,4),renderOptions:instance}]);
  const attached=updates[0].items[0].renderOptions;
  assert.equal(attached.dark.after.contentIconPath.scheme,'file');
  service.registerDecorationType('fixture','sub',attached,reg.key);
  const sub=css.map(c=>c.rule).join('\n').replaceAll(String.fromCharCode(92),'');
  for (const content of ["content:'left'","content:'right'","content:'light'",'instance.svg']) assert(sub.includes(content),content);
  assert.equal(instance.dark.after.contentIconPath,'/tmp/instance.svg');
  service.removeDecorationType('sub');
  reg.dispose();
  assert.deepEqual(service.listDecorationTypes(),[]);
}));
