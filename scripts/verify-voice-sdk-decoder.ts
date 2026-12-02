// Exercise the pinned SDK itself; no Cloud connection, microphone or model.
import {chromium} from 'playwright-core';
import {readFileSync} from 'node:fs';
const sdk=readFileSync('node_modules/livekit-client/dist/livekit-client.esm.mjs','utf8');
const browser=await chromium.launch({channel:'chrome',headless:true});
try{const page=await browser.newPage();await page.route('https://sdk.test/**',route=>route.fulfill({contentType:route.request().url().endsWith('.js')?'application/javascript':'text/html',body:route.request().url().endsWith('.js')?sdk:'<button>Start</button>'}));await page.goto('https://sdk.test/');await page.click('button');
 const result=await page.evaluate(async()=>{
  const {Room,RemoteAudioTrack}=await import('https://sdk.test/sdk.js');const context=new AudioContext();await context.resume();const stream=context.createMediaStreamDestination().stream;
  const track=new RemoteAudioTrack(stream.getAudioTracks()[0],'synthetic-track',{});
  const room=new Room();room.remoteParticipants.set('fixture',{audioTrackPublications:new Map([['fixture',{track}]])});
  const legacy=document.createElement('audio');legacy.muted=true;track.attach(legacy);legacy.muted=true;document.body.append(legacy);await room.startAudio();const legacyMuted=legacy.muted;track.detach(legacy);legacy.remove();
  const owned=document.createElement('audio');owned.muted=true;owned.srcObject=new MediaStream([track.mediaStreamTrack]);document.body.append(owned);await owned.play();await room.startAudio();const ownedMuted=owned.muted;const attached=track.attachedElements.length;owned.pause();owned.srcObject=null;owned.remove();await room.disconnect();await context.close();return{legacyMuted,ownedMuted,attached};
 });if(result.legacyMuted||!result.ownedMuted||result.attached!==0)throw Error(JSON.stringify(result));console.log(JSON.stringify({sdk:'2.23.0',...result,checks:3}));
}finally{await browser.close();}
