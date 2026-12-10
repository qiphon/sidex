import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const root = 'src/vs/editor/contrib/gotoSymbol/browser/';

test('SideX defaults definition mouse gestures to peek, without changing F12 or explicit side-by-side navigation', () => {
  const main = read('src/main.ts');
  assert.match(main, /'editor\.definitionLinkOpensInPeek': true/);
  const link = read(root + 'link/goToDefinitionAtPosition.ts');
  assert.match(link, /!openToSide && this\.editor\.getOption\(EditorOption\.definitionLinkOpensInPeek\) && !this\.isInPeekEditor\(accessor\)/);
  const commands = read(root + 'goToCommands.ts');
  assert.match(commands, /this\.configuration\.openInPeek \|\| \(gotoLocation === 'peek' && model\.references\.length > 1\)/);
  const direct = commands.slice(commands.indexOf('class GoToDefinitionAction'), commands.indexOf('class OpenDefinitionToSideAction'));
  assert.match(direct, /openInPeek: false/);
  assert.match(direct, /KeyCode\.F12/);
});

test('preview has a file title, relative path, read-only source editor, exact target and title navigation', () => {
  const widget = read(root + 'peek/referencesWidget.ts');
  assert.match(widget, /getUriLabel\(dirname\(reference\.uri\), \{ relative: true \}\)/);
  assert.match(widget, /readOnly: true/);
  assert.match(widget, /createModelReference\(reference\.uri\)/);
  assert.match(widget, /this\._preview\.setModel\(model\.textEditorModel\)/);
  assert.match(widget, /this\._preview\.revealRangeInCenter\(sel, scrollType\)/);
  assert.match(widget, /_onTitleClick[\s\S]*?kind: e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey \? 'side' : 'open'/);
  assert.match(widget, /_revealedReference !== reference/);
  assert.match(widget, /ref\.dispose\(\)/);
});

test('definition lookup, preview load and target opening have fixed persistent lifecycle events', () => {
  const rust = read('src-tauri/src/commands/logging.rs');
  for (const [file, event] of [['goToCommands.ts','definition-lookup'], ['link/goToDefinitionAtPosition.ts','definition-peek'], ['peek/referencesWidget.ts','definition-preview'], ['peek/referencesController.ts','definition-open-target']]) {
    assert.ok(read(root + file).includes(`startupSpan('${event}')`), event);
    assert.ok(rust.includes(`"${event}"`), event);
  }
});

