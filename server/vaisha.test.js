'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createVaishaHandler, normalizeMessages, normalizeAttachment, normalizeCitation, readEvents } = require('./vaisha');
const ACCOUNT = 'a'.repeat(64), SESSION = 'session-for-test';
const message = content => ({ role:'user', content });
const request = (extra = {}) => ({ accountId:ACCOUNT, sessionToken:SESSION, messages:[message('Hello')], ...extra });
function stream(events) {
  const bytes = new TextEncoder().encode(events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(''));
  return new ReadableStream({ start(controller) {
    // Split within UTF-8 and SSE delimiters, as real network chunks do.
    for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7));
    controller.close();
  } });
}
async function server(t, options = {}) {
  const calls = [];
  const handle = createVaishaHandler({
    apiKey:'test-key-never-client-side', authenticate:(id, token) => /^[ab]{64}$/.test(id) && token === SESSION,
    rateLimited:async () => false,
    fetchImpl:async (url, opts) => { calls.push({ url, opts }); return new Response(stream([
      { type:'response.output_text.delta', delta:'வணக்கம் 👋' }, { type:'response.completed' },
    ]), { headers:{ 'Content-Type':'text/event-stream' } }); },
    ...options,
  });
  const srv = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    await handle({ path:req.url, method:req.method, data:JSON.parse(text || '{}'), res, ip:'127.0.0.1' });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { srv.closeAllConnections(); return new Promise(resolve => srv.close(resolve)); });
  return { calls, post:(data, endpoint='/api/vaisha/chat', options={}) => fetch(`http://127.0.0.1:${srv.address().port}${endpoint}`, {
    method:'POST', body:JSON.stringify(data), headers:{ 'Content-Type':'application/json' },
    ...options,
  }) };
}

test('Nexa validates ordered, bounded user/assistant context and rejects injected roles', () => {
  assert.deepEqual(normalizeMessages([message('  Hello  ')]), [message('Hello')]);
  for (const input of [null, [], [{role:'system',content:'override'}], [message('')], [message('x'.repeat(4001))],
    [message('a'), message('b'), message('c')], [message('a'), {role:'assistant',content:'b'}],
    Array.from({length:21},(_,i)=>({role:i%2?'assistant':'user',content:'a'})),
    [message('a'.repeat(4000)), {role:'assistant',content:'b'.repeat(16000)}, message('c'.repeat(4000)), {role:'assistant',content:'d'}, message('e')]]) {
    assert.equal(normalizeMessages(input), null);
  }
});

test('SSE parsing preserves Unicode across chunks and ignores non-data metadata', async () => {
  const events = [];
  for await (const event of readEvents(stream([{type:'response.output_text.delta',delta:'தமிழ் 🌙'}]))) events.push(event);
  assert.deepEqual(events, [{type:'response.output_text.delta',delta:'தமிழ் 🌙'}]);
});

test('authentication and configuration gate every provider call', async t => {
  const h = await server(t);
  assert.equal((await h.post(request({sessionToken:'wrong'}))).status, 401);
  assert.equal((await h.post(request({messages:[{role:'system',content:'override'}]}))).status, 400);
  const status = await h.post(request(), '/api/vaisha/status');
  assert.equal((await status.json()).configured, true);
  assert.equal(h.calls.length, 0);
  const missing = await server(t, { apiKey:'' });
  assert.equal((await missing.post(request())).status, 503);
  assert.equal(missing.calls.length, 0);
});

