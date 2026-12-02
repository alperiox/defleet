import {test,expect,afterEach,spyOn} from 'bun:test';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {createApp} from '../src/app';
import {gitRun,ensureRepo,seedRepo,seedFromBranch,seedPreview,repoStatus} from '../src/git';
const fixtures:ReturnType<typeof createApp>[]=[];const dirs:string[]=[];
const dir=()=>{const p=mkdtempSync(`${tmpdir()}/seed-project-`);dirs.push(p);return p;};
afterEach(()=>{for(const f of fixtures.splice(0)){f.hub.health?.stop();f.store.db.close();rmSync(f.hub.dataDir,{recursive:true,force:true});}for(const p of dirs.splice(0))rmSync(p,{recursive:true,force:true});});
async function source(){const p=dir();await gitRun(p,'init','-b','main');writeFileSync(p+'/hello','seed fixture');await gitRun(p,'add','.');await gitRun(p,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Seed fixture');return p;}
function setup(storage?:()=>any){const f=createApp(':memory:','seed-human-fixture',{storage});fixtures.push(f);f.store.ensureProject('demo','default');const call=(path:string,body?:any,token='seed-human-fixture')=>f.app.request('/api/projects/demo/seed'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});return{...f,call};}
async function pushed(f:ReturnType<typeof setup>,src:string,name='worker/import'){await ensureRepo(f.hub.dataDir+'/repos','demo');await gitRun(f.hub.dataDir+'/repos/demo.git','fetch',src,`main:refs/heads/${name}`);return gitRun(src,'rev-parse','HEAD');}
test('human previews exact pushed branch and seeds once with audit, while agent tokens cannot seed',async()=>{
 const f=setup(),src=await source(),sha=await pushed(f,src);const agent=f.store.addAgent({name:'worker',owner:'fixture',device:'fixture',skills:[]});
 expect((await f.call('',{branch:'worker/import'},agent.token)).status).toBe(401);
 expect((await f.call('?branch=worker%2Fimport',undefined,agent.token)).status).toBe(401);
 const preview:any=await(await f.call('?branch=worker%2Fimport')).json();expect(preview.main).toBeNull();expect(preview.branches[0]).toMatchObject({name:'worker/import',sha,commits:1,author:'Fixture'});expect(preview.branches[0].size).toBeGreaterThan(0);
 expect((await f.call('',{branch:'worker/import',sha:'0'.repeat(40)})).status).toBe(409);
 const seeded:any=await(await f.call('',{branch:'worker/import',sha})).json();expect(seeded.main).toBe(sha);expect((await repoStatus(f.hub.dataDir,'demo')).main).toBe(sha);expect(f.store.listIntegrations('demo')[0]).toMatchObject({actor:'human',toSha:sha,fromSha:'0'.repeat(40)});
 expect(f.store.messagesSince('room',0).some(m=>m.text.includes('Seeded demo'))).toBe(true);
 const second=await f.call('',{branch:'worker/import'});expect(second.status).toBe(409);expect((await second.json()).error).toContain('fleet integrate');
 expect(await gitRun(f.hub.dataDir+'/repos/demo.git','for-each-ref','--format=%(refname)','refs/fleet-seed')).toBe('');
});
test('seed refuses disk-low, oversize objects and invalid branches without creating main',async()=>{
 let low=true;const f=setup(()=>({free:low?0:50*1024**3,repos:0,db:0,artifacts:0})),src=await source();await pushed(f,src);
 expect((await f.call('',{branch:'worker/import'})).status).toBe(409);expect((await repoStatus(f.hub.dataDir,'demo')).main).toBeNull();low=false;
 for(const branch of ['--bad','worker/import\nupdate refs/heads/main','../main'])expect((await f.call('',{branch})).status).toBe(409);
 writeFileSync(src+'/large',Buffer.alloc(26*1024**2,1));await gitRun(src,'add','.');await gitRun(src,'-c','user.name=t','-c','user.email=t@t','commit','-m','too large');await gitRun(f.hub.dataDir+'/repos/demo.git','fetch',src,'main:refs/heads/worker/large');
 const denied=await f.call('',{branch:'worker/large'});expect((await denied.json()).error).toContain('25 MB');expect((await repoStatus(f.hub.dataDir,'demo')).main).toBeNull();
});
test('seed audit failure rolls back main and old source-main seed still works',async()=>{
 const f=setup(),src=await source();await pushed(f,src);
 await expect(seedFromBranch(f.hub.dataDir,'demo','worker/import',undefined,{audit:()=>{throw Error('audit failure');}})).rejects.toThrow('audit failure');expect((await repoStatus(f.hub.dataDir,'demo')).main).toBeNull();
 const old=await seedRepo(f.hub.dataDir,'demo',src);expect(old.main).toBe(await gitRun(src,'rev-parse','HEAD'));
});
test('fleet seed from scratch checkout creates main in one command, refuses repeat, and never stores human token',async()=>{
 const f=setup(),src=await source(),home=dir();const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:f.app.fetch,idleTimeout:30});const hub=`http://127.0.0.1:${server.port}`;
 mkdirSync(home,{recursive:true});writeFileSync(home+'/login.json',JSON.stringify({hubUrl:hub,humanToken:'seed-human-fixture'}));
 const cli=async(...args:string[])=>{const p=Bun.spawn([process.execPath,resolve('cli/fleet.ts'),...args],{cwd:src,env:{...process.env,FLEET_HOME:home,GIT_TERMINAL_PROMPT:'0'},stdout:'pipe',stderr:'pipe'});const [out,err]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text()]);return{code:await p.exited,text:out+err};};
 try{const first=await cli('seed','demo','--branch','human/fixture/seed');expect(first.code,first.text).toBe(0);expect(first.text).toContain('canonical main created');expect((await repoStatus(f.hub.dataDir,'demo')).main).toBe(await gitRun(src,'rev-parse','HEAD'));expect(readFileSync(src+'/.git/config','utf8')).not.toContain('seed-human-fixture');const second=await cli('seed','demo');expect(second.code).not.toBe(0);expect(second.text).toContain('fleet integrate');expect(second.text).toContain('git rebase fleet/main');
 // Even a human cannot directly push main; agent tokens cannot use human/*.
 const auth=async(token:string,ref:string)=>{const helper='!f() { [ "$1" = get ] && printf "username=human\\npassword=%s\\n" "$TEST_GIT_TOKEN"; }; f';const p=Bun.spawn(['git','-C',src,'-c','credential.helper=','-c','credential.helper='+helper,'push','fleet',`HEAD:${ref}`],{env:{...process.env,TEST_GIT_TOKEN:token,GIT_TERMINAL_PROMPT:'0'},stdout:'pipe',stderr:'pipe'});await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text()]);return p.exited;};
 const agent=f.store.addAgent({name:'worker',owner:'fixture',device:'fixture',skills:[]});expect(await auth(agent.token,'refs/heads/human/fixture/stolen')).not.toBe(0);
 writeFileSync(src+'/next','next');await gitRun(src,'add','.');await gitRun(src,'-c','user.name=t','-c','user.email=t@t','commit','-m','next');expect(await auth('seed-human-fixture','refs/heads/main')).not.toBe(0);
 }finally{server.stop(true);}
},30000);

