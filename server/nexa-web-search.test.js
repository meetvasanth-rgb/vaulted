'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createWebSearch,createWebToolSession,sourceLink}=require('./nexa-web-search');
const accountId='a'.repeat(64),valid=async()=>true;
const evidence={status:'completed',output:[{type:'web_search_call',status:'completed'},{type:'message',content:[{type:'output_text',text:'A verified current answer.',annotations:[{type:'url_citation',url:'https://example.com/current',title:'Source'}]}]}]};
function setup(extra={}){const calls=[];const search=createWebSearch({apiKey:'private-openai-key',rateLimited:async()=>false,fetchImpl:async(url,options)=>{calls.push({url,...options});return Response.json(evidence);},...extra});return {calls,search,args:{accountId,valid,query:'Current Chennai weather'}};}
const tick=()=>new Promise(r=>setImmediate(r));
test('only a minimal public query is sent, with forced web search and no retained response',async()=>{
 const h=setup(),result=await h.search({...h.args,memory:'PRIVATE MEMORY',sessionToken:'PRIVATE TOKEN',audio:'PRIVATE AUDIO'});assert.equal(result.status,'verified');assert.equal(result.sources[0].url,'https://example.com/current');
 const body=JSON.parse(h.calls[0].body);assert.equal(body.input,h.args.query);assert.equal(body.store,false);assert.deepEqual(body.tool_choice,{type:'web_search'});assert.equal(body.tools[0].external_web_access,true);assert.ok(!h.calls[0].body.includes('PRIVATE'));assert.ok(!JSON.stringify(result).includes('private-openai-key'));
});
test('missing key, invalid account, query size, revoked access and burst limits never call OpenAI',async()=>{
 for(const [options,args] of [[{apiKey:''},{}],[{},{accountId:'bad'}],[{},{query:'x'.repeat(501)}],[{},{query:''}],[{},{valid:async()=>false}],[{rateLimited:async()=>true},{}]]){const h=setup(options);assert.equal((await h.search({...h.args,...args})).status,'unavailable');assert.equal(h.calls.length,0);}
});
test('results without a completed search, citations or complete output are not presented as verified',async()=>{
 for(const changed of [{status:'incomplete',output:evidence.output},{status:'completed',output:[evidence.output[1]]},{status:'completed',output:[evidence.output[0],{type:'message',content:[{type:'output_text',text:'Unsupported answer'}]}]}]){const h=setup({fetchImpl:async()=>Response.json(changed)});assert.equal((await h.search(h.args)).status,'unavailable');}
});
test('provider failures never expose upstream bodies, keys or stack traces',async()=>{
 for(const fetchImpl of [async()=>new Response('SECRET UPSTREAM ERROR',{status:401}),async()=>{throw Error('SECRET UPSTREAM ERROR');},async()=>new Response('not json')]){const h=setup({fetchImpl});const result=await h.search(h.args);assert.equal(result.status,'unavailable');assert.ok(!JSON.stringify(result).includes('SECRET'));}
});
test('authorization is checked again after retrieval and before returning current data',async()=>{const h=setup();let checks=0;const result=await h.search({...h.args,valid:async()=>++checks===1});assert.equal(result.status,'unavailable');assert.equal(h.calls.length,1);});
test('an account cannot overlap searches; ending cancels in-flight fetches and releases capacity',async()=>{
 let start;const begun=new Promise(r=>start=r);const h=setup({fetchImpl:async(url,{signal})=>{start();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));}});const controller=new AbortController();const first=h.search({...h.args,signal:controller.signal});await begun;assert.equal((await h.search(h.args)).status,'unavailable');controller.abort();assert.equal((await first).status,'unavailable');
});
test('bounded request timeout returns an honest unavailable result',async()=>{let started;const begun=new Promise(r=>started=r);const h=setup({timeoutMs:10,fetchImpl:async(url,{signal})=>{started();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('timeout')),{once:true}));}});const pending=h.search(h.args);await begun;const keepAlive=setTimeout(()=>{},50);assert.equal((await pending).status,'unavailable');clearTimeout(keepAlive);});
test('oversized results are discarded',async()=>{const h=setup({fetchImpl:async()=>new Response('x'.repeat(256*1024+1))});assert.equal((await h.search(h.args)).status,'unavailable');});
test('source links reject executable URLs, credentials and local destinations',()=>{for(const url of ['javascript:alert(1)','file:///private/key','https://name:password@example.com/','http://127.0.0.1/a','http://localhost/','http://192.168.1.1/'])assert.equal(sourceLink(url),null);});
function toolCall(id='call_1',name='nexa_web_search',query='Chennai weather'){return {type:'client_tool_call',client_tool_call:{tool_name:name,tool_call_id:id,parameters:{query}}};}
test('provider tool calls produce a matching result once; tool internals stay out of client events',async()=>{
 const sent=[],queries=[],tools=createWebToolSession({accountId,valid,send:m=>sent.push(m),search:async args=>{queries.push(args);return {status:'verified',answer:'Current weather',sources:[{url:'https://example.com/current'}]};}});
 assert.equal(tools.handle(toolCall()),true);tools.handle(toolCall());await tick();assert.equal(queries.length,1);assert.equal(queries[0].accountId,accountId);assert.equal(sent[0].tool_call_id,'call_1');assert.equal(sent[0].is_error,false);assert.equal(tools.handle({type:'audio'}),false);
 const audio={type:'audio',audio_event:{audio_base_64:'AAAA'}};assert.deepEqual(tools.decorate(audio),audio);
 const reply=tools.decorate({type:'agent_response',agent_response_event:{agent_response:'இப்போ Chennai-ல...'}});assert.match(reply.agent_response_event.agent_response,/\[example.com\]\(https:\/\/example.com\/current\)/);
 tools.decorate({type:'user_transcript'});assert.equal(tools.decorate({type:'agent_response',agent_response_event:{agent_response:'Next turn'}}).agent_response_event.agent_response,'Next turn');tools.close();
});
test('unknown tools, bad queries and concurrent calls fail without launching extra searches',async()=>{
 let finish,calls=0;const sent=[],tools=createWebToolSession({accountId,valid,send:m=>sent.push(m),search:()=>{calls++;return new Promise(r=>finish=r);}});
 tools.handle(toolCall('bad','read_private_chats'));tools.handle(toolCall('long','nexa_web_search','x'.repeat(501)));assert.equal(calls,0);assert.equal(sent.length,2);
 tools.handle(toolCall('one'));await tick();tools.handle(toolCall('two'));assert.equal(calls,1);finish({status:'unavailable'});await tick();assert.equal(sent.length,4);assert.ok(sent.every(m=>m.is_error));tools.close();
});
test('no late tool result or citation is emitted after the voice session ends',async()=>{
 let finish,signal;const sent=[],tools=createWebToolSession({accountId,valid,send:m=>sent.push(m),search:args=>{signal=args.signal;return new Promise(r=>finish=r);}});tools.handle(toolCall());await tick();tools.close();assert.equal(signal.aborted,true);finish({status:'verified',answer:'Late',sources:[{url:'https://example.com/'}]});await tick();assert.equal(sent.length,0);
});
