import {cpSync,existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,rmdirSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {inside,samePath} from './cache-layout';
import {legacyBrandKey} from '../shared/legacy-brand';

export const browserCacheName='browser-session';
const ownerName='.synccut-owner';
const ownerNames=[ownerName,`.${legacyBrandKey}-owner`];
const legacySessionEntries=[
 'blob_storage','Cache','Code Cache','DawnGraphiteCache','DawnWebGPUCache','Extension State','GPUCache','GPUPersistentCache',
 'GrShaderCache','Local Storage','Network','Session Storage','ShaderCache','Shared Dictionary','VideoDecodeStats','shared_proto_db',
 'Local State','Preferences','DIPS','DIPS-wal','declarative_performance_observer.db','declarative_performance_observer.db-journal',
];

export function cacheLocation(dataRoot:string):{root:string;browserFrom?:string}{
 const file=path.join(dataRoot,'cache-location.json');
 if(!existsSync(file))return {root:path.join(dataRoot,'video-cache')};
 const saved=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
 if(typeof saved?.root!=='string'||!path.isAbsolute(saved.root))throw Error('缓存位置配置无效。');
 if(saved.browserFrom!==undefined&&(typeof saved.browserFrom!=='string'||!path.isAbsolute(saved.browserFrom)||path.basename(saved.browserFrom)!==browserCacheName))throw Error('程序缓存迁移位置无效。');
 return {root:path.resolve(saved.root),browserFrom:saved.browserFrom};
}

function ownedBy(directory:string,dataRoot:string){
 const markers=ownerNames.map(name=>path.join(directory,name)).filter(existsSync);
 return markers.length>0&&markers.every(marker=>samePath(realpathSync(marker),marker)&&readFileSync(marker,'utf8')===dataRoot);
}

function removeCopiedSession(directory:string){
 // Keep the owner marker until every other entry is removed so a failed cleanup can resume.
 for(const entry of readdirSync(directory)){
  if(!ownerNames.includes(entry))rmSync(path.join(directory,entry),{recursive:true});
 }
 for(const name of ownerNames)rmSync(path.join(directory,name),{force:true});
 rmdirSync(directory);
}

function transfer(from:string,to:string){
 if(!samePath(realpathSync(from),from)||lstatSync(from).isSymbolicLink())throw Error('程序缓存位置包含链接。');
 try{renameSync(from,to)}catch(error:any){
  if(error.code!=='EXDEV')throw error;
  const staging=to+'.'+randomUUID()+'.moving';
  try{
   cpSync(from,staging,{recursive:true,force:false,errorOnExist:true,filter:source=>{
    if(lstatSync(source).isSymbolicLink())throw Error('程序缓存中包含链接。');
    return true;
   }});
   renameSync(staging,to);
  }catch(cause){rmSync(staging,{force:true,recursive:true});throw cause}
  if(path.basename(from)===browserCacheName)removeCopiedSession(from);
  else rmSync(from,{recursive:true});
 }
}

export function prepareBrowserCache(dataRoot:string){
 mkdirSync(dataRoot,{recursive:true});
 dataRoot=realpathSync(dataRoot);
 const {root,browserFrom}=cacheLocation(dataRoot);
 mkdirSync(root,{recursive:true});
 if(!samePath(realpathSync(root),root))throw Error('缓存位置不在应用的实际目录内。');
 const directory=path.join(root,browserCacheName);
 if(browserFrom&&!samePath(browserFrom,directory)&&existsSync(browserFrom)){
  if(!samePath(realpathSync(browserFrom),browserFrom)||inside(browserFrom,directory)||inside(directory,browserFrom))throw Error('未能确认待迁移的程序缓存目录。');
  if(existsSync(directory)){
   // If the copy already committed but cleanup failed, retry removing the old cache.
   if(!samePath(realpathSync(directory),directory)||!ownedBy(directory,dataRoot)||
    (!ownedBy(browserFrom,dataRoot)&&readdirSync(browserFrom).length))throw Error('无法使用目标程序缓存目录。');
   removeCopiedSession(browserFrom);
  }else{
   if(!ownedBy(browserFrom,dataRoot))throw Error('未能确认待迁移的程序缓存目录。');
   transfer(browserFrom,directory);
  }
  try{rmdirSync(path.dirname(browserFrom))}catch{/* An old cache directory may contain files that were retained. */}
 }
 mkdirSync(directory,{recursive:true});
 if(!samePath(realpathSync(directory),directory))throw Error('程序缓存位置不在所选目录内。');
 const owner=path.join(directory,ownerName);
 if(ownerNames.some(name=>existsSync(path.join(directory,name)))&&!ownedBy(directory,dataRoot))throw Error('程序缓存目录已由另一份设置使用。');
 for(const name of legacySessionEntries){
  const from=path.join(dataRoot,name),to=path.join(directory,name);
  if(existsSync(from)&&!existsSync(to))transfer(from,to);
 }
 if(!existsSync(owner))writeFileSync(owner,dataRoot,{flag:'wx'});
 const temporary=path.join(directory,'temp');
 mkdirSync(temporary,{recursive:true});
 if(!samePath(realpathSync(temporary),temporary))throw Error('程序临时目录不在所选缓存位置内。');
 return {directory,temporary};
}
