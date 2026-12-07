import {build} from 'esbuild';
import {mkdir,copyFile} from 'node:fs/promises';
await mkdir('dist',{recursive:true});
await Promise.all([
 build({entryPoints:['src/main/recovery-worker.ts'],outfile:'dist/recovery-worker.cjs',bundle:true,platform:'node',format:'cjs',target:'node24'}),
 build({entryPoints:['src/main/media-worker.ts'],outfile:'dist/media-worker.cjs',bundle:true,platform:'node',format:'cjs',target:'node24'}),
 build({entryPoints:['src/main/index.ts'],outfile:'dist/main.cjs',bundle:true,platform:'node',format:'cjs',target:'node24',external:['electron'],sourcemap:true}),
 build({entryPoints:['src/main/preload.ts'],outfile:'dist/preload.cjs',bundle:true,platform:'node',format:'cjs',target:'node24',external:['electron']}),
 build({entryPoints:['src/renderer/index.tsx'],outfile:'dist/renderer.js',bundle:true,platform:'browser',format:'iife',target:'chrome140',sourcemap:true,define:{'process.env.NODE_ENV':'"production"'}})
]);
await copyFile('src/renderer/index.html','dist/index.html');
console.log('Built renderer, isolated preload and main process.');
