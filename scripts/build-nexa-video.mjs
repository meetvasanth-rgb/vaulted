import {build} from 'esbuild';
await build({entryPoints:['client/nexa-video-entry.js'],outfile:'client/nexa-video.js',bundle:true,minify:true,format:'iife',platform:'browser',target:['safari16','chrome110'],legalComments:'linked'});
