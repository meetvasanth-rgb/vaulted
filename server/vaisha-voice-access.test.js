'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {VoiceAccessStore,createVoiceAccessHandler,codeHash,VOICE_ACCESS_SCHEMA}=require('./vaisha-voice-access');
const accountId='a'.repeat(64),otherId='b'.repeat(64),validCode='VAISHA-ABCD-EFGH-JKLM-NPQR';
function fixture(overrides={}){
  const calls=[];
  const store={hasAccess:async id=>{calls.push(['access',id]);return false;},redeem:async(...args)=>{calls.push(['redeem',...args]);return true;},create:async options=>{calls.push(['create',options]);return {code:validCode};},list:async()=>[],revoke:async()=>true,...overrides.store};
  const handler=createVoiceAccessHandler({store,authenticate:(id,token)=>token==='token',rateLimited:async()=>false,findAccount:number=>number==='582047'?{accountId}:null,...overrides,store});
  async function request(path,data={},extra={}){
    let status,body,headers;
    const res={writeHead(s,h){status=s;headers=h;},end(value){body=JSON.parse(value);}};
    await handler({path:'/api/vaisha/voice/'+path,method:'POST',data:{accountId,sessionToken:'token',...data},ip:'test',res,...extra});
    assert.equal(headers['Cache-Control'],'no-store');return {status,body};
  }
  return {request,calls};
}
test('voice codes normalize case and separators but reject ambiguous or malformed codes',()=>{
  assert.equal(codeHash(validCode),codeHash(' vaisha abcd efgh jklm npqr '));
  assert.match(codeHash(validCode),/^[a-f0-9]{64}$/);
  for(const code of ['',null,'VAISHA-0000-0000-0000-0000','VAISHA-IIII-IIII-IIII-IIII',validCode+'A','x'.repeat(100)])assert.equal(codeHash(code),null);
});
test('voice access and redemption require the account session; body cannot enable admin mode',async()=>{
  const h=fixture();assert.equal((await h.request('access',{sessionToken:'bad'})).status,401);
  assert.equal((await h.request('redeem',{sessionToken:'bad',code:validCode,admin:true})).status,401);
  assert.equal(h.calls.length,0);
  const result=await h.request('access');assert.equal(result.body.allowed,false);assert.deepEqual(h.calls,[['access',accountId]]);
});
test('redemption sends only a code hash to storage and uses the authenticated account',async()=>{
  const h=fixture();assert.equal((await h.request('redeem',{code:validCode})).status,200);
  assert.deepEqual(h.calls,[['redeem',accountId,codeHash(validCode)]]);
  assert.ok(!JSON.stringify(h.calls).includes(validCode));
  assert.equal((await h.request('redeem',{code:'bad'})).status,400);assert.equal(h.calls.length,1);
});
test('invalid, expired, consumed or wrong-recipient codes fail without granting voice',async()=>{
  const h=fixture({store:{redeem:async()=>false}});const r=await h.request('redeem',{code:validCode});assert.equal(r.status,400);assert.equal(r.body.allowed,undefined);
});
test('invitation attempts are rate limited before storage redemption',async()=>{
  const h=fixture({rateLimited:async()=>true});assert.equal((await h.request('redeem',{code:validCode})).status,429);assert.equal(h.calls.length,0);
});
test('missing or failing durable storage denies access without internal error details',async()=>{
  const h=fixture({store:{hasAccess:async()=>{throw Error('database-secret');}}});
  const r=await h.request('access');assert.equal(r.status,503);assert.ok(!JSON.stringify(r.body).includes('database-secret'));
  await assert.rejects(()=>new VoiceAccessStore(()=>null).hasAccess(accountId));
});
test('admin can bind codes to a Vaultlix account with a seven-day default expiry',async()=>{
  const h=fixture();const path='/api/admin/vaisha-voice/invites';
  assert.equal((await h.request('',{privateNumber:'58-2047'},{path,admin:true})).status,201);
  assert.deepEqual(h.calls,[['create',{targetAccountId:accountId,expiryHours:168}]]);
  assert.equal((await h.request('',{privateNumber:'999999'},{path,admin:true})).status,404);
  assert.equal((await h.request('',{expiryHours:0},{path,admin:true})).status,400);
  assert.equal((await h.request('',{expiryHours:721},{path,admin:true})).status,400);
});
test('public handler cannot create or revoke invitations through admin-shaped data',async()=>{
  const h=fixture();assert.equal((await h.request('',{admin:true},{path:'/api/admin/vaisha-voice/invites'})).status,404);
  assert.equal(h.calls.length,0);
});
test('admin lists invitations and receives an honest not-found response for revocation',async()=>{
  const h=fixture({store:{revoke:async()=>false}});
  assert.deepEqual((await h.request('',{},{path:'/api/admin/vaisha-voice/invites',method:'GET',admin:true})).body,{invites:[]});
  const r=await h.request('',{id:'12345678-1234-1234-1234-123456789abc'},{path:'/api/admin/vaisha-voice/revoke',admin:true});
  assert.equal(r.status,404);assert.equal(r.body.ok,undefined);
});
function sqlFixture(results){
  const queries=[];let released=false;
  const client={async query(sql,args){queries.push({sql,args});const next=results.shift();if(next instanceof Error)throw next;return next||{rows:[]};},release(){released=true;}};
  return {store:new VoiceAccessStore(()=>({query:client.query,connect:async()=>client}),()=>1000),queries,released:()=>released};
}
test('new code has 80-bit random payload; storage receives a hash, never the displayed code',async()=>{
  const h=sqlFixture([]),a=await h.store.create(),b=await h.store.create();assert.notEqual(a.code,b.code);
  assert.match(a.code,/^NEXA-(?:[A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(h.queries[0].args[1],codeHash(a.code));assert.ok(!JSON.stringify(h.queries).includes(a.code));
  assert.equal(a.expiresAt-a.createdAt,7*86400000);
});
test('redemption locks and conditionally consumes the invite, then grants in one transaction',async()=>{
  const h=sqlFixture([{rows:[]},{rows:[{invite_id:'invite'}]},{rows:[]},{rows:[]}]);
  assert.equal(await h.store.redeem(accountId,codeHash(validCode)),true);
  assert.equal(h.queries[0].sql,'BEGIN');assert.equal(h.queries[3].sql,'COMMIT');assert.equal(h.released(),true);
  const sql=h.queries[1].sql;for(const guard of ['redeemed_by IS NULL','revoked_at IS NULL','expires_at>$3','target_account_id=$1','RETURNING invite_id'])assert.ok(sql.includes(guard));
  assert.deepEqual(h.queries[2].args,[accountId,'invite',1000]);
});
test('a used invitation only permits an idempotent retry with the same still-active grant',async()=>{
  for(const retryAllowed of [true,false]){
    const h=sqlFixture([{rows:[]},{rows:[]},{rows:retryAllowed?[{one:1}]:[]},{rows:[]}]);
    assert.equal(await h.store.redeem(accountId,codeHash(validCode)),retryAllowed);
    assert.match(h.queries[2].sql,/i.redeemed_by=\$1 AND i.revoked_at IS NULL AND g.revoked_at IS NULL/);
    assert.ok(!h.queries.some(q=>q.sql.includes('INSERT INTO vaisha_voice_grants')));
  }
});
test('grant failure rolls back the consumed code and releases the database connection',async()=>{
  const h=sqlFixture([{rows:[]},{rows:[{invite_id:'invite'}]},Error('write failed'),{rows:[]}]);
  await assert.rejects(()=>h.store.redeem(accountId,codeHash(validCode)));assert.equal(h.queries.at(-1).sql,'ROLLBACK');assert.equal(h.released(),true);
});
test('revocation atomically disables only the matching invitation grant, not a newer grant',async()=>{
  const h=sqlFixture([{rows:[]},{rows:[{invite_id:'old'}]},{rows:[]},{rows:[]}]);
  assert.equal(await h.store.revoke('old'),true);assert.equal(h.queries.at(-1).sql,'COMMIT');
  assert.match(h.queries[2].sql,/WHERE invite_id=\$1/);assert.equal(h.queries[2].args[0],'old');
});
test('redeemed access persists beyond unused-code expiry and requires both records unrevoked',async()=>{
  const h=sqlFixture([{rows:[{one:1}]}]);assert.equal(await h.store.hasAccess(otherId),true);
  assert.match(h.queries[0].sql,/g.revoked_at IS NULL AND i.revoked_at IS NULL/);assert.ok(!h.queries[0].sql.includes('expires_at'));
  assert.deepEqual(h.queries[0].args,[otherId]);
});
test('admin list returns status and Vaultlix number, without invitation hashes or raw codes',async()=>{
  const h=sqlFixture([{rows:[{id:'i',created_at:'1',expires_at:'2',redeemed_at:'1',active_account_id:accountId,private_number:'582047',code_hash:'hidden'}]}]);
  assert.deepEqual(await h.store.list(),[{id:'i',createdAt:1,expiresAt:2,privateNumber:'582047',status:'enabled'}]);
  assert.match(VOICE_ACCESS_SCHEMA,/code_hash char\(64\) NOT NULL UNIQUE/);
});


test('Nexa branding preserves previously issued Vaisha invitation codes',()=>{
 assert.equal(codeHash('NEXA-ABCD-EFGH-JKLM-NPQR'),codeHash(validCode));
});
