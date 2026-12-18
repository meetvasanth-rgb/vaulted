import {build} from 'esbuild';
import {copyFile,readFile} from 'node:fs/promises';
// The SDK does not yet cancel a pending microphone/WebSocket setup. Keep this
// pinned-version adaptation explicit and fail the build if upstream changes.
function replace(source,from,to){if(!source.includes(from))throw Error('ElevenLabs cancellation adaptation needs review');return source.replace(from,to);}
const cancellation={name:'vaisha-voice-cancellation',setup(build){
 build.onLoad({filter:/@elevenlabs\/client\/dist\/(platform\/web\/(VoiceSessionSetup|input)|utils\/WebSocketConnection)\.js$/},async args=>{
  let source=await readFile(args.path,'utf8');
  if(args.path.endsWith('/VoiceSessionSetup.js')){
   source=replace(source,'workletPaths: options.workletPaths,','signal: options.signal,\n        workletPaths: options.workletPaths,');
   source=replace(source,'    let preliminaryInputStream = null;',`    let preliminaryInputStream = null;
    let setupConnection = null;
    const ensureActive=()=>{if(options.signal?.aborted)throw new DOMException('Voice ended','AbortError');};
    const onAbort=()=>{preliminaryInputStream?.getTracks().forEach(track=>track.stop());setupConnection?.close();};
    options.signal?.addEventListener('abort',onAbort,{once:true});
    ensureActive();`);
   source=replace(source,'        const platform = detectPlatform();','        ensureActive();\n        const platform = detectPlatform();');
   source=replace(source,'        const connection = await createConnection(options);','        ensureActive();\n        const connection = setupConnection = await createConnection(options);\n        ensureActive();');
   source=replace(source,'                await originalDetach();',"                options.signal?.removeEventListener('abort',onAbort);\n                await originalDetach();");
   source=replace(source,'        // Clean up on setup failure',"        options.signal?.removeEventListener('abort',onAbort);\n        setupConnection?.close();\n        // Clean up on setup failure");
  }else if(args.path.endsWith('/input.js')){
   source=replace(source,'static async create({ sampleRate,','static async create({ signal, sampleRate,');
   source=replace(source,'        let inputStream = null;',`        let inputStream = null;
        const ensureActive=()=>{if(signal?.aborted)throw new DOMException('Voice ended','AbortError');};
        const onAbort=()=>{inputStream?.getTracks().forEach(track=>track.stop());context?.close().catch(()=>{});};
        signal?.addEventListener('abort',onAbort,{once:true});`);
   source=replace(source,'            const options = {','            ensureActive();\n            const options = {');
   source=replace(source,'            const source = context.createMediaStreamSource(inputStream);','            ensureActive();\n            const source = context.createMediaStreamSource(inputStream);');
   source=replace(source,'            return new MediaDeviceInput(context, analyser, worklet, inputStream, source, permissions, onError);',`            ensureActive();
            const input=new MediaDeviceInput(context, analyser, worklet, inputStream, source, permissions, onError);
            const close=input.close.bind(input);input.close=()=>{signal?.removeEventListener('abort',onAbort);return close();};
            return input;`);
   source=replace(source,'        catch (error) {',"        catch (error) {\n            signal?.removeEventListener('abort',onAbort);");
  }else{
   source=replace(source,'            socket = new WebSocket(url, protocols);',`            if(config.signal?.aborted)throw new DOMException('Voice ended','AbortError');
            socket = new WebSocket(url, protocols);
            const onAbort=()=>socket?.close(1000,'Voice ended');
            config.signal?.addEventListener('abort',onAbort,{once:true});
            socket.addEventListener('close',()=>config.signal?.removeEventListener('abort',onAbort),{once:true});`);
  }
  return {contents:source,loader:'js'};
 });
}};
await build({entryPoints:['client/vaisha-voice-entry.js'],outfile:'client/vaisha-voice.js',bundle:true,minify:true,format:'iife',platform:'browser',target:['safari16','chrome110'],plugins:[cancellation],legalComments:'linked'});
await copyFile('node_modules/@elevenlabs/client/LICENSE','client/vaisha-voice.LICENSE');
await copyFile('node_modules/@alexanderolsen/libsamplerate-js/dist/libsamplerate.worklet.js','client/vendor/vaisha-resampler.js');
await copyFile('node_modules/@alexanderolsen/libsamplerate-js/LICENSE.md','client/vendor/vaisha-resampler.LICENSE');
