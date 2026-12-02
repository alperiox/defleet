import {test,expect} from 'bun:test';
import {uiCsp} from '../src/security';
test('only configured voice origins extend main UI connect policy',()=>{
 expect(uiCsp()).toContain("connect-src 'self';");
 expect(uiCsp('nonce','wss://example.livekit.cloud')).toContain("connect-src 'self' wss://example.livekit.cloud https://example.livekit.cloud wss://*.livekit.cloud https://*.livekit.cloud;");
 expect(uiCsp(undefined,'ws://127.0.0.1:7880')).toContain("connect-src 'self' ws://127.0.0.1:7880 http://127.0.0.1:7880;");
 expect(uiCsp(undefined,'https://unrelated.example')).not.toContain('unrelated.example');
 expect(uiCsp('nonce','wss://example.livekit.cloud')).toContain("script-src 'self' 'nonce-nonce'");
});
