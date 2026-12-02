import type {Hub} from './hub';
import type {Agent,Store,Task} from './store';
import {gitRun,integrate} from './git';
import {existsSync} from 'node:fs';
import {diskPolicy,type DiskState} from './disk';
export interface CodeDeclaration {codeWork?:boolean;branch?:string}
interface Verification {id:number;task_id:string;branch:string;sha:string;reviewer:string;reviewer_name:string;note:string;state:string;reason:string;created_at:number;updated_at:number}
const BRANCH=/^[a-z0-9][a-z0-9-]*\/[a-zA-Z0-9._/-]+$/;
export function validReviewBranch(branch:unknown):branch is string{return typeof branch==='string'&&branch.length<240&&BRANCH.test(branch)&&!branch.includes('..')&&!branch.includes('//')&&!branch.endsWith('/')&&!branch.endsWith('.lock');}
export class AutoIntegration {
 private tail:Promise<void>=Promise.resolve();private timer?:ReturnType<typeof setInterval>;
 readonly zone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
 constructor(readonly hub:Hub,readonly store:Store,readonly storage:()=>DiskState,readonly now:()=>number=Date.now){
  store.db.run(`CREATE TABLE IF NOT EXISTS integration_reviewers(workspace_id TEXT NOT NULL,agent_id TEXT NOT NULL,PRIMARY KEY(workspace_id,agent_id));
  CREATE TABLE IF NOT EXISTS integration_settings(project TEXT PRIMARY KEY,enabled INTEGER NOT NULL,window TEXT,time_zone TEXT NOT NULL,last_window_day TEXT);
  CREATE TABLE IF NOT EXISTS task_code(task_id TEXT PRIMARY KEY,branch TEXT NOT NULL,author TEXT,reason TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS task_verifications(id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,branch TEXT NOT NULL,sha TEXT NOT NULL,reviewer TEXT NOT NULL,reviewer_name TEXT NOT NULL,note TEXT NOT NULL,state TEXT NOT NULL,reason TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS integration_queue ON task_verifications(state,id);
  CREATE TABLE IF NOT EXISTS integration_alerts(project TEXT PRIMARY KEY,reason TEXT NOT NULL,created_at INTEGER NOT NULL);`);
  const cols=(store.db.query('PRAGMA table_info(task_code)').all() as {name:string}[]).map(c=>c.name);
  if(!cols.includes('dismissed'))store.db.run('ALTER TABLE task_code ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0');
  if(!cols.includes('unhosted_noted'))store.db.run('ALTER TABLE task_code ADD COLUMN unhosted_noted INTEGER NOT NULL DEFAULT 0');
 }
 private task(ref:string){const task=this.store.resolveTask(ref);if(!task)throw Error('no such task');return task;}
 private repo(project:string){return `${this.hub.dataDir}/repos/${project}.git`;}
 private head(project:string,branch:string):string|null{try{const p=Bun.spawnSync(['git','-C',this.repo(project),'rev-parse','--verify',`refs/heads/${branch}^{commit}`]);return p.exitCode?null:p.stdout.toString().trim();}catch{return null;}}
 /** Branch tips of one project in a single asynchronous git call. view() runs on every state refresh; spawning git synchronously per task froze the whole hub. */
 private async heads(project:string):Promise<Map<string,string>>{const m=new Map<string,string>();try{const out=await gitRun(this.repo(project),'for-each-ref','--format=%(objectname) %(refname)','refs/heads/');for(const line of out.split('\n')){const i=line.indexOf(' ');if(i>0)m.set(line.slice(i+1).replace(/^refs\/heads\//,''),line.slice(0,i));}}catch(e){if(!existsSync(this.repo(project)))return m;throw e;}return m;}
 private event(task:string,actor:string,kind:string,text:string){this.store.addTaskEvent({taskId:task,actor,kind,text});}
 private author(task:Task){return task.claimedBy??task.assignee??this.store.taskEvents(task.id).filter(e=>e.kind==='completed').at(-1)?.actor??(task.createdBy==='human'?null:task.createdBy);}
 private code(task:string):any{return this.store.db.query('SELECT * FROM task_code WHERE task_id=?').get(task);}
 private latest(task:string){return this.store.db.query('SELECT * FROM task_verifications WHERE task_id=? ORDER BY id DESC LIMIT 1').get(task) as Verification|null;}
 private rows(){return this.store.db.query('SELECT * FROM task_verifications WHERE id IN (SELECT max(id) FROM task_verifications GROUP BY task_id) ORDER BY id').all() as Verification[];}
 private change(row:Verification,state:string,reason:string){this.store.db.query('UPDATE task_verifications SET state=?,reason=?,updated_at=? WHERE id=?').run(state,reason,this.now(),row.id);Object.assign(row,{state,reason,updated_at:this.now()});}
 private declare(task:Task,branch:string){if(!validReviewBranch(branch))throw Error('invalid task branch; use <agent>/<task-key>');this.store.db.query("INSERT INTO task_code(task_id,branch,author,updated_at) VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET branch=excluded.branch,author=excluded.author,reason='',updated_at=excluded.updated_at").run(task.id,branch,this.author(task),this.now());}
 reviewers(workspace:string){return (this.store.db.query('SELECT agent_id FROM integration_reviewers WHERE workspace_id=? ORDER BY agent_id').all(workspace) as {agent_id:string}[]).map(r=>r.agent_id);}
 setReviewers(workspace:string,ids:string[]){if(!this.store.getWorkspace(workspace)||!Array.isArray(ids)||ids.length>50)throw Error('invalid reviewer agents');for(const id of ids){const a=this.store.agentById(id);if(!a||a.workspaceId!==workspace||this.hub.isExternal(a)||(a.expiresAt&&a.expiresAt<=this.now()))throw Error('reviewer must be an active team agent in this workspace');}
  this.store.db.transaction(()=>{this.store.db.query('DELETE FROM integration_reviewers WHERE workspace_id=?').run(workspace);for(const id of new Set(ids))this.store.db.query('INSERT INTO integration_reviewers VALUES(?,?)').run(workspace,id);})();for(const row of this.rows())if(['waiting','blocked','mirror-ready'].includes(row.state)&&row.reviewer!=='human'&&!ids.includes(row.reviewer)&&this.store.getTask(row.task_id)&&this.store.projectWorkspace(this.store.getTask(row.task_id)!.project)===workspace)this.change(row,'invalid','reviewer grant removed; fresh verification required');this.hub.notify();return this.reviewers(workspace);
 }
 requireReviewer(agent:Agent,task:Task){const actual=this.store.agentById(agent.id);if(!actual||agent.quarantined||this.hub.isExternal(actual)||actual.workspaceId!==this.store.projectWorkspace(task.project)||!this.hub.canAccessRepo(actual,task.project)||(actual.expiresAt&&actual.expiresAt<=this.now()))throw Error('reviewer access denied');if(!this.hub.listTasksFor(agent,task.project).some(t=>t.id===task.id))throw Error("no such task");
  if(!this.reviewers(actual.workspaceId).includes(agent.id))throw Error('only configured reviewer agents can verify tasks');
  if(this.author(task)===agent.id||task.createdBy===agent.id||this.store.taskEvents(task.id).some(e=>e.actor===agent.id&&['claimed','accepted','completed'].includes(e.kind)))throw Error('an agent can never verify its own task');
 }
 settings(project:string,seeded?:boolean){if(!this.store.projectWorkspace(project))throw Error('no such project');const row:any=this.store.db.query('SELECT * FROM integration_settings WHERE project=?').get(project);return {project,enabled:row?!!row.enabled:(seeded??!!this.head(project,'main')),window:row?.window??null,timeZone:row?.time_zone??this.zone};}
 async setProject(project:string,patch:any){const old=this.settings(project);if(patch.enabled!==undefined&&typeof patch.enabled!=='boolean')throw Error('enabled must be boolean');const window=patch.window===undefined?old.window:patch.window||null;if(window&&!/^([01]\d|2[0-3]):[0-5]\d$/.test(window))throw Error('bulk window must be HH:MM');const zone=patch.timeZone??old.timeZone;try{new Intl.DateTimeFormat('en',{timeZone:zone}).format();}catch{throw Error('invalid hub timezone');}
  this.store.db.query('INSERT INTO integration_settings(project,enabled,window,time_zone) VALUES(?,?,?,?) ON CONFLICT(project) DO UPDATE SET enabled=excluded.enabled,window=excluded.window,time_zone=excluded.time_zone,last_window_day=NULL').run(project,(patch.enabled??old.enabled)?1:0,window,zone);this.enqueue();this.hub.notify();return this.settings(project);
 }
 /** The human can mark an off-hub declaration as informational history, or restore it. Never changes repository refs. */
 async setDismissed(input:{task?:string;project?:string;dismissed:boolean}){
  if(typeof input.dismissed!=='boolean'||!!input.task===!!input.project)throw Error('choose one task or project and a dismissed boolean');
  let tasks:Task[];
  if(input.task)tasks=[this.task(input.task)];
  else{if(!input.project||!this.store.projectWorkspace(input.project))throw Error('no such project');tasks=this.store.listTasks().filter(t=>t.project===input.project);}
  let changed=0;
  this.store.db.transaction(()=>{
   for(const task of tasks){const code=this.code(task.id);if(!code||this.latest(task.id)?.state==='integrated'||!!code.dismissed===input.dismissed)continue;
    this.store.db.query('UPDATE task_code SET dismissed=?,updated_at=? WHERE task_id=?').run(input.dismissed?1:0,this.now(),task.id);
    this.event(task.id,'human',input.dismissed?'code-dismissed':'code-restored',input.dismissed?`Code not hosted on the hub: dismissed ${code.branch} from hub integration (reversible).`:`Restored ${code.branch} to the hub code list; seeded main and independent verification are still required.`);changed++;
   }
  })();
  this.views.clear();if(!input.dismissed)this.enqueue();this.hub.notify();return {ok:true,changed};
 }
 /** AGEN-117: what happens next for an unseeded project, in words: automatic, waiting on the human, or manual because auto-seed is off. */
 seedNextStep(project:string):string{
  const workspace=this.store.projectWorkspace(project)!;
  if(this.store.openRequests().some((r:any)=>r.text.startsWith(`Seed project ${project}:`)))return `needs you: seed project ${project} (see Needs you for the reason)`;
  const row:any=this.store.db.query('SELECT auto_seed FROM workspaces WHERE id=?').get(workspace);
  return !row||row.auto_seed!==0?'seeding automatically when an agent starts in a checkout of this project; a "Seed project" request appears if that cannot be done':`needs you: auto-seed is off for this workspace; run fleet seed ${project}`;
 }
 private notHosted(task:Task,actor:string){
  const code=this.code(task.id);if(!code)return;
  this.store.db.query('UPDATE task_code SET reason=?,unhosted_noted=1 WHERE task_id=?').run('code not hosted on the hub; seed main to enable integration',task.id);
  if(!code.unhosted_noted)this.event(task.id,actor,'code-not-hosted','Code not hosted on the hub: no seeded main, so no verification queue item was created. Seed main to enable hub integration.');
 }
 beforeComplete(agent:Agent,task:Task,input:CodeDeclaration={}){if(input.codeWork||input.branch)this.declare(task,input.branch??`${agent.name}/${task.key}`);const code=this.code(task.id);if(!code)return undefined;
  if(code.dismissed)return 'Code remains dismissed as not hub-hosted by the human, including branch changes. Restore it in Show dismissed before verification.';
  if(!this.head(task.project,'main')){this.notHosted(task,agent.id);return 'Code not hosted on the hub; no integration queued. Seed main to enable hub integration.';}
  const head=this.head(task.project,code.branch),reason=!head?'branch missing on the hub; push your branch before review':'';
  this.store.db.query('UPDATE task_code SET reason=?,updated_at=? WHERE task_id=?').run(reason,this.now(),task.id);
  if(input.codeWork||input.branch)this.event(task.id,agent.id,'code-work',`Declared branch ${code.branch}${reason?': '+reason:''}`);
  return reason?`Code warning: ${reason}. Explicit no-push tasks may attach a portable patch, but cannot integrate until a branch is present and independently verified.`:undefined;
 }
 completed(task:Task){if(this.code(task.id)||this.latest(task.id))this.enqueue();}
 private isClosed(task:Task){const events=this.store.taskEvents(task.id).filter(e=>['completed','status','claimed','accepted','released'].includes(e.kind));return task.status==='done'&&events.at(-1)?.kind==='completed'&&this.store.evidenceFor(task.id).length>0;}
 async verify(agent:Agent|null,taskRef:string,branch:string,sha:string,note:string){let task=this.task(taskRef);if(agent)this.requireReviewer(agent,task);
  if(this.code(task.id)?.dismissed)throw Error('code was marked not hub-hosted by the human; restore it before verification');
  if(!this.head(task.project,'main'))throw Error('code not hosted on the hub: seed main before verification');if(agent)this.requireReviewer(agent,task);if(!validReviewBranch(branch)||!/^[a-f0-9]{40}$/.test(sha)||typeof note!=='string'||!note.trim()||note.length>4000)throw Error('task, branch, full SHA and review note (1–4000 characters) required');
  const head=this.head(task.project,branch);task=this.task(task.id);if(agent)this.requireReviewer(agent,task);const name=agent?.name??'human',reviewer=agent?.id??'human';
  this.store.db.transaction(()=>{this.declare(task,branch);this.store.db.query("UPDATE task_verifications SET state='superseded' WHERE task_id=? AND state!='integrated'").run(task.id);const reason=!head?'branch missing on the hub; push and verify again':head!==sha?'sha moved; verify the current branch head':'';
   this.store.db.query('INSERT INTO task_verifications(task_id,branch,sha,reviewer,reviewer_name,note,state,reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(task.id,branch,sha,reviewer,name,note.trim(),reason?'invalid':'waiting',reason,this.now(),this.now());this.event(task.id,reviewer,'verified',`${branch} @ ${sha}: ${note.trim()}${reason?' (not eligible: '+reason+')':''}`);
  })();this.enqueue();this.hub.notify();return this.latest(task.id)!;
 }
 private enqueue(){this.tail=this.tail.catch(()=>{}).then(()=>this.process());}
 flush(){return this.tail;}
 private localParts(now:number,zone:string){const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now).map(p=>[p.type,p.value]));return {day:`${parts.year}-${parts.month}-${parts.day}`,time:`${parts.hour}:${parts.minute}`};}
 private async process(forceProject?:string){
  const windows=new Set<string>();
  for(const row of this.rows()){
   if(row.state!=='waiting'&&row.state!=='mirror-ready')continue;let task:Task;try{task=this.task(row.task_id);}catch{this.change(row,'invalid','task was deleted');continue;}
   if(this.store.archivedProject(task.project))continue;
   const code=this.code(task.id);if(code?.dismissed)continue;
   const main=this.head(task.project,'main');if(!main){this.notHosted(task,'auto');this.change(row,'not-hosted','code not hosted on the hub; seed main to enable integration');continue;}
   if(code?.branch!==row.branch){this.change(row,'invalid','declared branch changed; fresh verification required');continue;}
   if(row.reviewer!=='human'){const reviewer=this.store.agentById(row.reviewer);try{if(!reviewer)throw Error();this.requireReviewer(reviewer,task);}catch{this.change(row,'invalid','reviewer grant is unavailable; fresh verification required');continue;}}
   const head=this.head(task.project,row.branch);if(head!==row.sha){this.change(row,'invalid',head?'sha moved; fresh verification required':'branch missing on the hub; push and verify again');this.event(task.id,'auto','verification-void',head?'sha moved':'branch missing');continue;}
   if(this.store.projectMirror(task.project)){
    if(row.state!=='mirror-ready')this.change(row,'mirror-ready','Reviewed, ready for your MR');
    continue;
   }
   if(row.state==='mirror-ready'){this.change(row,'waiting','');continue;}
   if(!this.isClosed(task))continue;const config=this.settings(task.project);if(!config.enabled)continue;
   if(config.window&&forceProject!==task.project){const local=this.localParts(this.now(),config.timeZone),saved:any=this.store.db.query('SELECT last_window_day FROM integration_settings WHERE project=?').get(task.project);if(local.time!==config.window||(saved?.last_window_day===local.day&&!windows.has(task.project)))continue;windows.add(task.project);this.store.db.query('UPDATE integration_settings SET last_window_day=? WHERE project=?').run(local.day,task.project);}
   if(main===row.sha){this.change(row,'integrated','already on canonical main');continue;}
   try{
    const result=await integrate(this.hub.dataDir,this.store,task.project,row.branch,main,`auto: ${row.reviewer_name}`,{expectedSha:row.sha,readMainUnderLock:true,guard:()=>{
      if(this.code(task.id)?.dismissed)throw Error('code was dismissed by the human');
      const current=this.latest(task.id);if(current?.id!==row.id||current.state!=='waiting'||this.code(task.id)?.branch!==row.branch)throw Error('verification was replaced; fresh verification required');
      const live=this.task(task.id);if(!this.isClosed(live))throw Error('task is no longer complete');const liveConfig=this.settings(task.project);if(!liveConfig.enabled)throw Error('automatic integration is off');if(liveConfig.window!==config.window||liveConfig.timeZone!==config.timeZone)throw Error('integration schedule changed');
      if(row.reviewer!=='human'){const a=this.store.agentById(row.reviewer);if(!a)throw Error('reviewer grant unavailable');this.requireReviewer(a,live);}
      const refusal=diskPolicy('push',this.storage());
      if(this.code(task.id)?.dismissed)throw Error('code was dismissed by the human');
      return refusal;
    }});
    this.change(row,'integrated','');this.store.db.query("UPDATE task_code SET reason='' WHERE task_id=?").run(task.id);this.store.db.query('DELETE FROM integration_alerts WHERE project=?').run(task.project);this.event(task.id,`auto: ${row.reviewer_name}`,'auto-integrated',`${row.branch}: ${result.fromSha} → ${result.toSha}`);
   }catch(e){const error=(e as Error).message;if(this.latest(task.id)?.id!==row.id||this.latest(task.id)?.state==='integrated')continue;if(this.head(task.project,'main')===row.sha){this.change(row,'integrated','already on canonical main');continue;}if(error==='code was dismissed by the human'||error==='task is no longer complete'||error==='automatic integration is off'||error==='integration schedule changed'||error==='Mirror main can only be updated with fleet mirror sync')continue;if(error.includes('reviewer')||error.includes('own task')||error.includes('verification was replaced')){this.change(row,'invalid',error);continue;}if(error.includes('non-fast-forward')||error.includes('main changed')){this.change(row,'invalid','not fast-forward; main moved, rebase and obtain fresh verification');this.event(task.id,'auto','verification-void',error);const author=this.author(task);if(author&&this.store.agentById(author))this.hub.humanDm(author,`main moved: rebase your branch onto hub main and push again under a new branch name, then request fresh verification (force pushes are refused).\n${task.key} (${task.project}) · ${row.branch}`);}
    else if(error.includes('sha moved')||error.includes('no such branch')){this.change(row,'invalid',error);this.event(task.id,'auto','verification-void',error);}
    else{this.change(row,'blocked',error);this.event(task.id,'auto','integration-blocked',error);}
   }
  }
  this.hub.notify();
 }
 async onPush(project:string){if(!diskPolicy('push',this.storage()))this.store.db.query('DELETE FROM integration_alerts WHERE project=?').run(project);for(const row of this.rows()){const task=this.store.getTask(row.task_id);if(task?.project!==project||!['waiting','blocked','mirror-ready'].includes(row.state))continue;if(this.head(project,row.branch)!==row.sha){this.change(row,'invalid','sha moved; fresh verification required');this.event(task.id,'auto','verification-void','sha moved');}}this.hub.notify();}
 recordPushRefusal(project:string,reason:string){const old:any=this.store.db.query('SELECT reason FROM integration_alerts WHERE project=?').get(project);if(old?.reason===reason)return;this.store.db.query('INSERT INTO integration_alerts VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET reason=excluded.reason,created_at=excluded.created_at').run(project,reason,this.now());this.hub.notify();}
 async retry(project:string){this.settings(project);const refused=diskPolicy('push',this.storage());if(refused){this.recordPushRefusal(project,refused);return;}this.store.db.query('DELETE FROM integration_alerts WHERE project=?').run(project);for(const r of this.rows())if(this.store.getTask(r.task_id)?.project===project&&r.state==='blocked')this.change(r,'waiting','');this.tail=this.tail.catch(()=>{}).then(()=>this.process(project));await this.tail;}
 async tick(){this.enqueue();await this.tail;}
 start(){if(this.timer)return;void this.tick().catch(()=>{});this.timer=setInterval(()=>{void this.tick().catch(()=>{});},30000);this.timer.unref();}
 stop(){if(this.timer)clearInterval(this.timer);this.timer=undefined;}
 /** Human voice read: unlike view(), this never invalidates verification or emits notices. */
 snapshot(workspace:string){
  const tasks=this.store.listTasks().filter(t=>this.store.projectWorkspace(t.project)===workspace);
  const pending=tasks.flatMap(task=>{const code=this.code(task.id),row=this.latest(task.id);return !code||code.dismissed||!this.head(task.project,'main')||row?.state==='integrated'?[]:[{taskId:task.id,key:task.key,project:task.project,branch:code.branch,sha:row?.sha??null,reviewer:row?.reviewer_name??null,state:row?.state??'unverified',reason:row?.reason||code.reason||'awaiting independent verification'}];}).slice(0,40);
  const alerts=(this.store.db.query('SELECT project,reason,created_at AS createdAt FROM integration_alerts').all() as any[]).filter(a=>this.store.projectWorkspace(a.project)===workspace).slice(0,20);
  const projects=this.store.listProjects().filter(p=>p.workspaceId===workspace).slice(0,20).map(p=>({...this.settings(p.name),mainSha:this.head(p.name,'main')}));
  const reviewers=this.reviewers(workspace).map(id=>({id,name:this.store.agentById(id)?.name??'removed'}));
  return {projects,reviewers,pending,alerts};
 }
 async view(workspace?:string){const key=workspace??'';const running=this.views.get(key);if(running)return running;let run:Promise<any>;run=this.buildView(workspace).finally(()=>{if(this.views.get(key)===run)this.views.delete(key);});this.views.set(key,run);return run;}
 private views=new Map<string,Promise<any>>();
 private async buildView(workspace?:string){const pending:any[]=[],unhosted:any[]=[],dismissed:any[]=[],commits=new Map<string,Set<string>>(),tips=new Map<string,Map<string,string>|null>();const tip=async(project:string,branch:string):Promise<string|null|undefined>=>{let t=tips.get(project);if(t===undefined){try{t=await this.heads(project);}catch{t=null;}tips.set(project,t);}return t===null?undefined:(t.get(branch)??null);};
  for(const task of this.store.listTasks()){if(this.store.archivedProject(task.project))continue;if(workspace&&this.store.projectWorkspace(task.project)!==workspace)continue;const code=this.code(task.id),row=this.latest(task.id);if(!code||row?.state==='integrated')continue;
   const mirror=this.store.projectMirror(task.project);
   const base={taskId:task.id,key:task.key,project:task.project,workspaceId:this.store.projectWorkspace(task.project),branch:code.branch,updatedAt:code.updated_at,mirror:!!mirror};
   if(code.dismissed){dismissed.push({...base,reason:'code marked not hub-hosted by the human',verified:false,state:'dismissed'});continue;}
   const seeded=await tip(task.project,'main');
   if(seeded===null){unhosted.push({...base,reason:'code not hosted on the hub; seed main to enable integration',nextStep:this.seedNextStep(task.project),verified:false,state:'not-hosted'});continue;}
   const actualHead=await tip(task.project,code.branch);if(actualHead!==undefined&&row&&['waiting','blocked','mirror-ready'].includes(row.state)&&(actualHead!==row.sha||code.branch!==row.branch)){this.change(row,'invalid',actualHead?'sha moved; fresh verification required':'branch missing on the hub; push and verify again');this.event(task.id,'auto','verification-void',row.reason);this.hub.notify();}
   const config=this.settings(task.project,!!(await tip(task.project,'main'))),verified=!!row&&['waiting','blocked','mirror-ready'].includes(row.state),head=await tip(task.project,code.branch);
   let reason=(row?.state==='not-hosted'?'awaiting independent verification after main was seeded':row?.reason)||(code.reason?.startsWith('code not hosted')?'':code.reason)||(!row?'awaiting independent verification':!this.isClosed(task)?'awaiting evidence-backed completion':!config.enabled?'automatic integration is off':config.window?'waiting for '+config.window+' '+config.timeZone:'queued');if(head===undefined)reason='branch status unavailable; retrying on the next refresh';else if(!head)reason='branch missing on the hub; push and verify again';
   if(verified&&row&&!mirror){const main=await tip(task.project,'main');if(main)try{const ids=(await gitRun(this.repo(task.project),'rev-list',row.sha,'^'+main)).split('\n').filter(Boolean),set=commits.get(task.project)??new Set<string>();ids.forEach(id=>set.add(id));commits.set(task.project,set);}catch{}}
   pending.push({...base,sha:row?.sha??null,reviewer:row?.reviewer_name??null,verified,state:row?.state??'unverified',reason,updatedAt:row?.updated_at??code.updated_at});
  }
  const alerts=(this.store.db.query('SELECT project,reason,created_at AS createdAt FROM integration_alerts').all() as any[]).filter(a=>!workspace||this.store.projectWorkspace(a.project)===workspace).map(a=>({...a,workspaceId:this.store.projectWorkspace(a.project)}));
  const projects=await Promise.all(this.store.listProjects().filter(p=>!workspace||p.workspaceId===workspace).map(async p=>({...this.settings(p.name,!!(await tip(p.name,'main'))),workspaceId:p.workspaceId,seeded:!!(await tip(p.name,'main')),behind:commits.get(p.name)?.size??0,mirror:this.store.projectMirror(p.name),main:await tip(p.name,'main')})));
  const notificationCandidates=[...pending.map(p=>({id:'integration:'+p.taskId+':'+p.updatedAt+':'+p.state,kind:'integration',title:p.verified?'Verified branch waiting':'Code needs attention',body:p.key+' · '+p.reason,hash:'#/code',workspaceId:p.workspaceId})),...alerts.map(a=>({id:'integration-disk:'+a.project+':'+a.createdAt,kind:'integration',title:'Hub code write paused',body:a.project+' · '+a.reason,hash:'#/code',workspaceId:a.workspaceId}))];
  return {pending,unhosted,dismissed,alerts,projects,notificationCandidates,reviewers:workspace?this.reviewers(workspace):this.store.listWorkspaces().map(w=>({workspaceId:w.id,agents:this.reviewers(w.id)})),summary:{waiting:pending.length+alerts.length,actionable:pending.filter(p=>p.verified).length+alerts.length,informational:unhosted.length+pending.filter(p=>!p.verified).length,dismissed:dismissed.length,verified:pending.filter(p=>p.verified).length,behind:[...commits.values()].reduce((n,s)=>n+s.size,0)},timeZone:this.zone};
 }
}