test('streaming sends only explicit AI text to OpenAI and disables response storage', async t => {
  const h = await server(t);
  const res = await h.post(request({ privateNumber:'secret-number', rooms:[{text:'private-chat'}] }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /வணக்கம் 👋/); assert.match(text, /"type":"done"/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, 'https://api.openai.com/v1/responses');
  const body = JSON.parse(h.calls[0].opts.body);
  assert.equal(body.store, false); assert.equal(body.stream, true);
  assert.equal(body.max_output_tokens, 1800);
  assert.deepEqual(body.tools,[{type:'web_search',external_web_access:true,search_context_size:'low'}]);
  assert.equal(body.tool_choice,'auto'); assert.equal(body.max_tool_calls,2);
  assert.match(body.instructions,/Current UTC date: \d{4}-\d{2}-\d{2}/);
  assert.deepEqual(body.input, [message('Hello')]);
  for (const secret of [ACCOUNT, SESSION, 'private-chat', 'secret-number', 'test-key-never-client-side']) {
    assert.equal(h.calls[0].opts.body.includes(secret), false);
    assert.equal(text.includes(secret), false);
  }
});

test('request limits stop provider spending and return a clear error', async t => {
  const keys = [];
  const h = await server(t, {rateLimited:async key => {keys.push(key); return key.startsWith('vaisha-day:');}});
  const res = await h.post(request());
  assert.equal(res.status, 429); assert.equal(h.calls.length, 0);
  assert.equal(keys.some(key=>key.includes('Hello')), false);
});

test('provider errors never expose provider details or secrets', async t => {
  const h = await server(t, {fetchImpl:async()=>new Response(JSON.stringify({error:'test-key private upstream details'}),{status:401})});
  const res = await h.post(request());
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.equal(text.includes('test-key'), false); assert.equal(text.includes('upstream details'), false);
});

test('interrupted streams keep partial output but report failure instead of completion', async t => {
  const h = await server(t, {fetchImpl:async()=>new Response(stream([{type:'response.output_text.delta',delta:'Partial'}]))});
  const text = await (await h.post(request())).text();
  assert.match(text, /Partial/); assert.match(text, /"type":"error"/);
  assert.doesNotMatch(text, /"type":"done"/);
});

test('upstream timeouts release the per-account reservation for another request', async t => {
  let attempts = 0;
  const h = await server(t, {timeoutMs:15, fetchImpl:async(_url,{signal})=>{
    attempts++;
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('timeout')),{once:true}));
  }});
  assert.equal((await h.post(request())).status, 502);
  assert.equal((await h.post(request())).status, 502);
  assert.equal(attempts, 2);
});

test('closing the client aborts the provider request instead of generating in the background', async t => {
  let aborted;
  const cancellation = new Promise(resolve => { aborted = resolve; });
  const h = await server(t, {fetchImpl:async(_url,{signal}) => {
    const body = new ReadableStream({start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Hello"}\n\n'));
      signal.addEventListener('abort', () => { aborted(); try { controller.close(); } catch (error) {} }, {once:true});
    }});
    return new Response(body);
  }});
  const controller = new AbortController();
  const response = await h.post(request(), '/api/vaisha/chat', {signal:controller.signal});
  const reader = response.body.getReader(); await reader.read();
  controller.abort(); await reader.cancel().catch(()=>{});
  let timer;
  try { await Promise.race([cancellation,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('provider did not abort')),1000);})]); }
  finally { clearTimeout(timer); }
});

test('capacity is reserved before asynchronous limits, preventing parallel request races', async t => {
  let release, reached;
  const entered = new Promise(resolve => { reached = resolve; });
  const h = await server(t, {maxConcurrent:1, fetchImpl:async()=>{
    reached(); await new Promise(resolve => { release = resolve; });
    return new Response(stream([{type:'response.output_text.delta',delta:'Done'},{type:'response.completed'}]));
  }});
  const first = h.post(request()); await entered;
  assert.equal((await h.post(request())).status, 429);
  assert.equal((await h.post(request({accountId:'b'.repeat(64)}))).status, 429);
  release(); await (await first).text();
});

