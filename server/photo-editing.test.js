const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const editor=require('../client/image-editor.js');
const client=fs.readFileSync('client/index.html','utf8');
function extract(name){let start=client.indexOf(`function ${name}(`);assert.ok(start>=0);if(client.slice(start-6,start)==='async ')start-=6;let i=client.indexOf('(',start),depth=0;for(;i<client.length;i++){if(client[i]==='(')depth++;else if(client[i]===')'&&!--depth){i++;break;}}i=client.indexOf('{',i);depth=0;for(;i<client.length;i++){if(client[i]==='{')depth++;else if(client[i]==='}'&&!--depth){i++;break;}}return client.slice(start,i);}
test('crop bounds clamp to the photo, including reverse drags and outside coordinates',()=>{
 assert.deepEqual(editor.cropBounds({x:90,y:70},{x:10,y:20},100,80),{x:10,y:20,width:80,height:50});
 assert.deepEqual(editor.cropBounds({x:-50,y:-5},{x:500,y:500},100,80),{x:0,y:0,width:100,height:80});
 assert.deepEqual(editor.cropBounds({x:100,y:80},{x:100,y:80},100,80),{x:99,y:79,width:1,height:1});
});
test('editing replays rotation, crop and text without changing the source',()=>{
 const calls=[];const create=()=>({width:0,height:0,getContext(){return{drawImage:(...a)=>calls.push(['draw',...a.slice(1)]),translate:(...a)=>calls.push(['translate',...a]),rotate:a=>calls.push(['rotate',a]),save(){},restore(){},strokeText(){},fillText:(text)=>calls.push(['text',text])}}});
 const source={width:800,height:500};
 const steps=[{type:'rotate'},{type:'crop',x:10,y:20,width:300,height:400},{type:'text',x:10,y:10,size:20,color:'#ffffff',text:'<script>literal text</script>'}];
 const output=editor.replay(source,steps,create);
 assert.deepEqual(source,{width:800,height:500});assert.equal(output.width,300);assert.equal(output.height,400);
 assert.ok(calls.some(c=>c[0]==='translate'&&c[1]===500));assert.ok(calls.some(c=>c[0]==='draw'&&c.length===9&&c[1]===10&&c[2]===20));
 assert.ok(calls.some(c=>c[0]==='text'&&c[1]==='<script>literal text</script>'));
 const undo=editor.replay(source,steps.slice(0,1),create);assert.equal(undo.width,500);assert.equal(undo.height,800);
 const reset=editor.replay(source,[],create);assert.equal(reset.width,800);assert.equal(reset.height,500);
});
test('edited output keeps the applied bytes and matching file type, rejects non-image URLs',async()=>{
 const context={isValidMediaBase64:b=>/^[A-Za-z0-9+/=]+$/.test(b),makeTinyThumbnail:async b=>b};vm.createContext(context);vm.runInContext(extract('editedPhotoItem'),context);
 const item=await context.editedPhotoItem('data:image/png;base64,YWJj','holiday.jpeg');
 assert.equal(item.file.name,'holiday-edited.png');assert.equal(item.file.type,'image/png');assert.equal(item.base64,'YWJj');assert.equal(item.imagePreview,'YWJj');
 await assert.rejects(context.editedPhotoItem('https://example.com/photo.png'));
 await assert.rejects(context.editedPhotoItem('data:image/svg+xml;base64,YWJj'));
});
test('mixed album sends carry the caption once, encrypted through the existing file sender',async()=>{
 const sent=[];const room={code:'a',messages:[]};const context={newMsgId:()=> 'album-id',sendFileMessage:async(...args)=>{sent.push(args);return {id:String(sent.length)};},secureNativeStoreMessage(){},renderChatBody(){},activeRoomCode:'other'};
 vm.createContext(context);vm.runInContext(extract('sendGroupedMediaItems'),context);
 await context.sendGroupedMediaItems(room,[{kind:'image',mime:'image/png',base64:'YWJj',file:{name:'a.png'}},{kind:'video',mime:'video/mp4',base64:'YWJj',file:{name:'b.mp4'}}],null,'Holiday caption');
 assert.equal(sent.length,2);assert.equal(sent[0][11],'Holiday caption');assert.equal(sent[1][11],'');assert.equal(sent[0][12].albumGroupId,sent[1][12].albumGroupId);assert.equal(sent[0][12].suppressNotification,true);assert.equal(sent[1][12].suppressNotification,false);
});
test('forwarding an edited photo keeps its caption in direct and group sends',async()=>{
 let args;const context={sendFileMessage:async(...a)=>{args=a;return true},renderRoomTabs(){},toast(){}};vm.createContext(context);vm.runInContext(extract('forwardAttachmentToRoom'),context);
 assert.equal(await context.forwardAttachmentToRoom({}, {kind:'file',fileName:'photo-edited.png',mime:'image/png',base64:'YWJj',isImage:true,caption:'Caption on a new copy'}),true);
 assert.equal(args[11],'Caption on a new copy');
 const groups=fs.readFileSync('client/groups.js','utf8');assert.match(groups,/if \(rec.caption\) payload.caption=String\(rec.caption\).slice\(0,2000\)/);
});
test('view-once photos have no edit entry point; received copies cannot pretend to be view-once forwards',()=>{
 assert.match(client,/onEdit:info.onForward && !effectiveHideDownload/);assert.match(client,/caption:info.caption \|\| '',allowViewOnce:false/);
 const code=fs.readFileSync('client/image-editor.js','utf8');assert.doesNotMatch(code,/fetch\(|localStorage|sessionStorage|indexedDB/);assert.match(code,/if\(!available\(\)\)return/);
});
