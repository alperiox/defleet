// Shared by hub and browser; corrections are suggestions restricted to the current vocabulary.
export const VOICE_LIMITS={maxBytes:12*1024*1024,maxSeconds:120};
export function checkAudioLimits(bytes,seconds){if(!Number.isFinite(bytes)||bytes<=0||bytes>VOICE_LIMITS.maxBytes)throw Error('Audio must be nonempty and at most 12 MiB.');if(!Number.isFinite(seconds)||seconds<=0||seconds>VOICE_LIMITS.maxSeconds)throw Error('Audio must be at most 120 seconds.');}
export function voiceTransition(state,event){if(event==='cancel')return 'idle';if(event==='error')return 'error';return ({'idle:start':'starting','inserted:start':'starting','error:start':'starting','starting:ready':'recording','recording:stop':'transcribing','transcribing:done':'inserted'})[state+':'+event]||state;}
const units={zero:0,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19};
const tens={twenty:20,thirty:30,forty:40,fifty:50,sixty:60,seventy:70,eighty:80,ninety:90};
function spoken(value){let s=value.toLowerCase().replace(/[-_]/g,' ');s=s.replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+(one|two|three|four|five|six|seven|eight|nine))?\b/g,(_,a,b)=>String(tens[a]+(units[b]||0)));s=s.replace(/\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b/g,w=>String(units[w]));return s.replace(/[^a-z0-9]/g,'');}
function distance(a,b){let d=Array.from({length:b.length+1},(_,i)=>i);for(let i=0;i<a.length;i++){const n=[i+1];for(let j=0;j<b.length;j++)n.push(Math.min(n[j]+1,d[j+1]+1,d[j]+(a[i]!==b[j])));d=n;}return d[b.length];}
function phonetic(value){const s=value.replace(/[0-9]/g,''),groups={b:1,f:1,p:1,v:1,c:2,g:2,j:2,k:2,q:2,s:2,x:2,z:2,d:3,t:3,l:4,m:5,n:5,r:6};let result=s[0]||'',last=groups[s[0]];for(const c of s.slice(1)){const x=groups[c]||0;if(x&&x!==last)result+=x;last=x;}return result;}
export function correctVocabulary(text,terms=[]){
 text=String(text);const vocabulary=[...new Set(terms.filter(x=>typeof x==='string'&&x.length<=120))];
 const words=[...text.matchAll(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu)];const corrections=[];
 for(let i=0;i<words.length;i++){
  let hit;
  for(let length=Math.min(6,words.length-i);length>0&&!hit;length--){
   const start=words[i].index,end=words[i+length-1].index+words[i+length-1][0].length,from=text.slice(start,end);
   if(/[,.;!?\n\r]/.test(from))continue;
   const key=spoken(from);if(!key)continue;
   const candidates=vocabulary.map(to=>({to,key:spoken(to)}));
   const scores=candidates.map(c=>({...c,score:distance(key,c.key)})).filter(c=>c.score===0||(key.length>=5&&c.score<=2&&phonetic(key)===phonetic(c.key)&&key.replace(/\D/g,'')===c.key.replace(/\D/g,''))).sort((a,b)=>a.score-b.score);
   const best=scores[0];if(!best)continue;
   if(scores.some(c=>c.to!==best.to&&c.score===best.score))continue; // ambiguous names stay untouched
   if(from===best.to){i+=length-1;hit={unchanged:true};break;}
   hit={from,to:best.to,start,end,length};
  }
  if(hit&&!hit.unchanged){corrections.push({from:hit.from,to:hit.to,start:hit.start,end:hit.end});i+=hit.length-1;}
 }
 let corrected=text;for(const c of corrections.slice().reverse())corrected=corrected.slice(0,c.start)+c.to+corrected.slice(c.end);
 return {text:corrected,originalText:text,corrections};
}
