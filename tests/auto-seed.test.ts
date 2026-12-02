import {test,expect,afterEach} from 'bun:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createApp} from '../src/app';
import {gitRun,ensureRepo,repoStatus} from '../src/git';
import {scanSeedSecrets} from '../src/auto-seed';
import {autoSeedFromCheckout} from '../helper/fleet-helper';
// AGEN-117: automatic seeding from the default branch. Scratch repos only; nothing here touches a real project or hub.
const fixtures:ReturnType<typeof createApp>[]=[];const dirs:string[]=[];
const dir=()=>{const p=mkdtempSync(`${tmpdir()}/auto-seed-`);dirs.push(p);return p;};
afterEach(()=>{for(const f of fixtures.splice(0)){f.hub.health?.stop();f.store.db.close();rmSync(f.hub.dataDir,{recursive:true,force:true});}for(const p of dirs.splice(0))rmSync(p,{recursive:true,force:true});});
const id=['-c','user.name=Fixture','-c','user.email=fixture@example.test'];
async function checkout(files:Record<string,string|Buffer>={hello:'auto seed fixture'}){const p=dir();await gitRun(p,'init','-b','main');for(const [n,c] of Object.entries(files))writeFileSync(p+'/'+n,c);await gitRun(p,'add','.');await gitRun(p,...id,'commit','-m','Seed fixture');return p;}
function setup(){
 const f=createApp(':memory:','auto-human',{storage:()=>({free:50*1024**3,repos:0,db:0,artifacts:0})} as any);fixtures.push(f);f.store.ensureProject('demo','default');
 const added=f.store.addAgent({name:'worker',owner:'fixture',device:'fixture',skills:[]});
 const call=(body:any,token=added.token)=>f.app.request('/agent/auto-seed',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
 // The agent pushes its candidate through the hub's own repo (the real path is a git push over HTTP; see the end-to-end test).
 const offer=async(src:string,over:any={})=>{await ensureRepo(f.hub.dataDir+'/repos','demo');const sha=await gitRun(src,'rev-parse','HEAD'),branch=over.branch??'worker/seed-auto-t1';
  await gitRun(f.hub.dataDir+'/repos/demo.git','fetch',src,`main:refs/heads/${branch}`);return call({project:'demo',branch,sha,defaultBranch:'main',...over});};
 const requests=()=>f.store.openRequests().filter((r:any)=>r.text.startsWith('Seed project demo:'));
 const main=async()=>(await repoStatus(f.hub.dataDir,'demo')).main;
 return {...f,agent:added,call,offer,requests,main};
}
test('seeds a project with no main from the default branch, with audit, room message and exactly one notification',async()=>{
 const f=setup(),src=await checkout();const before=f.store.unopenedCount();
 const res=await f.offer(src);expect(res.status).toBe(200);const body:any=await res.json();
 expect(body.status).toBe('seeded');expect(body.main).toBe(await gitRun(src,'rev-parse','HEAD'));expect(body.commits).toBe(1);expect(body.size).toBeGreaterThan(0);
 expect(await f.main()).toBe(body.main);
 expect(f.store.listIntegrations('demo')[0]).toMatchObject({toSha:body.main,fromSha:'0'.repeat(40),actor:f.agent.id});
 expect(f.store.messagesSince('room',0).some(m=>m.text.includes('Auto-seeded demo'))).toBe(true);
 expect(f.store.unopenedCount()-before).toBe(1);expect(f.requests()).toHaveLength(0);
 const again:any=await(await f.offer(src,{branch:'worker/seed-auto-t2'})).json();expect(again).toMatchObject({status:'refused',needsYou:false});expect(again.reason).toContain('already exists');
 expect(await f.main()).toBe(body.main);expect(f.store.listIntegrations('demo')).toHaveLength(1);expect(f.store.unopenedCount()-before).toBe(1);
});
test('a feature or task branch is never the seed: wrong branch name is rejected, a non-default checkout branch asks the human once',async()=>{
 const f=setup(),src=await checkout();
 const tip=await gitRun(src,'rev-parse','HEAD');for(const branch of ['worker/AGEN-9','worker/main','other/seed-auto-x','worker/seed-auto-x/../y','main','worker/seed-auto-X'])expect((await f.call({project:'demo',branch,sha:tip,defaultBranch:'main'})).status).toBe(400);
 expect(await f.main()).toBeNull();expect(f.requests()).toHaveLength(0);
 for(let n=0;n<2;n++){const r:any=await(await f.offer(src,{defaultBranch:'feature-login'})).json();expect(r).toMatchObject({status:'refused',needsYou:true});expect(r.reason).toContain('feature-login');}
 expect(await f.main()).toBeNull();expect(f.requests()).toHaveLength(1);expect(f.requests()[0].text).toContain('fleet seed demo');
});
test('a sha that differs from the pushed candidate, another agent, or another workspace is refused',async()=>{
 const f=setup(),src=await checkout();
 const wrong:any=await(await f.offer(src,{sha:'1'.repeat(40)})).json();expect(wrong.status).toBe('refused');expect(wrong.reason).toContain('changed');expect(await f.main()).toBeNull();
 const other=f.store.addAgent({name:'intruder',owner:'fixture',device:'fixture',skills:[]});
 expect((await f.call({project:'demo',branch:'worker/seed-auto-t1',sha:await gitRun(src,'rev-parse','HEAD'),defaultBranch:'main'},other.token)).status).toBe(400);
 f.hub.createWorkspace('Other');const ws=f.store.listWorkspaces().find(w=>w.name==='Other')!;const outsider=f.store.addAgent({name:'outsider',owner:'fixture',device:'fixture',skills:[],workspaceId:ws.id});
 const r=await f.call({project:'demo',branch:'outsider/seed-auto-t1',sha:'a'.repeat(40),defaultBranch:'main'},outsider.token);expect(r.status).toBe(400);expect((await r.json()).error).toContain('no repository access');
 expect((await f.call({project:'demo'},'not-a-token')).status).toBe(401);expect(await f.main()).toBeNull();
});
test('secret-containing and over-limit candidates are refused, main stays absent, and one needs-you item names the reason without the secret',async()=>{
 const f=setup();const key='AKIA'+'ABCDEFGHIJKLMNOP';
 const dirty=await checkout({hello:'x','config.txt':`aws=${key}\n`});
 const a:any=await(await f.offer(dirty)).json();expect(a).toMatchObject({status:'refused',needsYou:true});expect(a.reason).toContain('config.txt');expect(a.reason).not.toContain(key);
 expect(await f.main()).toBeNull();expect(f.requests()).toHaveLength(1);expect(f.requests()[0].text).not.toContain(key);
 const envfile=await checkout({hello:'x','.env':'A=1\n'});const b:any=await(await f.offer(envfile,{branch:'worker/seed-auto-t2'})).json();expect(b.status).toBe('refused');expect(b.reason).toContain('.env');
 const big=await checkout({hello:'x',large:Buffer.alloc(26*1024**2,1)});const c:any=await(await f.offer(big,{branch:'worker/seed-auto-t3'})).json();expect(c).toMatchObject({status:'refused',needsYou:true});expect(c.reason).toContain('25 MB');
 expect(await f.main()).toBeNull();expect(f.requests()).toHaveLength(1);expect(f.store.listIntegrations('demo')).toHaveLength(0);
 const safe=await checkout({hello:'x','.env.example':'A=\n'});expect(await scanSeedSecrets(f.hub.dataDir+'/repos/demo.git',await gitRun(f.hub.dataDir+'/repos/demo.git','rev-parse','refs/heads/worker/seed-auto-t1'))).not.toEqual([]);
 await gitRun(f.hub.dataDir+'/repos/demo.git','fetch',safe,'main:refs/heads/worker/safe');expect(await scanSeedSecrets(f.hub.dataDir+'/repos/demo.git',await gitRun(safe,'rev-parse','HEAD'))).toEqual([]);
});
test('a secret that only exists in older history is still caught',async()=>{
 const f=setup(),src=await checkout({'old.txt':'ghp_'+'a'.repeat(36)});writeFileSync(src+'/old.txt','clean');await gitRun(src,'add','.');await gitRun(src,...id,'commit','-m','scrub');
 const r:any=await(await f.offer(src)).json();expect(r.status).toBe('refused');expect(r.reason).toContain('old.txt');expect(await f.main()).toBeNull();
});
test('turning auto-seed off disables it quietly, and turning it on again allows it; only the human token can change it',async()=>{
 const f=setup(),src=await checkout();const ws=(f.store.getWorkspace('default'))!;
 const set=(enabled:any,token='auto-human')=>f.app.request(`/api/workspaces/${ws.id}/auto-seed`,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({enabled})});
 expect((await set(false,f.agent.token)).status).toBe(401);expect((await set('no')).status).toBe(400);expect((await set(false)).status).toBe(200);
 const off:any=await(await f.offer(src)).json();expect(off).toMatchObject({status:'refused',needsYou:false});expect(await f.main()).toBeNull();expect(f.requests()).toHaveLength(0);
 expect((await set(true)).status).toBe(200);expect(((await(await f.offer(src,{branch:'worker/seed-auto-t2'})).json()) as any).status).toBe('seeded');
});
test('end to end: helper pushes the default branch over git, hub seeds it, and a task branch then reaches review instead of "not hosted"',async()=>{
 const f=setup();const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:f.app.fetch,idleTimeout:30});const hubUrl=`http://127.0.0.1:${server.port}`;
 try{
  // an unseeded project: a declared task branch is "not hosted", with the cause and next step shown
  const agent=f.store.agentById(f.agent.id)!;const task=f.hub.humanCreateTask({project:'demo',title:'First task'});f.hub.claim(agent,task.id);f.hub.attachEvidence(agent,task.id,{kind:'tests',ref:'fixture'});
  f.hub.complete(agent,task.id,{codeWork:true,branch:'worker/first-task'});await f.integrations.flush();
  const before=await f.integrations.view();expect(before.unhosted).toHaveLength(1);expect(before.unhosted[0].nextStep).toContain('seeding automatically');
  // the scratch checkout is ON A FEATURE BRANCH with an extra commit: only the default branch may be offered
  const src=await checkout();const mainSha=await gitRun(src,'rev-parse','HEAD');await gitRun(src,'checkout','-b','feature/risky');writeFileSync(src+'/risky','not reviewed');await gitRun(src,'add','.');await gitRun(src,...id,'commit','-m','risky');
  const r=await autoSeedFromCheckout({hubUrl,token:f.agent.token,project:'demo',dir:src});
  expect(r,JSON.stringify(r)).toMatchObject({status:'seeded',main:mainSha});expect(await f.main()).toBe(mainSha);
  const heads=(await gitRun(f.hub.dataDir+'/repos/demo.git','for-each-ref','--format=%(refname)','refs/heads')).split('\n');expect(heads.some(h=>h.includes('feature/risky'))).toBe(false);
  // a second offer from the helper is skipped, never a second seed
  expect(await autoSeedFromCheckout({hubUrl,token:f.agent.token,project:'demo',dir:src})).toMatchObject({status:'skipped'});
  // the agent now pushes its task branch the normal way (a reviewed branch, not main) over git with its own token
  const gitAs=async(ref:string)=>{const p=Bun.spawn(['git','-C',src,'-c','credential.helper=','-c',`credential.helper=!f() { [ "$1" = get ] && printf "username=worker\\npassword=%s\\n" "$T"; }; f`,'push',`${hubUrl}/git/demo.git`,`HEAD:${ref}`],{env:{...process.env,T:f.agent.token,GIT_TERMINAL_PROMPT:'0'},stdout:'pipe',stderr:'pipe'});await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text()]);return p.exited;};
  expect(await gitAs('refs/heads/worker/first-task')).toBe(0);await f.integrations.onPush('demo');
  // the declared task branch is now waiting on independent verification, the review path that was skipped before
  await f.integrations.flush();const after=await f.integrations.view();expect(after.unhosted).toHaveLength(0);expect(after.pending).toHaveLength(1);expect(after.pending[0].reason).toContain('awaiting independent verification');
  // an agent still cannot push main over git
  expect(await gitAs('refs/heads/main')).not.toBe(0);
 }finally{server.stop(true);}
},60000);
test('without a checkout, a default branch name, or when the hub already has main, the helper offers nothing',async()=>{
 const f=setup();const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:f.app.fetch,idleTimeout:30});const hubUrl=`http://127.0.0.1:${server.port}`;
 try{
  const empty=dir();expect(await autoSeedFromCheckout({hubUrl,token:f.agent.token,project:'demo',dir:empty})).toMatchObject({status:'skipped'});
  const p=dir();await gitRun(p,'init','-b','wip');writeFileSync(p+'/a','a');await gitRun(p,'add','.');await gitRun(p,...id,'commit','-m','a');
  const r=await autoSeedFromCheckout({hubUrl,token:f.agent.token,project:'demo',dir:p});expect(r.status).toBe('skipped');expect(r.reason).toContain('no main/master/trunk');expect(await f.main()).toBeNull();
 }finally{server.stop(true);}
});
test('an outside (external) agent cannot auto-seed even with access to the project',async()=>{
 const f=setup(),src=await checkout();
 (f.hub as any).hubOwner='someone-else';expect(f.hub.isExternal(f.store.listAgents().find((a:any)=>a.name==='worker')!)).toBe(true);
 const r=await f.offer(src);expect(r.status).toBe(403);expect(await f.main()).toBeNull();expect(f.requests()).toHaveLength(0);
});
