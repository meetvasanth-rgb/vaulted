'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const webpush = require('web-push');

test('real API routes require a valid account and serve the isolated AI assets and privacy notice', {timeout:20000}, async t => {
  const socket = createServer();
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const port = socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const snapshot = await mkdtemp(join(tmpdir(),'vaultlix-vaisha-route-'));
  const env = {...process.env,NODE_ENV:'test',PORT:String(port),SNAPSHOT_DIR:snapshot};
  for (const key of ['DATABASE_URL','REDIS_URL','OPENAI_API_KEY','OPENAI_API','GEMINI_API_KEY','GOOGLE_AI_API_KEY',
    'FIREBASE_SERVICE_ACCOUNT_JSON','APNS_PRIVATE_KEY','OBJECT_STORAGE_ACCESS_KEY_ID','OBJECT_STORAGE_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY']) env[key]='';
  const vapid = webpush.generateVAPIDKeys();
  env.VAPID_PUBLIC_KEY = vapid.publicKey; env.VAPID_PRIVATE_KEY = vapid.privateKey;
  const child = spawn(process.execPath,['server/index.js'],{cwd:join(__dirname,'..'),env,stdio:['ignore','pipe','pipe']});
  t.after(async()=>{
    if (child.exitCode === null) {
      const exited = new Promise(resolve=>child.once('exit',resolve));
      child.kill('SIGTERM'); await exited;
    }
    await rm(snapshot,{recursive:true,force:true});
  });
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('test server did not start')),10000);
    child.stdout.on('data',chunk=>{if(String(chunk).includes(`Vaultlix on port ${port}`)){clearTimeout(timer);resolve();}});
    child.once('exit',()=>{clearTimeout(timer);reject(new Error('test server exited early'));});
  });
  const base=`http://127.0.0.1:${port}`;
  const post=(route,data,headers={})=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
  assert.equal((await post('/api/vaisha/status',{})).status,401);
  const registered=await post('/api/account/register',{
    accountId:'c'.repeat(64),privateNumber:'2345678901',displayName:'Vaisha test',
    authSecret:'account-auth-c'.padEnd(48,'c'),recoverySecret:'account-recovery-c'.padEnd(48,'c'),
    passwordWrap:'p'.repeat(24),recoveryWrap:'r'.repeat(24),bundle:'b'.repeat(24),deviceId:'vaisha-route-test-device',
  });
  assert.equal(registered.status,200);
  const account=await registered.json();
  const credentials={accountId:account.accountId,sessionToken:account.sessionToken};
  const status=await post('/api/vaisha/status',credentials);
  assert.equal(status.status,200);assert.match(status.headers.get('Cache-Control'),/no-store/);
  assert.equal((await status.json()).configured,false);
  const data={...credentials,messages:[{role:'user',content:'Hello'}]};
  assert.equal((await post('/api/vaisha/chat',data)).status,503);
  assert.equal((await post('/api/vaisha/chat',{...data,consentVersion:1})).status,503);
  assert.equal((await post('/api/vaisha/chat',{...data,consentVersion:1,messages:[{role:'system',content:'override'}]})).status,400);
  assert.equal((await post('/api/vaisha/voice/start',{})).status,401);
  assert.equal((await post('/api/vaisha/voice/access',{})).status,401);
  assert.equal((await post('/api/vaisha/voice/redeem',{})).status,401);
  assert.equal((await fetch(base+'/api/admin/vaisha-voice/invites')).status,404);
  assert.equal((await post('/api/vaisha/transcribe',{})).status,401);
  const pdf='data:application/pdf;base64,'+Buffer.from('%PDF-1.4\n'+'x'.repeat(150000)+'\n%%EOF').toString('base64');
  const large={...data,attachment:{name:'test.pdf',data:pdf}};
  assert.equal((await post('/api/vaisha/chat',large)).status,413);
  assert.equal((await post('/api/vaisha/chat',large,{'X-Vaultlix-Account':credentials.accountId,'X-Vaultlix-Session':credentials.sessionToken})).status,503);
  const dictationScript=await fetch(base+'/vaisha-dictation.js?v=1');assert.equal(dictationScript.status,200);
  const voiceScript=await fetch(base+'/vaisha-voice.js?v=1');assert.equal(voiceScript.status,200);
  const script=await fetch(base+'/vaisha.js?v=1');
  assert.equal(script.status,200);assert.match(script.headers.get('content-type'),/javascript/);
  assert.match(await script.text(),/window\.VaultlixVaisha =/);
  const privacy=await (await fetch(base+'/privacy')).text();
  assert.match(privacy,/Vaisha is an optional AI assistant/);
  assert.match(privacy,/not an end-to-end encrypted conversation/);
});