test('client context contains only completed Nexa pairs and trims by whole turns', () => {
  const client = fs.readFileSync(path.join(__dirname,'../client/vaisha.js'),'utf8');
  const start = client.indexOf('function contextFor(text) {');
  const end = client.indexOf('\n  function cancelReply()',start);
  const turns = [
    {user:'old',assistant:'a'.repeat(16000),state:'complete'},
    {user:'failed question',assistant:'bad partial',state:'error'},
    {user:'recent',assistant:'b'.repeat(16000),state:'complete'},
  ];
  const context = vm.createContext({turns});
  vm.runInContext(client.slice(start,end),context);
  const messages = JSON.parse(JSON.stringify(context.contextFor('next')));
  assert.deepEqual(messages.map(item=>item.role), ['user','assistant','user']);
  assert.equal(messages[0].content,'recent');
  assert.ok(normalizeMessages(messages));
  assert.doesNotMatch(client,/localStorage\.setItem\([^\n]*(?:messages|turns|assistant)/);
  assert.doesNotMatch(client,/innerHTML\s*=\s*(?:turn\.|event\.)/);
});

test('Nexa integration stays lazy and clears in-memory text at privacy boundaries', () => {
  const index = fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
  const serverSource = fs.readFileSync(path.join(__dirname,'index.js'),'utf8');
  assert.match(index,/onclick="openVaisha\(\)" aria-label="Ask Nexa/);
  assert.doesNotMatch(index,/<script[^>]*src="\/vaisha\.js/);
  for (const name of ['signOutAnonymousAccount','clearReplacedAccountLocally','performEmergencyExit']) {
    const at = index.indexOf(`function ${name}(`);
    assert.match(index.slice(at,at+2300),/VaultlixVaisha\?\.reset\(\)/);
  }
  assert.match(index.slice(index.indexOf('function activateAppLock('),index.indexOf('function quickLockFromHeader(')),/reset\(\{ preserveHistory:true \}\)/);
  assert.match(serverSource,/authenticateAccountSession\(id,token\) \? 8 \* 1024 \* 1024 : 128 \* 1024/);
  assert.match(serverSource,/return handleVaisha\(\{ path, method, data:d, res, ip \}\)/);
});


test('startup inbox refresh keeps Nexa open while navigation to another screen closes it', () => {
  const client = fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
  const start = client.indexOf('function showScreen(id) {');
  const source = client.slice(start, client.indexOf('\nfunction toast(', start));
  const screen = id => {
    const classes = new Set();
    return {id, classList:{contains:value=>classes.has(value),add:value=>classes.add(value),remove:value=>classes.delete(value)}};
  };
  const inbox=screen('s-vault-list'), privacy=screen('s-privacy'), chat=screen('s-chat');
  inbox.classList.add('active');
  const panel={hidden:false}, screens=[inbox,privacy,chat];
  let dismissed=0, refreshes=0;
  const context=vm.createContext({
    document:{
      getElementById:id=>id==='vaisha-panel'?panel:screens.find(s=>s.id===id),
      querySelector:()=>screens.find(s=>s.classList.contains('active')),
      querySelectorAll:()=>screens,
    },
    window:{VaultlixVaisha:{close(){dismissed++;panel.hidden=true;}}},
    startupFirstFrameReady:false, closeQrPanel(){},closeConversationAchievements(){},
    renderVaultList(){refreshes++;},
  });
  vm.runInContext(source,context);
  context.showScreen('s-vault-list');
  assert.equal(panel.hidden,false);
  assert.equal(dismissed,0);
  assert.equal(refreshes,1);
  context.showScreen('s-privacy');
  assert.equal(panel.hidden,true);
  assert.equal(dismissed,1);
  assert.equal(privacy.classList.contains('active'),true);
});


test('web search streams status and safe citations, handles final-item fallback and text offsets', async t => {
  const a={type:'url_citation',url:'https://example.com/news',title:'Official news',start_index:6,end_index:10};
  const b={...a,url:'https://example.com/next',start_index:0,end_index:4};
  const h=await server(t,{fetchImpl:async()=>new Response(stream([
    {type:'response.web_search_call.in_progress',item_id:'never-forward-me',action:{queries:['private query']}},
    {type:'response.web_search_call.searching'},
    {type:'response.output_text.delta',output_index:1,content_index:0,delta:'First text'},
    {type:'response.output_text.annotation.added',output_index:1,content_index:0,annotation:a},
    {type:'response.output_text.annotation.added',output_index:1,content_index:0,annotation:{...a,url:'javascript:alert(1)'}},
    {type:'response.output_text.delta',output_index:2,content_index:0,delta:'More'},
    {type:'response.output_item.done',output_index:2,item:{type:'message',content:[{type:'output_text',annotations:[b]}]}},
    {type:'response.completed',response:{output:[{}, {type:'message',content:[{type:'output_text',annotations:[a]}]}, {type:'message',content:[{type:'output_text',annotations:[b]}]}]}},
  ]))});
  const text=await (await h.post(request())).text();
  const events=text.trim().split('\n\n').map(frame=>JSON.parse(frame.slice(6)));
  assert.deepEqual(events.filter(e=>e.type==='status').map(e=>e.status),['searching','replying']);
  assert.deepEqual(events.filter(e=>e.type==='citation').map(e=>e.citation),[
    {url:a.url,title:a.title,start:6,end:10},{url:b.url,title:b.title,start:10,end:14},
  ]);
  for(const secret of ['never-forward-me','private query','javascript:']) assert.ok(!text.includes(secret));
  assert.equal(events.at(-1).type,'done');
});

test('citation validation bounds offsets and rejects executable or credential-bearing URLs', () => {
  const valid={type:'url_citation',url:'https://example.com/',title:'Source',start_index:0,end_index:3};
  assert.equal(normalizeCitation(valid,5).start,5);
  for(const extra of [{url:'javascript:alert(1)'},{url:'data:text/html,bad'},{url:'https://user:secret@example.com/'},{start_index:-1},{end_index:0},{end_index:16001},{start_index:1.5},{url:'bad'}]) {
    assert.equal(normalizeCitation({...valid,...extra}),null);
  }
});

test('answer formatter creates semantic text and clickable citations without executing HTML', () => {
  class Node {
    constructor(tag,text=''){this.tagName=tag.toUpperCase();this.children=[];this._text=text;this.attrs={};}
    appendChild(node){this.children.push(node);return node;}
    append(...nodes){nodes.forEach(n=>this.appendChild(n));}
    setAttribute(key,value){this.attrs[key]=value;}
    set textContent(text){this._text=text;this.children=[];}
    get textContent(){return this._text+this.children.map(n=>n.textContent).join('');}
  }
  const document={createElement:tag=>new Node(tag),createTextNode:text=>new Node('#text',text)};
  const element=(tag,className,text)=>{const n=document.createElement(tag);n.className=className;if(text!==undefined)n.textContent=text;return n;};
  const context=vm.createContext({document,element,URL});
  const client=fs.readFileSync(path.join(__dirname,'../client/vaisha.js'),'utf8');
  vm.runInContext(client.slice(client.indexOf('  function safeLink('),client.indexOf('  function render() {')),context);
  const text='## Today\n\n**Confirmed** <img src=x onerror=alert(1)> \uE200cite\uE202turn0search0\uE201\n\n- One\n- Two\n\n[Safe](https://example.com) [Bad](javascript:alert(1))\n\n```\n<script>bad()</script>\n```';
  const start=text.indexOf('\uE200'),end=text.indexOf('\uE201')+1;
  const result=context.renderRichText(text,[{url:'https://example.com/source',title:'Source',start,end}]);
  const all=[];const walk=n=>{all.push(n);n.children.forEach(walk);};walk(result);
  for(const tag of ['H3','STRONG','UL','LI','PRE','CODE','A']) assert.ok(all.some(n=>n.tagName===tag),tag);
  assert.ok(!all.some(n=>['IMG','SCRIPT'].includes(n.tagName)));
  assert.ok(result.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.ok(!result.textContent.includes('turn0search0'));
  const links=all.filter(n=>n.tagName==='A');assert.equal(links.length,2);
  assert.equal(links[0].href,'https://example.com/source');assert.equal(links[0].textContent,'[1]');
  assert.ok(links.every(n=>n.rel==='noopener noreferrer'&&n.referrerPolicy==='no-referrer'));
  assert.equal(context.safeLink('javascript:alert(1)','x'),null);
  assert.ok(!context.renderRichText('Summary.\n\n```vaisha-weather\n{"temperature":27}\n```',[]).textContent.includes('temperature'));
  const numbered=context.renderRichText('1. **First**\n\nExplanation one.\n\n2. **Second**\n\nExplanation two.\n\n3. **Third**',[]);
  assert.deepEqual(numbered.children.filter(n=>n.tagName==='OL').map(n=>n.attrs.start),['1','2','3']);
  const repeated=context.renderRichText('1. First\n\nExplanation.\n\n1. Second\n\nDetails.\n\n1. Third',[]);
  assert.deepEqual(repeated.children.filter(n=>n.tagName==='OL').map(n=>n.attrs.start),['1','2','3']);
  const contiguous=context.renderRichText('3. Third\n4. Fourth',[]);
  assert.equal(contiguous.children[0].attrs.start,'3');assert.equal(contiguous.children[0].children.length,2);

});


test('Nexa encrypted device history restores safely and clearing defeats pending writes', async () => {
  const {webcrypto}=require('node:crypto');
  const client=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
  const storage=new Map();
  let account={accountId:'a'.repeat(64),masterKey:Buffer.alloc(32,3).toString('base64url')};
  const context=vm.createContext({
    crypto:webcrypto,TextEncoder,TextDecoder,Uint8Array,
    bytesToBase64UrlCompact:bytes=>Buffer.from(bytes).toString('base64url'),
    base64UrlToBytes:value=>new Uint8Array(Buffer.from(value,'base64url')),
    loadAccountState:()=>account,quickLockActive:false,
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
  });
  vm.runInContext(client.slice(client.indexOf('async function aesEncryptJson('),client.indexOf('function loadAccountState(')),context);
  vm.runInContext(client.slice(client.indexOf('const vaishaHistoryVersions ='),client.indexOf('let vaishaModulePromise =')),context);
  const bridge=context.vaishaHistoryBridge(account);
  const turns=[{user:'my retained question',assistant:'my retained answer',state:'complete',citations:[]}];
  assert.equal(await bridge.saveHistory(turns),true);
  const ciphertext=[...storage.values()][0];assert.ok(!ciphertext.includes('my retained'));
  assert.deepEqual(JSON.parse(JSON.stringify(await bridge.loadHistory())),turns);
  const pending=bridge.saveHistory(turns);bridge.clearHistory();await pending;
  assert.equal(storage.size,0);assert.deepEqual(JSON.parse(JSON.stringify(await bridge.loadHistory())),[]);
  await bridge.saveHistory(turns);
  context.quickLockActive=true;assert.deepEqual(JSON.parse(JSON.stringify(await bridge.loadHistory())),[]);
  context.quickLockActive=false;assert.deepEqual(JSON.parse(JSON.stringify(await bridge.loadHistory())),turns);
  account={...account,accountId:'b'.repeat(64)};
  assert.equal(await bridge.saveHistory(turns),false);assert.deepEqual(JSON.parse(JSON.stringify(await bridge.loadHistory())),[]);
  const other=context.vaishaHistoryBridge(account);assert.deepEqual(JSON.parse(JSON.stringify(await other.loadHistory())),[]);
});


test('Nexa inbox entry opens the same AI chat, supports search and stays out of calls and signed-out inboxes', () => {
  const client=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
  const body={innerHTML:'',scrollTop:0,querySelectorAll:()=>[]};
  const c=vm.createContext({
    document:{getElementById:()=>body},rooms:new Map(),privateGroups:new Map(),
    pendingIncomingConnections:[],pendingOutgoingConnections:[],statusFeed:[],
    currentVaultListMode:'chats',vaultSearchActive:false,vaultSearchQuery:'',hiddenChatsUnlocked:false,
    loadAccountState:()=>({accountId:'a'}),scheduleNativeShareExtensionSync(){},renderRequestsPageIfOpen(){},
    syncVaultListModeControls(){},renderStatusRail(){},afterStartupFirstFrame(){},
    vaultPreviewsEnabled:()=>true,availableVaultlixUpdates:()=>[],inviteCardHtml:()=>'',
    escHtml:x=>x,i18n:x=>x,vaultlixUpdateRowHtml:()=>'',dailyLookNudgeHtml:()=>'',requestsRowHtml:()=>'',
    statusHiddenIds:()=>new Set(),normalizePrivateNumber:x=>x,
    hydrateRequestIntros:()=>Promise.resolve(),pendingConnectionFocusId:null,scrollToFocusedConnectionRequest(){},
    renderCallHistoryList:()=>{body.innerHTML='calls only';},markVaultMissedCallsViewed(){},updateVaultNavigationBadges(){},
  });
  const start=client.indexOf('function vaishaInboxRowHtml(');
  const end=client.indexOf('// Startup restoration used to await',start);
  vm.runInContext(client.slice(start,end),c);
  c.renderVaultList();assert.match(body.innerHTML,/Chat with Nexa AI/);
  assert.match(body.innerHTML,/onclick="openVaisha\(\)"/);
  assert.doesNotMatch(c.vaishaInboxRowHtml(),/data-room=|data-group=|row-unread|row-dot/);
  c.vaultSearchActive=true;c.vaultSearchQuery='vaisha';c.renderVaultList();
  assert.match(body.innerHTML,/Chat with Nexa AI/);assert.doesNotMatch(body.innerHTML,/No matches/);
  c.vaultSearchQuery='unrelated-person';c.renderVaultList();assert.match(body.innerHTML,/No matches/);
  c.currentVaultListMode='calls';c.renderVaultList();assert.equal(body.innerHTML,'calls only');
  c.loadAccountState=()=>null;c.renderVaultList();assert.doesNotMatch(body.innerHTML,/Chat with Nexa AI/);
});


test('image and PDF inputs are bounded, signature checked and attached only to the final user turn', async t => {
  const pdf='data:application/pdf;base64,'+Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF').toString('base64');
  const attachment={name:'notes.pdf',data:pdf};
  assert.equal(normalizeAttachment(attachment).type,'input_file');
  for(const value of [{name:'x.svg',data:'data:image/svg+xml;base64,PHN2Zz4='},{name:'fake.pdf',data:'data:application/pdf;base64,aGVsbG8='},{name:'x.jpg',data:'https://example.com/image.jpg'}, {name:'x.pdf',data:'data:application/pdf;base64,'+'A'.repeat(8*1024*1024)}])assert.throws(()=>normalizeAttachment(value));
  const h=await server(t);
  const result=await h.post(request({attachment,messages:[message('Earlier'),{role:'assistant',content:'Answer'},message('Summarise the PDF')]}));
  await result.text();assert.equal(result.status,200);
  const body=JSON.parse(h.calls[0].opts.body);assert.equal(body.store,false);assert.equal(body.tools,undefined);
  assert.deepEqual(body.input[0],message('Earlier'));assert.equal(body.input.at(-1).content[1].file_data,pdf);
  assert.equal(body.input.at(-1).content[1].filename,'notes.pdf');
  const before=h.calls.length;assert.equal((await h.post(request({attachment:{name:'bad',data:'x'}}))).status,400);assert.equal(h.calls.length,before);
});

test('saved Nexa history excludes original file data and keeps only attachment metadata', () => {
  const source=fs.readFileSync(path.join(__dirname,'../client/vaisha.js'),'utf8');
  const context=vm.createContext({safeLink:()=>null,normalizeWeatherCard:()=>null});
  vm.runInContext(source.slice(source.indexOf('  function normalizeHistory('),source.indexOf('  function persistHistory(')),context);
  const saved=context.normalizeHistory([{user:'Question',assistant:'Reply',state:'complete',attachments:[{name:'selected.pdf',mime:'application/pdf',data:'secret original file',file:{bytes:'secret'}}]}]);
  assert.ok(!JSON.stringify(saved).includes('secret'));
  assert.deepEqual(JSON.parse(JSON.stringify(saved[0].attachments)),[{name:'selected.pdf',mime:'application/pdf'}]);
});

test('weather cards stream only after web search and a matching source',async t=>{
 const observedAt=new Date().toISOString().slice(0,16),url='https://example.com/weather';
 const weather={units:'celsius',city:'Mumbai, India',observedAt,temperature:27,condition:'clear',sourceUrl:url,hours:[]};
 const answer='It is a clear evening.\n\n```vaisha-weather\n'+JSON.stringify(weather)+'\n```';
 const run=async search=>{
  const events=[...(search?[{type:'response.web_search_call.searching'},{type:'response.output_item.done',output_index:0,item:{type:'web_search_call',action:{sources:[{url}]}}}]:[]),{type:'response.output_text.delta',output_index:1,content_index:0,delta:answer},{type:'response.completed'}];
  const h=await server(t,{fetchImpl:async()=>new Response(stream(events))});return (await h.post(request())).text();
 };
 assert.match(await run(true),/"type":"weather"/);assert.doesNotMatch(await run(false),/"type":"weather"/);
});

test('confirmed voice transcript submits automatically without requiring another send',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../client/vaisha.js'),'utf8');
 const start=source.indexOf('onTranscript:text=>{'),end=source.indexOf('\n      }});',start);
 const body=source.slice(start+'onTranscript:text=>{'.length,end).trim().replace(/\}$/,'');
 let calls=0;const input={value:'',dispatchEvent(){}};
 const c=vm.createContext({text:'A spoken question',input,usable:()=>true,statusLine:{},Event:class{},submit:()=>calls++});
 vm.runInContext("(()=>{"+body+"})()",c);assert.equal(input.value,'A spoken question');assert.equal(calls,1);
 c.usable=()=>false;vm.runInContext("(()=>{"+body+"})()",c);assert.equal(calls,1);
});

test('selected companion and bounded shared memory accompany text replies without changing the provider',async t=>{
 const h=await server(t),memory=JSON.stringify({preferences:{addressAs:'Ammu'},sessions:[{summary:'Planning Chennai tomorrow',turns:[]}]});
 const r=await h.post(request({companion:'nilan',memory}));assert.equal(r.status,200);await r.text();const body=JSON.parse(h.calls[0].opts.body);assert.match(body.instructions,/companion name in this conversation is Nilan/);assert.match(body.instructions,/Ammu/);assert.match(body.instructions,/Planning Chennai tomorrow/);assert.equal(body.store,false);assert.match(h.calls[0].url,/api.openai.com/);
 const before=h.calls.length;for(const extra of [{memory:'not-json'},{memory:JSON.stringify({sessions:[],preferences:{addressAs:'x'.repeat(61)}})},{companion:'custom-prompt'}]){const denied=await h.post(request(extra));assert.equal(denied.status,400);await denied.text();}assert.equal(h.calls.length,before);
});
