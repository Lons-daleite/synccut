import {watch,type FSWatcher} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {cacheKinds,type CacheOverview,type CacheSelection} from '../shared/settings';
import type {Project} from '../shared/model';
import {inside,readJson,samePath} from './cache-layout';
import {CacheManagement,estimateCache,filesIn,type FileEntry,type PlannedGroup} from './cache-management';
import {atomicJson} from './storage';

const fileSchema=z.object({file:z.string(),id:z.string(),size:z.number().nonnegative(),links:z.number().positive(),stamp:z.string()});
const groupSchema=z.object({kind:z.enum(cacheKinds),folder:z.string(),projects:z.array(z.string()),files:z.array(fileSchema)});
const status=z.enum(['已导出','导出后有修改','成片不在原位置','未导出','原素材离线']);
const snapshotSchema=z.object({
 version:z.literal(2), signature:z.string(), indexedAt:z.number(), files:z.array(fileSchema), groups:z.array(groupSchema),directories:z.record(z.string(),z.string()),
 overview:z.object({
  path:z.string(),bytes:z.number(),updatedAt:z.string(),
  types:z.array(z.object({kind:z.enum(cacheKinds),files:z.number(),bytes:z.number()})),
  projects:z.array(z.object({id:z.string(),name:z.string(),status,estimate:z.object({bytes:z.number(),files:z.number()})}))
 })
});
interface Snapshot {version:2;signature:string;indexedAt:number;files:FileEntry[];groups:PlannedGroup[];directories:Record<string,string>;overview:CacheOverview}
const maxAge=10*60_000;
const atOrInside=(root:string,file:string)=>samePath(root,file)||inside(root,file);

export class CacheStatistics {
 private snapshot?:Snapshot;
 private pending?:Promise<CacheOverview>;
 private pendingRead?:Promise<void>;
 private watchRoot?:FSWatcher;
 private watchProfile?:FSWatcher;
 private dirty=new Set<string>();
 private metadataDirty=false;
 private checkedAt=0;
 private changedAt=0;
 private watchedPath='';
 constructor(private cache:CacheManagement){}
 private get file(){return path.join(this.cache.dataRoot,'cache-statistics.json')}
 private signature(project:Project|null){return project?project.id+':'+project.revision:''}

 private watchDirectories(){
  const root=this.cache.layout.root;
  if(!samePath(root,this.watchedPath)){
   this.watchRoot?.close();
   this.watchedPath=root;
   this.watchRoot=this.observe(root,(filename)=>{
    const file=filename?path.resolve(root,filename):root;
    this.invalidate(atOrInside(root,file)?file:root);
   });
  }
  this.watchProfile??=this.observe(this.cache.dataRoot,(filename)=>{
   if(!filename||['cache-projects','exports','match-reports'].includes(filename.split(/[\\/]/)[0]))this.invalidate();
  });
 }

 private observe(dir:string,change:(filename:string|null)=>void){
  try{
   const watcher=watch(dir,{recursive:true,persistent:false},(_type,filename)=>change(filename));
   watcher.on('error',()=>{watcher.close();this.invalidate(this.cache.layout.root)});
   return watcher;
  }catch{return undefined}
 }

 invalidate(file?:string){
  if(file)this.dirty.add(file);
  this.metadataDirty=true;
  this.changedAt=Date.now();
 }

 async read():Promise<CacheOverview>{
  this.watchDirectories();
  this.pendingRead??=(async()=>{
   try{
    const saved=snapshotSchema.parse(await readJson(this.file));
    if(samePath(saved.overview.path,this.cache.layout.root)&&saved.files.every(file=>inside(saved.overview.path,file.file)))this.snapshot=saved;
   }catch{/* A missing or invalid snapshot gets rebuilt in the background. */}
  })();
  await this.pendingRead;
  if(this.snapshot&&samePath(this.snapshot.overview.path,this.cache.layout.root))return this.snapshot.overview;
  return {path:this.cache.layout.root,bytes:0,projects:[]};
 }

 estimate(selection:CacheSelection){
  if(!this.snapshot||!samePath(this.snapshot.overview.path,this.cache.layout.root))return undefined;
  return estimateCache(this.snapshot.groups,selection);
 }

