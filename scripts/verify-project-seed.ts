// Real in-process hub + scratch Git; Playwright intercepts requests, no preview listener.
import {chromium} from 'playwright-core';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createApp} from '../src/app';
import {gitRun,ensureRepo,seedRepo,repoStatus} from '../src/git';
const out=resolve(process.argv[2]||'/tmp/AGEN-98-preview');mkdirSync(out,{recursive:true});
const browser=await chromium.launch({channel:'chrome',headless:true});let checks=0;
function check(label:string,ok:boolean){if(!ok)throw Error(label);console.log('ok '+label);checks++;}
try{for(const theme of ['light','dark'])for(const width of [390,1440]){
 const root=mkdtempSync(tmpdir()+'/seed-preview-'),src=root+'/source';mkdirSync(src);
 const {app,hub,store}=createApp(':memory:','preview-seed');store.ensureProject('demo','default');store.ensureProject('hosted','default');
 await gitRun(src,'init','-b','main');writeFileSync(src+'/readme','A small existing project');await gitRun(src,'add','.');await gitRun(src,'-c','user.name=Project owner','-c','user.email=preview@fixture','commit','-m','Import existing codebase');const sha=await gitRun(src,'rev-parse','HEAD');
 await ensureRepo(hub.dataDir+'/repos','demo');await gitRun(hub.dataDir+'/repos/demo.git','fetch',src,'main:refs/heads/human/owner/import');await seedRepo(hub.dataDir,'hosted',src);
 const context=await browser.newContext({viewport:{width,height:960},colorScheme:theme,reducedMotion:'reduce',recordVideo:theme==='light'&&width===390?{dir:out,size:{width:390,height:960}}:undefined});const page=await context.newPage();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>localStorage.setItem('fleet-tour-done','1'));
 await page.route('https://fleet.test/**',async route=>{const req=route.request();if(new URL(req.url()).pathname==='/api/events')return route.fulfill({status:200,contentType:'text/event-stream',body:': fixture\n\n'});const res=await app.fetch(new Request(req.url(),{method:req.method(),headers:req.headers(),body:['GET','HEAD'].includes(req.method())?undefined:req.postDataBuffer()}));return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
 try{
 await page.goto('https://fleet.test/?token=preview-seed#/code');const button=page.getByRole('button',{name:'Seed main from branch…'});await button.waitFor();
 check('seed offered only for unseeded project',await button.count()===1);check('not hosted hint',await page.getByText(/Not hosted on the hub yet/).count()===1);
 await page.screenshot({path:out+`/unseeded-${theme}-${width}.png`,fullPage:true});
 let confirmation='';page.once('dialog',async dialog=>{confirmation=dialog.message();await dialog.dismiss();});await button.click();await page.waitForFunction(()=>![...document.querySelectorAll('button')].find(b=>b.textContent==='Seed main from branch…')?.disabled);
 check('single exact preview confirmation',confirmation.includes('human/owner/import')&&confirmation.includes(sha)&&confirmation.includes('Commits: 1')&&confirmation.includes('Object size:'));
 check('cancel leaves main absent',(await repoStatus(hub.dataDir,'demo')).main===null);
 page.once('dialog',dialog=>dialog.accept());await button.click();await button.waitFor({state:'detached'});check('seed success uses exact SHA',(await repoStatus(hub.dataDir,'demo')).main===sha);check('human seed audited',store.listIntegrations('demo')[0]?.actor==='human');
 await page.screenshot({path:out+`/seeded-${theme}-${width}.png`,fullPage:true});await page.reload();await page.getByText('Canonical main · '+sha,{exact:false}).first().waitFor();check('refresh retains hosted state',await page.getByRole('button',{name:'Seed main from branch…'}).count()===0);
 check('no horizontal overflow',await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));check('no uncaught errors',errors.length===0);
 }finally{const video=page.video();await context.close();if(video)await video.saveAs(out+'/seed-flow-390.webm');hub.health?.stop();store.db.close();rmSync(hub.dataDir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
}console.log(checks+' checks passed');}finally{await browser.close();}
