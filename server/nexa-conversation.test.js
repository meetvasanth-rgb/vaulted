const test=require('node:test'),assert=require('node:assert/strict');
const {createTranscriptRecorder,sharedVoiceContext}=require('../client/nexa-conversation');
const {memoryContext}=require('./vaisha-voice-memory');
test('one timeline pairs live questions and answers and preserves companion names',()=>{
 const turns=[{user:'I am planning Chennai tomorrow',assistant:'What time?',state:'complete'}];
 const voice=createTranscriptRecorder({getTurns:()=>turns,name:'Mira',mode:'voice',sessionId:'v1'});
 voice.record({role:'agent',message:'[warmly] Hi there'});
 voice.record({role:'user',message:'Call me Ammu',event_id:1});
 voice.record({role:'agent',message:'Okay, Ammu',event_id:2});
 const video=createTranscriptRecorder({getTurns:()=>turns,name:'Nilan',mode:'video',sessionId:'v2'});
 video.record({role:'user',message:'Remember our Chennai plan'});video.record({role:'agent',message:'Yes, tomorrow.'});
 assert.equal(turns[1].user,'');assert.equal(turns[1].assistant,'Hi there');assert.equal(turns[2].companion,'Mira');assert.equal(turns[2].assistant,'Okay, Ammu');assert.equal(turns[3].mode,'video');
 const context=JSON.parse(sharedVoiceContext(JSON.stringify({preferences:{addressAs:'Ammu'},sessions:[]}),turns));
 assert.equal(context.preferences.addressAs,'Ammu');assert.ok(JSON.stringify(context).includes('Chennai'));assert.equal(context.sessions.at(-1).turns.at(-1).text,'Yes, tomorrow.');
});
test('typed echoes and transcript corrections do not duplicate a turn; real repeated questions survive',()=>{
 const turns=[],r=createTranscriptRecorder({getTurns:()=>turns,name:'Mira',mode:'voice'});
 r.record({role:'user',message:'hello'});assert.equal(r.record({role:'user',message:'hello',event_id:1}),false);
 r.record({role:'agent',message:'hi',event_id:2});r.record({role:'agent',message:'hi!',event_id:2});assert.equal(turns.length,1);assert.equal(turns[0].assistant,'hi!');
 r.record({role:'user',message:'hello',event_id:3});r.finish();assert.equal(turns.length,2);assert.equal(turns[1].state,'stopped');
});
test('cross-mode context is bounded, passes server validation, and excludes original attachments',()=>{
 const turns=Array.from({length:30},()=>({user:'u'.repeat(4000),assistant:'a'.repeat(16000),state:'complete',attachments:[{data:'private-file-data',name:'private.pdf'}]}));
 const previous={preferences:{addressAs:'Ammu'},remembered:['keep this'],sessions:Array.from({length:8},()=>({summary:'s'.repeat(1600),turns:[{role:'user',text:'x'.repeat(1000)}]}))};
 const context=sharedVoiceContext(JSON.stringify(previous),turns);assert.ok(context.length<=7000);assert.doesNotThrow(()=>memoryContext(context));assert.ok(!context.includes('private-file-data'));assert.equal(JSON.parse(context).preferences.addressAs,'Ammu');
});
