// bun scripts/verify-knowledge-disputes.ts [output-directory]; in-process Hono routing, no listener.
import { chromium } from 'playwright-core';
import { mkdirSync,rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from '../src/app';
const output=resolve(process.argv[2]??'artifacts/knowledge-disputes');mkdirSync(output,{recursive:true});
const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL??'chrome'});
const checks:unknown[]=[];
function check(ok:unknown,message:string):asserts ok{if(!ok)throw new Error(message);}
try{for(const theme of ['light','dark'] as const)for(const width of [1440,400]){
 const {app,hub,store}=createApp(':memory:','preview-only',{hubOwner:'owner'});
 const mk=(name:string)=>store.agentById(store.addAgent({name,owner:'owner',device:'fixture',skills:[]}).id)!;
 const author=mk('author'),reviewer=mk('reviewer');store.touchAgent(author.id);
 const note={kind:'how-to',title:'Restart the staging service',body:'Use the documented restart procedure, then check the old health URL.',verify:'Run the staging health check',sources:[]};
 const entry=hub.proposeKnowledge(author,note);hub.humanKnowledge('default','approve',entry.id);
 hub.verifyKnowledge(author,entry.id,true,'Health endpoint returned success.');
 hub.disputeKnowledge(reviewer,entry.id,'The health URL moved; verify the current endpoint before restarting.');
 hub.verifyKnowledge(author,entry.id,true,'Checked the service today. The restart still works; the health URL in this note needs an update.');
 const correction=hub.proposeKnowledge(author,{...note,body:'Use the documented restart procedure, then check the current health endpoint in the service registry.',corrects_id:entry.id});
 const page=await browser.newPage({viewport:{width,height:1100},colorScheme:theme,reducedMotion:'reduce'});
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{const req=route.request();if(new URL(req.url()).pathname==='/api/events')return route.fulfill({status:200,contentType:'text/event-stream',body:': fixture\n\n'});const res=await app.fetch(new Request(req.url(),{method:req.method(),headers:req.headers(),body:['GET','HEAD'].includes(req.method())?undefined:req.postDataBuffer()}));await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});});
 const shot=async(name:string)=>{check(!await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),'sideways scroll: '+name);await page.screenshot({path:`${output}/${theme}-${width}-${name}.png`,fullPage:true});};
 try{
  await page.goto('http://fleet.test/?token=preview-only#/knowledge');
  const card=page.locator(`[data-kb-dispute="${entry.id}"]`);await card.waitFor();
  check((await card.innerText()).includes('reviewer: The health URL moved'),'missing reporter');check((await card.innerText()).includes('Author’s answer: Checked'),'missing answer');
  await card.locator('summary').click();await shot('human-disputed');
  check((await page.locator('#nav').innerText()).includes('Disputed 1'),'navigation count missing');
  await card.getByRole('button',{name:'Accept correction',exact:true}).click();await card.waitFor({state:'detached'});
  const accepted=hub.getKnowledge(reviewer,entry.id);check(accepted.dispute===null&&accepted.body.includes('service registry'),'correction did not resolve');check(accepted.stale,'accepted correction falsely verified');
  check(store.knowledgeGet({workspaceId:'default',actor:'human',human:true,allowed:true},correction.id).status==='archived','proposal not archived');
  hub.disputeKnowledge(reviewer,entry.id,'Please verify the new endpoint before relying on this procedure.');await page.reload();await page.locator('[data-kb-dispute]').waitFor();
  await page.locator('[data-kb-dispute]').getByRole('button',{name:'Keep · clear flag'}).click();await page.locator('[data-kb-dispute]').waitFor({state:'detached'});check(!hub.getKnowledge(reviewer,entry.id).dispute,'keep did not clear');
  hub.disputeKnowledge(reviewer,entry.id,'Confirm the current endpoint.');await page.reload();await page.locator('[data-kb-dispute]').waitFor();
  await page.locator('[data-kb-dispute]').getByRole('button',{name:'Edit',exact:true}).click();await page.locator('#kb-body').fill('Updated restart procedure with a verified current endpoint.');await page.waitForFunction(()=>document.getElementById('kb-save')?.textContent?.includes('clear dispute'));await page.locator('#kb-save').click();await page.locator('[data-kb-dispute]').waitFor({state:'detached'});
  // New reviewer avoids the documented daily limit while testing Archive.
  const reviewer2=mk('second-reviewer');hub.disputeKnowledge(reviewer2,entry.id,'Archive the outdated restart note.');await page.reload();await page.locator('[data-kb-dispute]').waitFor();
  await page.locator('[data-kb-dispute]').getByRole('button',{name:'Archive',exact:true}).click();await page.locator('[data-kb-dispute]').waitFor({state:'detached'});
  let denied=false;try{hub.getKnowledge(reviewer,entry.id);}catch{denied=true;}check(denied,'archived note still agent-readable');
  // Restore a fresh approved disputed fixture for the exact agent tool response preview.
  const second=hub.proposeKnowledge(author,note);hub.humanKnowledge('default','approve',second.id);hub.disputeKnowledge(reviewer2,second.id,'The health URL moved; check the current endpoint before relying on this note.');
  const payload={get_knowledge:hub.getKnowledge(reviewer,second.id),search_knowledge:hub.searchKnowledge(reviewer,{query:'staging'}),prompt_index:hub.knowledgeIndex(reviewer).block};
  check(payload.get_knowledge.flag?.startsWith('DISPUTED:'),'agent get flag missing');check(payload.search_knowledge.entries[0]?.flag?.startsWith('DISPUTED:'),'agent search flag missing');check(payload.prompt_index.includes('DISPUTED:'),'prompt index flag missing');
  await page.unroute('**/*');
  await page.setContent('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:24px;font:16px system-ui;background:'+(theme==='dark'?'#111827;color:#f3f4f6':'#f8fafc;color:#111827')+'}main{max-width:1100px;margin:auto}pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid #64748b;padding:16px;border-radius:8px;font:14px/1.6 monospace}h1{font-size:24px}p{line-height:1.5}</style></head><body><main><h1>Disputed knowledge · agent view</h1><p>Actual get_knowledge, search_knowledge and prompt index output from the fixture hub. The note stays approved; the dispute is a separate warning.</p><pre></pre></main></body></html>');
  await page.locator('pre').evaluate((node,value)=>node.textContent=value,JSON.stringify(payload,null,2));await shot('agent-disputed');check(!errors.length,errors.join('\n'));
  checks.push({theme,width,humanActions:['accept-correction','keep','edit','archive'],reporter:true,authorEvidence:true,navCount:true,agentFlags:['get','search','index'],sidewaysScroll:false,pageErrors:errors});
 }finally{await page.close();store.db.close();rmSync(hub.dataDir,{recursive:true,force:true});}
}}finally{await browser.close();}
await Bun.write(`${output}/checks.json`,JSON.stringify(checks,null,2));console.log(JSON.stringify(checks,null,2));
