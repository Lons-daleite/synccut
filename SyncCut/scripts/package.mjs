import {cp,copyFile,mkdir,readFile,writeFile,readdir,stat,access,realpath} from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),runtime=path.dirname(require('electron'));
const components=path.resolve('../runtime');
const projectLicense=path.resolve('../LICENSE');
const executable='SyncCut.exe';
const licenseName='LICENSE-SyncCut.txt';
const args=process.argv.slice(2);
const portable=args.includes('--portable');
const out=path.resolve(args.find(arg=>arg!=='--portable')??(portable?'release/independent':'release/current'));
for(const file of ['ffmpeg/ffmpeg.exe','ffmpeg/ffprobe.exe','python/python.exe'])await access(path.join(components,file));
await access('worker/frame_features.py');
await access(projectLicense);
await mkdir(out,{recursive:true});
if(portable&&(await readdir(out)).length)throw Error('便携包需要一个空的输出目录。');
for(const item of await readdir(runtime)){
 if(item==='electron.exe')await copyFile(path.join(runtime,item),path.join(out,executable));
 else await cp(path.join(runtime,item),path.join(out,item),{recursive:true,force:true});
}
const app=path.join(out,'resources/app');await mkdir(app,{recursive:true});await cp('dist',path.join(app,'dist'),{recursive:true,force:true});await cp('worker',path.join(app,'worker'),{recursive:true,force:true,filter:source=>!source.includes('__pycache__')});
await copyFile(projectLicense,path.join(app,'LICENSE'));
await copyFile(projectLicense,path.join(out,licenseName));
const thirdParty=path.join(app,'third-party');
await mkdir(thirdParty,{recursive:true});
for(const name of ['react','react-dom','scheduler','zod']){
 const packageDir=path.dirname(require.resolve(name+'/package.json'));
 await copyFile(path.join(packageDir,'LICENSE'),path.join(thirdParty,name+'-LICENSE.txt'));
}
const pkg=JSON.parse(await readFile('package.json','utf8'));await writeFile(path.join(app,'package.json'),JSON.stringify({name:pkg.name,productName:pkg.productName,version:pkg.version,main:'dist/main.cjs'},null,2));
if(portable){
 const bundled=path.join(out,'runtime');
 const python=await realpath(path.join(components,'python'));
 const packages=path.join(python,'Lib/site-packages');
 const matchingPackages=/^(cv2|numpy|numpy\.libs|(?:numpy|opencv_python)-.+\.dist-info)$/;
 const pythonEntries=new Set(['python.exe','python3.dll','python312.dll','vcruntime140.dll','vcruntime140_1.dll','LICENSE.txt','DLLs','Lib']);
 await mkdir(bundled,{recursive:true});
 const ffmpeg=await realpath(path.join(components,'ffmpeg'));
 await cp(ffmpeg,path.join(bundled,'ffmpeg'),{recursive:true,filter:source=>
  source===ffmpeg||/^(?:ffmpeg|ffprobe|ffprobe-index)\.exe$|^FF.*(?:LICENSE|GPL|SOURCE)/i.test(path.basename(source))});
 await cp(python,path.join(bundled,'python'),{recursive:true,filter:source=>{
  if(source===python)return true;
  const [entry]=path.relative(python,source).split(path.sep);
  if(!pythonEntries.has(entry)||['__pycache__','ensurepip'].includes(path.basename(source)))return false;
  const relative=path.relative(packages,source).split(path.sep);
  return relative[0]==='..'||relative[0]===''||matchingPackages.test(relative[0]);
 }});
 await writeFile(path.join(out,'启动同频剪测试版.cmd'),[
  '@echo off',
  'setlocal',
  'set "SYNCCUT_PROFILE=independent"',
  `start "" "%~dp0${executable}" %*`,
  '',
 ].join('\r\n'));
 await writeFile(path.join(out,'使用说明.md'),[
  `# ${pkg.productName} · SyncCut`,
  '',
  pkg.description,
  '',
  '完整解压后双击「启动同频剪测试版.cmd」。新安装的设置、缓存和恢复副本位于 %LOCALAPPDATA%\\SyncCut-Independent。',
  '',
  '导入参考视频 A 和源视频 B，在「匹配集合」开始匹配。审核并采用候选后可生成草稿，再编辑或导出。',
  '',
  `项目自有代码采用 [PolyForm Noncommercial 1.0.0](${licenseName})。随包第三方组件适用各自的许可证。`,
  '',
 ].join('\n'));
}
async function size(dir){let n=0;for(const item of await readdir(dir,{withFileTypes:true})){const p=path.join(dir,item.name);n+=item.isDirectory()?await size(p):(await stat(p)).size}return n}
await mkdir('evidence/m5',{recursive:true});await writeFile('evidence/m5/package.json',JSON.stringify({path:out,bytes:await size(out),version:pkg.version,portable,components:portable?path.join(out,'runtime'):components},null,2));
console.log(path.join(out,executable));

