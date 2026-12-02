import {spawn} from 'node:child_process';
export interface ReviewedSync {project:string;checkout:string;agent:string;token:string;hubUrl:string;task:string;sha:string;note:string}
/** Pushes only a pinned, clean local main into the reviewer's namespace; never writes hub main directly. */
export async function syncReviewedMain(o:ReviewedSync){
 if(!/^[a-z0-9][a-z0-9._-]{0,60}$/.test(o.project)||!/^[a-z0-9][a-z0-9-]{0,39}$/.test(o.agent)||!/^[a-f0-9]{40}$/.test(o.sha)||!o.task||!o.note?.trim())throw Error('project, reviewer agent, task, reviewed full SHA and review note required');
 const base=new URL(o.hubUrl);base.username='';base.password='';base.search='';base.hash='';base.pathname='/';
 const branch=`${o.agent}/sync-${o.task.replace(/[^A-Za-z0-9._-]/g,'-').slice(0,60)}-${o.sha.slice(0,12)}`;
 const git=(...args:string[])=>new Promise<string>((resolve,reject)=>{const p=spawn('git',['-C',o.checkout,...args],{env:{...process.env,FLEET_TOKEN:o.token,GIT_TERMINAL_PROMPT:'0'},stdio:['ignore','pipe','pipe']});let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.on('error',reject);p.on('close',code=>code?reject(Error(err.trim()||'git failed')):resolve(out.trim()));});
 if(await git('status','--porcelain'))throw Error('reviewer checkout is dirty; commit or preserve work before sync');
 if(await git('rev-parse','--verify','refs/heads/main^{commit}')!==o.sha)throw Error('local main differs from the reviewed SHA; review it again');
 const body={project:o.project,task:o.task,branch,sha:o.sha,note:o.note};
 const request=async(dryRun:boolean)=>{const response=await fetch(new URL('/agent/sync',base),{method:'POST',headers:{Authorization:'Bearer '+o.token,'content-type':'application/json'},body:JSON.stringify({...body,dryRun})});const result=await response.json() as any;if(!response.ok)throw Error(result.error||'reviewer sync refused');return result;};
 await request(true);
 const remote=new URL(`/git/${o.project}.git`,base).toString();
 await git('-c','credential.helper=','-c','credential.helper=!f() { printf "%s\\n" "username=agent" "password=$FLEET_TOKEN"; }; f','push',remote,`refs/heads/main:refs/heads/${branch}`);
 if(await git('rev-parse','refs/heads/main')!==o.sha)throw Error('local main moved during sync; fresh review required');
 return {branch,sha:o.sha,verification:await request(false)};
}