 async refresh(project:Project|null,force=false):Promise<CacheOverview>{
  await this.read();
  while(this.pending){
   const outcome=await this.pending;
   if(!force||(!this.metadataDirty&&samePath(outcome.path,this.cache.layout.root)))return outcome;
  }
  const root=this.cache.layout.root,signature=this.signature(project);
  const previous=this.snapshot&&samePath(this.snapshot.overview.path,root)?this.snapshot:undefined;
  const now=Date.now(), full=!previous||now-previous.indexedAt>maxAge||this.dirty.has(root);
  const needsUpdate=force||full||this.metadataDirty||previous?.signature!==signature||now-this.checkedAt>60_000;
  if(!needsUpdate||(!force&&previous&&now-this.changedAt<250))return previous!.overview;
  const dirty=this.dirty;
  this.dirty=new Set();
  this.metadataDirty=false;
  this.pending=(async()=>{
   const directories=new Map<string,string>(full?[]:Object.entries(previous!.directories));
   if(!full&&!this.checkedAt){
    // Reconcile directory changes made while the application was closed.
    const recorded=[...directories].filter(([dir])=>atOrInside(root,dir));
    for(let offset=0;offset<recorded.length;offset+=32)await Promise.all(recorded.slice(offset,offset+32).map(async ([dir,stamp])=>{
     const actual=await lstat(dir,{bigint:true}).catch(()=>null);
     if(!actual?.isDirectory()||String(actual.mtimeNs)!==stamp)dirty.add(dir);
    }));
   }
   const scan=(directory:string)=>filesIn(directory,(dir,stamp)=>directories.set(dir,stamp));
   const files=full?await scan(root):await this.updateIndex(root,previous!.files,dirty,directories,scan);
   const overview=await this.cache.overview(project,files);
   const plan=await this.cache.plan({kinds:[...cacheKinds]},project,undefined,files);
   for(const item of overview.projects){
    const {bytes,files}=estimateCache(plan.groups,{kinds:[...cacheKinds],projects:[item.id]});
    item.estimate={bytes,files};
   }
   overview.updatedAt=new Date().toISOString();
   overview.types=plan.preview.rows;
   if(!samePath(root,this.cache.layout.root))return this.read();
   const snapshot:Snapshot={version:2,signature,indexedAt:full?now:previous!.indexedAt,overview,files,groups:plan.groups,directories:Object.fromEntries(directories)};
   await atomicJson(this.file,snapshot);
   this.snapshot=snapshot;
   this.checkedAt=now;
   return overview;
  })();
  try{return await this.pending}
  catch(error){
   for(const file of dirty)this.dirty.add(file);
   this.metadataDirty=true;
   throw error;
  }finally{this.pending=undefined}
 }

 private async updateIndex(root:string,previous:FileEntry[],dirty:Set<string>,directories:Map<string,string>,scan:(dir:string)=>Promise<FileEntry[]>){
  const paths=[...dirty].filter(file=>atOrInside(root,file)).sort((a,b)=>a.length-b.length);
  const targets:string[]=[];
  for(const file of paths)if(!targets.some(parent=>atOrInside(parent,file)))targets.push(file);
  const changes=(file:FileEntry)=>targets.some(target=>atOrInside(target,file.file));
  const unchanged=previous.filter(file=>!changes(file));
  const removedOrChanged=previous.filter(changes);
  const rescanned:FileEntry[]=[];
  for(const file of targets){
   for(const directory of directories.keys())if(atOrInside(file,directory))directories.delete(directory);
   // Validate ancestors too, since a changed directory may now be a junction.
   const real=await realpath(file).catch(error=>{
    if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;
    throw error;
   });
   if(real&&samePath(real,file))rescanned.push(...await scan(file));
  }
  const affectedIdentities=new Set([...removedOrChanged,...rescanned].map(file=>file.id));
  const result=[...rescanned];
  for(const file of unchanged){
   if(affectedIdentities.has(file.id))result.push(...await filesIn(file.file));
   else result.push(file);
  }
  return result;
 }
}

