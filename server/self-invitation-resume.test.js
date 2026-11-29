'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('client/index.html','utf8');
function extract(name){const re=new RegExp('(?:async )?function '+name+'\\('),start=source.search(re);assert.ok(start>=0);const rest=source.slice(start),end=rest.slice(1).search(/\n(?:async )?function /);return end<0?rest:rest.slice(0,end+1);}
function harness(profile={privateNumber:'33-7585-6378',privateInvitation:true,inviteCode:'oldinvite'}){
 const local=new Map([['target','3375856378'],['invite','oldinvite']]),session=new Map([['pending','old-url'],['vaultlix:qr-handshake','1']]);let opened=0,cleared=0,toasts=0,requests=0;
 const el={classList:{remove(){},add(){opened++}},style:{},removeAttribute(){}};
 const ctx=vm.createContext({localStorage:{getItem:k=>local.get(k)||null,removeItem:k=>local.delete(k)},sessionStorage:{removeItem:k=>session.delete(k)},
 QUICK_CONNECT_TARGET_KEY:'target',PRIVATE_INVITE_TARGET_KEY:'invite',PENDING_QUICK_CONNECT_URL_KEY:'pending',quickConnectHandshakePending:true,
 history:{replaceState(){}},document:{getElementById:()=>el},normalizePrivateNumber:v=>String(v||'').replace(/\D/g,''),loadAccountState:()=>({privateNumber:'3375856378',accountId:'me'}),
 activePublicProfile:null,publicProfileLookup:null,privateVaultRequestInFlight:false,
 fetch:async()=>({ok:true,status:200,json:async()=>({profile})}),privateLookupKey:()=>'',toast:()=>{toasts++},i18n:s=>s,
 showScreen(){},redeemPrivateInvitation:async()=>{requests++;return true},isNativeApp:()=>true,openNativeOnboardingAccount(){},openAccountPanel(){},showAccountTab(){},
 safeProfileImageUri:()=>'',formatPrivateNumber:v=>v,showInviteGetApp(){},roomForPrivateNumber:()=>null,
 api:async()=>({status:400,error:'You cannot use your own invitation.'})});
 vm.runInContext(extract('clearQuickConnectTarget')+'\n'+extract('closePublicProfile')+'\n'+extract('performPublicProfileLookup')+'\n'+extract('openQuickConnectAuthentication')+'\n'+extract('requestPrivateVault'),ctx);
 return {ctx,local,session,opened:()=>opened,toasts:()=>toasts,requests:()=>requests};
}
test('own saved invitation is discarded before opening the sheet after signing back in',async()=>{const h=harness();assert.equal(await h.ctx.performPublicProfileLookup('oldinvite',{},true),false);assert.equal(h.opened(),0);assert.equal(h.toasts(),0);assert.equal(h.local.size,0);assert.equal(h.session.size,0);assert.equal(h.ctx.activePublicProfile,null)});
test('own invitation is checked before redemption even when a sheet was already open',async()=>{const h=harness();h.ctx.activePublicProfile={privateNumber:'3375856378',privateInvitation:true};await h.ctx.requestPrivateVault();assert.equal(h.requests(),0);assert.equal(h.local.size,0);assert.equal(h.ctx.privateVaultRequestInFlight,false)});
test('Not now clears saved invite, deferred URL and handshake so reopening cannot resume it',()=>{const h=harness();h.ctx.closePublicProfile();assert.equal(h.local.size,0);assert.equal(h.session.size,0);assert.equal(h.ctx.quickConnectHandshakePending,false)});
test('authentication handoff preserves a friend invitation until sign-in completes',()=>{const h=harness();h.ctx.activePublicProfile={displayName:'Friend'};h.ctx.openQuickConnectAuthentication('login');assert.equal(h.local.get('invite'),'oldinvite');assert.equal(h.session.get('pending'),'old-url')});
test('a genuine friend invitation still opens the sheet',async()=>{const h=harness({privateNumber:'4275856378',displayName:'Friend',privateInvitation:true});assert.equal(await h.ctx.performPublicProfileLookup('friend',{},true),true);assert.equal(h.opened(),1);assert.equal(h.local.get('invite'),'oldinvite')});
test('expired saved invitation is cleared rather than restored every launch',async()=>{const h=harness();h.ctx.fetch=async()=>({ok:false,status:404,json:async()=>({error:'expired'})});assert.equal(await h.ctx.performPublicProfileLookup('expired',{},true),false);assert.equal(h.local.size,0)});
test('transient lookup failure retains the invite for retry',async()=>{const h=harness();h.ctx.fetch=async()=>({ok:false,status:503,json:async()=>({error:'unavailable'})});assert.equal(await h.ctx.performPublicProfileLookup('friend',{},true),false);assert.equal(h.local.get('invite'),'oldinvite')});
test('server-side self-invite rejection is terminal and does not keep a retry target',async()=>{const h=harness();h.ctx.activePublicProfile={inviteCode:'oldinvite'};h.ctx.normalizeProfileShareCode=v=>v;vm.runInContext(extract('redeemPrivateInvitation'),h.ctx);assert.equal(await h.ctx.redeemPrivateInvitation({accountId:'me'}),true);assert.equal(h.local.size,0);assert.equal(h.ctx.activePublicProfile,null)});