test('seeding unhosted code requests fresh verification and preserves explicit dismissal',async()=>{
 const f=setup(),src=await source();await pushed(f,src);
 const added=f.store.addAgent({name:'worker',owner:'fixture',device:'fixture',skills:[]});const agent=f.store.agentById(added.id)!;
 const tasks=[];for(let n=0;n<2;n++){const t=f.hub.humanCreateTask({project:'demo',title:'Existing external code'});f.hub.claim(agent,t.id);f.hub.attachEvidence(agent,t.id,{kind:'tests',ref:'fixture'});f.hub.complete(agent,t.id,{codeWork:true,branch:'worker/import'});tasks.push(t);}
 await f.integrations.flush();expect((await f.integrations.view()).unhosted).toHaveLength(2);
 await f.integrations.setDismissed({task:tasks[1].id,dismissed:true});
 expect((await f.call('',{branch:'worker/import'})).status).toBe(200);
 const view=await f.integrations.view();expect(view.unhosted).toHaveLength(0);expect(view.pending).toHaveLength(1);expect(view.pending[0].reason).toContain('awaiting independent verification');expect(view.pending[0].verified).toBe(false);expect(view.dismissed).toHaveLength(1);
});
test('branch metadata cache coalesces repeat reads by immutable SHA and updates for a changed branch',async()=>{
 const f=setup(),src=await source();await pushed(f,src);const original=Bun.spawn;let inspections=0;
 const spy=spyOn(Bun,'spawn').mockImplementation(((...args:any[])=>{if((args[0] as string[]).includes('cat-file'))inspections++;return (original as any)(...args);}) as any);
 try{await Promise.all([seedPreview(f.hub.dataDir,'demo','worker/import'),seedPreview(f.hub.dataDir,'demo','worker/import')]);expect(inspections).toBe(1);await seedPreview(f.hub.dataDir,'demo','worker/import');expect(inspections).toBe(1);
 writeFileSync(src+'/change','another commit');await gitRun(src,'add','.');await gitRun(src,'-c','user.name=t','-c','user.email=t@t','commit','-m','new');await gitRun(f.hub.dataDir+'/repos/demo.git','fetch',src,'main:refs/heads/worker/import');const result=await seedPreview(f.hub.dataDir,'demo','worker/import');expect(result.branches[0].commits).toBe(2);expect(inspections).toBe(2);
 }finally{spy.mockRestore();}
});