test('desktop editor registers a concrete references controller so a successful result can open a peek', () => {
  const source = read(root + 'peek/referencesController.ts');
  assert.match(source, /class WorkbenchReferencesController extends ReferencesController/);
  assert.match(source, /registerEditorContribution\(ReferencesController\.ID, WorkbenchReferencesController,/);
  assert.match(read(root + 'goToCommands.ts'), /ReferencesController\.get\(editor\)/);
});

test('Cmd+Click cancels pending hover and dispatches the definition action on the clicked editor', async () => {
  const source = read(root + 'link/goToDefinitionAtPosition.ts');
  const method = source.slice(source.indexOf('private async gotoDefinition('), source.indexOf('private isInPeekEditor('));
  const code = ts.transpileModule(`class Gesture { ${method} }`, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const calls=[];
  class DefinitionAction {
    constructor(config) { this.config=config; }
    run() { calls.push('focused-editor'); }
    runEditorCommand(_accessor, editor) { calls.push(['clicked-editor',editor,this.config.openInPeek]); return Promise.resolve(); }
  }
  const Gesture=new Function('DefinitionAction','EditorOption','startupSpan',`${code}; return Gesture;`)(DefinitionAction,{definitionLinkOpensInPeek:1},()=>({ready(){},failed(){}}));
  const gesture=new Gesture();
  gesture.editor={setPosition(p){calls.push(['position',p]);},getOption(){return true;},invokeWithinContext(fn){return fn({});}};
  gesture.isInPeekEditor=()=>false;
  gesture.cancelPendingDefinition=()=>calls.push('cancel-hover');
  const position={lineNumber:65,column:15};
  await gesture.gotoDefinition(position,false);
  assert.deepEqual(calls,['cancel-hover',['position',position],['clicked-editor',gesture.editor,true]]);
  calls.length = 0;
  await gesture.gotoDefinition(position, false, true);
  assert.deepEqual(calls,['cancel-hover',['position',position],['clicked-editor',gesture.editor,false]]);
});

// Exercise the actual widget method in isolation with a delayed model resolver.
// The DOM/editor and native IPC are replaced by small recording stubs.
function previewHarness() {
  const text = read(root + 'peek/referencesWidget.ts');
  const method = text.slice(text.indexOf('private async _revealReference('), text.lastIndexOf('\n}'));
  const js = ts.transpileModule(`class Widget { ${method} }`, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const states = [];
  const Widget = new Function('startupSpan','dispose','Schemas','basenameOrAuthority','dirname','ScrollType','Range','nls', `${js}; return Widget;`)(
    service => { states.push([service,'starting']); return {ready:()=>states.push([service,'ready']),failed:()=>states.push([service,'failed'])}; },
    ref => ref?.dispose(), {inMemory:'inmemory'}, uri => uri.path.split('/').pop(), uri => uri.path.split('/').slice(0,-1).join('/'), {Immediate:0},
    {lift:r=>({collapseToStart:()=>r})}, {localize:(_k,v)=>v}
  );
  const widget = new Widget();
  const pending = new Map();
  Object.assign(widget, {
    _model:{}, _previewNotAvailableMessage:'unavailable',
    _preview:{setModel:model=>{widget.shown=model;},setSelection:range=>{widget.selection=range;},revealRangeInCenter:range=>{widget.revealed=range;}},
    _tree:{getInput:()=>null,reveal:()=>{},expand:async()=>{}},
    _uriLabel:{getUriLabel:uri=>uri}, setTitle:(title,path)=>{widget.title=title;widget.path=path;},
    _textModelResolverService:{createModelReference:uri=>new Promise((resolve,reject)=>pending.set(uri.path,{resolve,reject}))}
  });
  const reference = name=>({uri:{scheme:'file',path:`/project/${name}.ts`},parent:null,range:{startLineNumber:12,startColumn:3,endLineNumber:12,endColumn:9}});
  const model = value=>({object:{textEditorModel:value},disposed:false,dispose(){this.disposed=true;}});
  return {widget,pending,reference,model,states};
}

test('late definition response cannot replace a newer preview or misalign its title', async () => {
  const {widget,pending,reference,model}=previewHarness();
  const first=reference('first'), second=reference('second');
  const a=widget._revealReference(first,false);
  const b=widget._revealReference(second,false);
  const firstModel=model('old code'), secondModel=model('new code');
  pending.get(second.uri.path).resolve(secondModel);
  await b;
  pending.get(first.uri.path).resolve(firstModel);
  await a;
  assert.equal(widget.title,'second.ts');
  assert.equal(widget.shown,'new code');
  assert.deepEqual(widget.revealed,second.range);
  assert.equal(firstModel.disposed,true);
  assert.equal(secondModel.disposed,false);
});

test('unavailable target can be retried and closing during a read releases the model', async () => {
  const {widget,pending,reference,model,states}=previewHarness();
  const target=reference('target');
  const first=widget._revealReference(target,false);
  pending.get(target.uri.path).reject(new Error('unavailable'));
  await first;
  assert.equal(widget.shown,'unavailable');
  const retry=widget._revealReference(target,false);
  const ref=model('target code');
  widget._model=undefined;
  pending.get(target.uri.path).resolve(ref);
  await retry;
  assert.equal(ref.disposed,true);
  assert.equal(states.filter(([,state])=>state==='failed').length,2);
});
