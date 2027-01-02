import { test, expect } from 'bun:test';
import { chromium } from 'playwright';

test('Notebook output ESM runs inside opaque frame, can exchange messages, and leaves fallback output on failure', async () => {
  const build = await Bun.build({ entrypoints: ['src/vs/workbench/contrib/notebook/browser/notebookRenderers.ts'], target: 'browser', format:'esm' });
  expect(build.success).toBe(true);
  const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="out">fallback</div>');
    const built = await build.outputs[0].text();
    await page.evaluate(async source => {
      const mod = await import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})));
      window.renderer = mod.notebookRenderers;
      window.calls = [];
      window.renderer.connect(async params => {
        window.calls.push(params);
        if (params.op==='renderers') return [{owner:'fixture.a',id:'renderer',mimes:['application/demo'],messaging:true,
          source:`export function activate(context) {
            return { async renderOutputItem(data,element) {
              try { window.parent.document.body.remove(); } catch (err) { context.postMessage(err.name); }
              const {value} = data.json();
              element.textContent = data.mime + ':' + value + ':' + data.metadata.label;
              context.onDidReceiveMessage(message=>{ element.textContent = message; });
            } };
          }`}];
        return true;
      });
      window.mount=()=>window.renderer.render({uri:'file:///demo.ipynb',cells:[]},[
        {element:document.getElementById('out'),data:{'application/demo':'{"value":"<script>"}'},metadata:{label:'ok'}}
      ]);
      window.clean = window.mount();
    },built);
    const output = page.frameLocator('iframe').locator('#output');
    await output.waitFor({timeout:4000});
    expect(await output.textContent()).toBe('application/demo:<script>:ok');
    expect(await page.locator('iframe').getAttribute('sandbox')).toBe('allow-scripts');
    await page.waitForFunction(()=>window.calls.some(c=>c.op==='rendererMessage'));
    expect(await page.evaluate(()=>window.calls.find(c=>c.op==='rendererMessage').message)).toBe('SecurityError');
    const frame = await page.evaluate(()=>window.calls.find(c=>c.op==='rendererAttach').frame);
    expect(await page.evaluate(id=>window.renderer.deliver(id,'pong'),frame)).toBe(true);
    await page.frameLocator('iframe').getByText('pong').waitFor({timeout:3000});
    await page.evaluate(()=>window.clean.dispose());
    expect(await page.evaluate(id=>window.renderer.deliver(id,'stale'),frame)).toBe(false);
    expect(await page.evaluate(()=>window.calls.at(-1).op)).toBe('rendererDetach');
    await page.evaluate(()=>{
      window.renderer.connect(async p => {
        if (p.op==='renderers') return [{id:'delay',owner:'fixture',mimes:['application/demo'],messaging:true,source:`
          export async function activate(context) {
            context.postMessage("activating");
            await new Promise(resolve=>setTimeout(resolve,150));
            return { renderOutputItem(item,element) {
              context.onDidReceiveMessage(message=>{ element.textContent=message; });
            } };
          }`}];
        if (p.op==='rendererMessage') window.renderer.deliver(p.frame,'during start');
        return true;
      });
      window.clean=window.mount();
    });
    await page.frameLocator('iframe').getByText('during start').waitFor({timeout:2000});
    await page.evaluate(()=>window.clean.dispose());
    await page.evaluate(()=>{
      window.renderer.connect(async p => p.op==='renderers'?[{id:'bad',owner:'fixture',mimes:['application/demo'],source:'throw Error()'}]:true);
      window.clean=window.mount();
    });
    await page.waitForFunction(()=>document.getElementById('out').textContent==='fallback' && !document.querySelector('iframe'));
    await page.evaluate(()=>window.clean.dispose());
  } finally { await browser.close(); }
},15000);

test('Notebook frame evaluates local module graph including lazy imports while remote dynamic imports stay blocked', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { prepareBunVscodeShim, cleanupBunVscodeShim } = await import('../../src-tauri/extension-host/bun-vscode-shim.cjs');
  const dir = mkdtempSync(join(tmpdir(),'sidex-renderer-modules-'));
  const shim = prepareBunVscodeShim();
  let browser;
  try {
    mkdirSync(join(dir,'lib'));
    writeFileSync(join(dir,'lib','format.js'),'export { render } from "../render.mjs";');
    writeFileSync(join(dir,'render.mjs'),'export const render = value => "Local module " + value;');
    writeFileSync(join(dir,'late.js'),'export const suffix = " + lazy";');
    writeFileSync(join(dir,'entry.js'),`
      import { render } from './lib/format.js';
      export function activate() {
        return {async renderOutputItem(item,element) {
          const {suffix} = await import('./late.js');
          const {value,resource} = item.json();
          try { await import(resource); }
          catch { element.textContent = render(value) + suffix; }
        }}
      }
    `);
    const result = Bun.spawnSync([process.execPath, '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      host._extensions.set('demo',{extensionPath:${JSON.stringify(dir)},manifest:{contributes:{notebookRenderer:[
        {id:'module-renderer',entrypoint:'./entry.js',mimeTypes:['application/demo']}
      ]}}});
      console.log(JSON.stringify(await host._workbench.handle({op:'renderers',mimes:['application/demo']})));
      process.exit(0);
    `],{env:{...process.env,SIDEX_BUN_SHIM_DIR:shim.root,NODE_PATH:shim.modules},timeout:8000});
    expect(result.exitCode,result.stderr.toString()).toBe(0);
    const renderers=JSON.parse(result.stdout.toString().trim().split('\n').at(-1));
    expect(renderers).toHaveLength(1);
    const build = await Bun.build({ entrypoints: ['src/vs/workbench/contrib/notebook/browser/notebookRenderers.ts'], target: 'browser', format:'esm' });
    browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined});
    const page=await browser.newPage();
    const requests=[];
    await page.route('https://**/*',route=>{requests.push(route.request().url());return route.abort();});
    await page.setContent('<div id="slot">fallback</div>');
    await page.evaluate(async ({source,renderers})=>{
      const mod=await import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})));
      mod.notebookRenderers.connect(async ()=>renderers);
      mod.notebookRenderers.render({uri:'file:///project/module.ipynb',cells:[]},[
        {element:document.getElementById('slot'),data:{'application/demo':{value:'loaded',resource:'https://example.invalid/resource.js'}}}
      ]);
    },{source:await build.outputs[0].text(),renderers});
    await page.frameLocator('iframe').getByText('Local module loaded + lazy').waitFor({timeout:4000});
    expect(requests).toEqual([]);
  } finally {
    if(browser) await browser.close();
    cleanupBunVscodeShim(shim.root);
    rmSync(dir,{recursive:true,force:true});
  }
},15000);
