import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from './fixtures/client-build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

// 40673646, 0bd5c99d, 7463cb95, b4aacf9a. The current CSS modules may
// arrive under either native or bundled scope. The host publishes colors
// on body, so a pack referencing them on an ancestor loses its color roles.
test('presets keep a readable conversation and independent actions through theme and session handoffs', { timeout:90000 }, async t => {
  const { outputFiles } = await build({ stdin:{resolveDir:root,contents:`
    export { createThemeRuntime } from './src/client/themes/runtime.mjs';
    export { adapterCss, shellCss, layouts } from './src/client/themes/styles.mjs';
    export { PresetWorkbench } from './src/client/preset-workbench.jsx';
    export { products } from './src/shared/products.mjs';
    export { default as React } from 'react';
    export { createRoot } from 'react-dom/client';
    export { flushSync } from 'react-dom';
  `}, bundle:true, write:false, format:'iife', platform:'browser', globalName:'Fixture', loader:{'.css':'text'} });
  const browser = await chromium.launch({headless:true,args:['--use-mock-keychain','--password-store=basic']});
  t.after(()=>browser.close());
  const errors = [], page = await browser.newPage({viewport:{width:1080,height:1060}});
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console', value=>{ if(value.type()==='error')errors.push(value.text()); });
  page.setDefaultTimeout(8000);
  const dir = process.env.OMAA_UI_EVIDENCE_DIR;
  if (dir) await mkdir(dir,{recursive:true});
  await page.setContent(`<!doctype html><head>
  <style>
    body{--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#fcfcfd;--dsw-alias-bg-layer-2:#eceff5;
      --dsw-alias-label-primary:#202124;--dsw-alias-label-secondary:#5c697c;--dsw-alias-label-tertiary:#64707e;
      --dsw-alias-brand-primary:#155bcc;--dsw-alias-label-primary-foreground:white;--dsw-alias-border-l2:#ccd4dc;
      --dsw-alias-interactive-bg-hover:#edf2fa;--dsw-alias-interactive-bg-active:#dae3ef;
      margin:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px/1.55 system-ui}
    #app{border:1px solid var(--dsw-alias-border-l2);max-height:880px;overflow-y:auto}
    .user{background:var(--dsw-specific-bubble);color:var(--dsw-alias-label-primary)}
    button,select{font:inherit;background:none;color:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:7px}
  </style>
  <style data-plugin-css="oh-my-dsh/conversation/ConversationRoot.module.css">
    .D_root{}.D_header{display:grid}.D_tabs,.D_viewTabs{display:flex;gap:32px}.D_tab{margin:-10px -10px 0;min-height:35px}
  </style>
  <style data-plugin-css="@deepseek-ai/dsh-client-ui-chat/MessageItem.module.css">.M_attachmentRow{display:flex}</style>
  </head><body>
  <header class="D_header"><div class="D_tabs"><div class="D_viewTabs">
    <button class="D_tab">Chat</button><button class="D_tab">Trajectory</button>
  </div><button class="D_viewsMore">…</button></div></header>
  <div class="M_userRow"><div class="M_userStack"><div class="user" data-message-bubble><span>示例</span></div></div></div>
  <main id="app"></main></body>`);
  for (const file of ['ui','preset-controls','workbench'])
    await page.addStyleTag({content:await readFile(join(root,'src/client/'+file+'.css'),'utf8')});
  await page.addScriptTag({content:outputFiles[0].text});
  await page.evaluate(()=>{
    const { React, createRoot, flushSync, products, PresetWorkbench, createThemeRuntime, adapterCss, shellCss, layouts } = Fixture;
    const root = createRoot(document.querySelector('#app')), settingsListeners = new Set(), themeListeners = new Set(), main = new Set();
    let state = { data:null }, mode = 'light', mounted, schedule = false;
    const settings = { getSnapshot:()=>state, subscribe:fn=>{settingsListeners.add(fn);return()=>settingsListeners.delete(fn);},refresh:async()=>{} };
    const actions = [];
    const theme = { getTheme:()=>({ active:{colorScheme:mode},preference:mode }), overrideTokens:(_,pairs)=>{
      const tag = document.head.appendChild(document.createElement('style'));
      tag.textContent = ['light','dark'].map(key => 'html[data-appearance='+key+'] body{'+Object.entries(pairs).map(([name,value])=>name+':'+value[key]).join(';')+'}').join('\n');
      return ()=>tag.remove();
    } };
    const ctx = { theme, on:(_,fn)=>{themeListeners.add(fn);return()=>themeListeners.delete(fn);},
      get:()=>({selectPanel:value=>actions.push(value)}),
      slots:{ entries:()=>schedule?[{options:{key:'schedules'}}]:[], subscribe:(_,fn)=>{ main.add(fn);return()=>main.delete(fn); } },
      sessions:{refresh:async()=>{},list:{getSnapshot:()=>({byId:{}})}}, uiWorkspace:{},
      sidebarRight:{mounted:{getSnapshot:()=>mounted},openTabIn:(id,key)=>actions.push([id,key])} };
    window.fetch = async url=>{
      const {pathname,searchParams} = new URL(url,'https://fixture.invalid/');
      const sessionId=searchParams.get('session');
      if (pathname.endsWith('/checkpoints')) return Response.json({sessionId,checkpoints:[]});
      if (pathname.endsWith('/pi-branches')) return Response.json({sessionId,branches:[{sessionId,title:'本周数据概览',current:true}],points:[]});
      if (pathname.endsWith('/codex-review')) return Response.json({sessionId,files:[],total:0,added:0,deleted:0,revision:1,comments:[],reviewed:[],turns:[],editors:[],refs:[]});
      throw Error('Unexpected request '+pathname);
    };
    const runtime = createThemeRuntime(ctx,settings,adapterCss,layouts,shellCss);
    flushSync(()=>root.render(React.createElement(PresetWorkbench,{ctx,settings,visible:true,getThemeRuntime:()=>runtime})));
    window.workbench = {
      actions, setMounted:value=>{mounted=value;},
      schedule:value=>{schedule=value;flushSync(()=>{for(const fn of main)fn();});},
      select(id,appearance,width,serial) {
        const product=products.find(p=>p.id===id);
        document.querySelector('#app').style.width=width+'px';
        mounted=id+serial; mode=appearance;
        state={sessionId:mounted,agentPreset:product.preset,data:{product,mode:'default',theme:'product',
          omdAvailable:true,enhancement:true,enhancementActive:true,enhancementWorkModeAvailable:true,
          enhancementWorkMode:'ultra',enhancementWorkModeActive:true,enhancementWorkSubmode:'free'}};
        flushSync(()=>{for(const fn of settingsListeners)fn();for(const fn of themeListeners)fn(theme.getTheme());});
      },
      dispose(){root.unmount();runtime.dispose();return [main.size,themeListeners.size,document.querySelectorAll('[data-omaa-theme-style]').length];},
    };
  });
  const labels={codex:'查看代码更改',pi:'浏览分支与历史',cursor:'打开代码审阅',grok:'打开自动化任务',zcode:'查看工作流产物'};
  let serial=0;
  for (const id of ['pi','codex','grok','cursor','zcode']) for (const mode of ['light','dark']) for (const width of [230,326,590]) {
    const round=++serial;
    await page.evaluate(args=>workbench.select(...args),[id,mode,width,round]);
    const entry=page.getByRole('button',{name:labels[id],exact:true});
    if (id==='grok') {
      await page.evaluate(()=>workbench.schedule(false));
      assert.equal(await entry.count(),0);
      await page.evaluate(()=>workbench.schedule(true));
    }
    await entry.waitFor().catch(error=>{assert.deepEqual(errors,[]);throw error;});
    const state=await page.evaluate(()=>{
      const app=document.querySelector('#app'), bubble=document.querySelector('[data-message-bubble]');
      const buttons=[...document.querySelectorAll('header.D_header button')].map(el=>el.getBoundingClientRect());
      return { overflow:app.scrollWidth>app.clientWidth+1, overlap:buttons.some((a,i)=>buttons.slice(i+1).some(b=>a.right>b.left&&a.bottom>b.top)),
        layered:document.querySelectorAll('[data-omaa-theme-style]').length, bg:getComputedStyle(bubble).backgroundColor,
        fg:getComputedStyle(bubble.firstElementChild).color, border:getComputedStyle(document.body).getPropertyValue('--omd-border').trim() };
    });
    assert.equal(state.overflow,false,id+'/'+mode+'/'+width);
    assert.equal(state.overlap,false,id);
    assert.equal(state.layered,1);
    if(id==='codex') assert.deepEqual([state.bg,state.fg],mode==='light'?['rgb(0, 0, 0)','rgb(255, 255, 255)']:['rgb(255, 255, 255)','rgb(0, 0, 0)']);
    if(id==='cursor') assert.equal(state.border,'#ccd4dc','Cursor must resolve body-scoped host roles');
    if (dir && width===326) await page.locator('#app').screenshot({path:join(dir,'tools-'+id+'-'+mode+'.png')});
    const before = await page.evaluate(()=>{workbench.setMounted('other');return workbench.actions.length;});
    await entry.click();
    assert.equal(await page.evaluate(()=>workbench.actions.length),before,'stale pane');
    await page.evaluate(value=>workbench.setMounted(value),id+round);
    await entry.focus();await page.keyboard.press('Enter');
    if (id==='codex'||id==='pi') assert(await page.locator('.omaa-session-tools').evaluate(n=>n===document.activeElement));
    else assert.deepEqual(await page.evaluate(()=>workbench.actions.at(-1)),id==='grok'?'schedules':[id+round,id==='cursor'?'omaa-cursor-review':'omaa-zcode-workflows']);
  }
  assert.deepEqual(await page.evaluate(()=>workbench.dispose()),[0,0,0]);
  assert.deepEqual(errors,[]);
});
