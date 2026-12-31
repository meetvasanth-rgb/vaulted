'use strict';
// Usage: ELEVENLABS_API_KEY=... agent IDs in env node scripts/configure-nexa-web-search.cjs [--apply]
// Credentials stay in env. Dry run reads only; apply preserves TTS, memory and privacy.
const assert=require('node:assert/strict');
const config=require('../server/nexa-web-search-agent.json');
const names=['ELEVENLABS_VAISHA_AGENT_ID','ELEVENLABS_NILAN_AGENT_ID','ELEVENLABS_MIRA_VIDEO_AGENT_ID','ELEVENLABS_NILAN_VIDEO_AGENT_ID'];
async function request(path,method='GET',body){
 const r=await fetch('https://api.elevenlabs.io/v1/convai/'+path,{method,headers:{'xi-api-key':process.env.ELEVENLABS_API_KEY,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw Error('ElevenLabs '+method+' '+path.split('/')[0]+' failed ('+r.status+')');
 return r.status===204?null:r.json();
}
function updatedPrompt(value){
 const legacy='Be honest: you are AI, have no web tools or access to private chats or contacts, and cannot check current weather or news. Do not invent current facts.';
 const base=value.split('\n\n# Live public web search')[0];
 if(!base.includes(legacy)&&!base.includes('Keep your identity truthful; do not invent current facts or claim access to private chats or contacts.'))throw Error('Unexpected base prompt; review before applying.');
 return base.replace(legacy,'Keep your identity truthful; do not invent current facts or claim access to private chats or contacts.')+config.instructions;
}
function invariant(a){const value=structuredClone(a);delete value.agent.prompt.prompt;delete value.agent.prompt.tool_ids;delete value.agent.prompt.tools;delete value.conversation.client_events;return value;}
async function main(){
 if(!process.env.ELEVENLABS_API_KEY||names.some(n=>!process.env[n]))throw Error('Required agent configuration is missing.');
 const before=[];
 for(const name of names){const agent=await request('agents/'+process.env[name]);updatedPrompt(agent.conversation_config.agent.prompt.prompt);before.push({name,agent});}
 if(!process.argv.includes('--apply')){console.log(JSON.stringify({dryRun:true,agents:before.map(({name,agent})=>({name,voiceModel:agent.conversation_config.tts.model_id,hasLegacyNoWeb:agent.conversation_config.agent.prompt.prompt.includes('have no web tools')}))}));return;}
 const list=await request('tools');let tool=(list.tools||[]).find(t=>t.tool_config?.name===config.tool_config.name);
 if(tool)tool=await request('tools/'+tool.id,'PATCH',{tool_config:config.tool_config});else tool=await request('tools','POST',{tool_config:config.tool_config});
 if(!tool.id)throw Error('Tool creation did not return an ID.');
 const changed=[];
 try{
  for(const {name,agent} of before){
   const c=agent.conversation_config,p=c.agent.prompt;
   changed.push({name,agent});
   await request('agents/'+process.env[name],'PATCH',{conversation_config:{agent:{prompt:{prompt:updatedPrompt(p.prompt),tool_ids:[...new Set([...(p.tool_ids||[]),tool.id])]}},conversation:{client_events:[...new Set([...(c.conversation.client_events||[]),'client_tool_call'])]}}});
   const after=await request('agents/'+process.env[name]);
   assert.deepEqual(invariant(after.conversation_config),invariant(c),'Conversation/voice/memory configuration changed unexpectedly');
   assert.deepEqual(after.platform_settings,agent.platform_settings,'Privacy or access configuration changed unexpectedly');
   assert.ok(after.conversation_config.agent.prompt.tool_ids.includes(tool.id));assert.ok(!after.conversation_config.agent.prompt.prompt.includes('have no web tools'));
   console.log(JSON.stringify({name,webSearch:true,voiceUnchanged:true,memoryUnchanged:true,privacyUnchanged:true}));
  }
 }catch(error){
  for(const {name,agent} of changed.reverse()){const c=agent.conversation_config;try{await request('agents/'+process.env[name],'PATCH',{conversation_config:{agent:{prompt:{prompt:c.agent.prompt.prompt,tool_ids:c.agent.prompt.tool_ids}},conversation:{client_events:c.conversation.client_events}}});}catch{console.error('Rollback needs attention for '+name);}}
  throw error;
 }
 console.log(JSON.stringify({configured:true,toolId:tool.id}));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
