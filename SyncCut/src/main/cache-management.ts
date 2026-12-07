import * as fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {atomicJson} from './storage';
import {cacheLocation} from './browser-cache';
import {CacheLayout, cacheId, entries, exists, inside, mediaKey, readJson, samePath, sha256, type CacheAsset, type TaskFolder} from './cache-layout';
import type {CacheKind, CacheOverview, CachePreview, CacheProgress, CacheProject, CacheReference, CacheResult, CacheSelection} from '../shared/settings';
import type {Project} from '../shared/model';

interface Owner {id:string; name:string; revision:number; assets:CacheAsset[]}
export interface FileEntry {file:string; id:string; size:number; links:number; stamp:string}
interface CacheGroup {kind:CacheKind;folder:string;projects:string[]}
export interface PlannedGroup extends CacheGroup {files:FileEntry[]}
export interface CleanupPlan {root:string;groups:PlannedGroup[];preview:CachePreview}

function fileIdentity(stat: Awaited<ReturnType<typeof statFile>>, file: string) {
 return stat.ino ? `${stat.dev}:${stat.ino}` : file;
}
const statFile = (file:string) => fs.lstat(file,{bigint:true});
export async function filesIn(dir: string,onDirectory?:(directory:string,stamp:string)=>void): Promise<FileEntry[]> {
 const stat = await statFile(dir).catch(error=>{if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;throw error});
 if (!stat) return [];
 if (stat.isSymbolicLink()) return [];
 if (stat.isFile()) return [{file:dir,id:fileIdentity(stat,dir),size:Number(stat.size),links:Number(stat.nlink),stamp:String(stat.mtimeNs)}];
 if (!stat.isDirectory()) return [];
 onDirectory?.(dir,String(stat.mtimeNs));
 const files: FileEntry[] = [];
 for (const item of await entries(dir)) {
  if (!item.isSymbolicLink()) files.push(...await filesIn(path.join(dir,item.name),onDirectory));
 }
 return files;
}
export function uniqueBytes(files: FileEntry[], reclaimable = false) {
 const identities = new Map<string,{size:number;links:number;count:number}>();
 for (const file of new Map(files.map(item=>[item.file,item])).values()) {
  const tracked = identities.get(file.id);
  if (tracked) tracked.count++;
  else identities.set(file.id,{size:file.size,links:file.links,count:1});
 }
 return [...identities.values()].reduce((sum,file)=>sum+(!reclaimable||file.count>=file.links?file.size:0),0);
}
const isShared=(group:CacheGroup)=>group.projects.filter(Boolean).length>1;
const includesKind=(kinds:Set<CacheKind>,group:CacheGroup)=>kinds.has(group.kind)||kinds.has('shared')&&isShared(group);
export function summarizeCache(groups:PlannedGroup[],kinds:CacheKind[],retained=0,references:CacheReference[]=[]):CachePreview {
 const all=groups.flatMap(group=>group.files);
 const rows=[...new Set(kinds)].map(kind=>{
  const files=groups.filter(group=>kind==='shared'?isShared(group):group.kind===kind).flatMap(group=>group.files);
  return {kind,files:new Set(files.map(file=>file.file)).size,bytes:uniqueBytes(files,true)};
 });
 return {bytes:uniqueBytes(all,true),files:new Set(all.map(file=>file.file)).size,retained,rows,references};
}
export function estimateCache(groups:PlannedGroup[],selection:CacheSelection):CachePreview {
 const projects=selection.projects&&new Set(selection.projects);
 const kinds=new Set(selection.kinds);
 return summarizeCache(groups.filter(group=>includesKind(kinds,group)&&
  (!projects||group.projects.length>0&&group.projects.every(id=>projects.has(id)))),selection.kinds);
}
async function digest(file: string) {
 const hash=createHash('sha256');
 for await (const chunk of createReadStream(file,{highWaterMark:4*1024*1024})) hash.update(chunk);
 return hash.digest('hex');
}
function ownerOf(project: Project): Owner {
 return {id:project.id,name:project.name,revision:project.revision,assets:project.assets.map(a=>({path:a.path,...a.fingerprint}))};
}
const matchingFolders = ['frames','features','analysis','seeds','tracking','partial','verification','regions','proxy-v1'];

export class CacheManagement {
 readonly layout:CacheLayout;
 private get preference(){return path.join(this.dataRoot,'cache-location.json')}
 private get ownersDir(){return path.join(this.dataRoot,'cache-projects')}
 constructor(public dataRoot: string) {
  this.layout=new CacheLayout(path.join(dataRoot,'video-cache'),dataRoot);
 }
 async initialize() {
  await fs.mkdir(this.dataRoot,{recursive:true});
  this.dataRoot=await fs.realpath(this.dataRoot);
  this.layout.dataRoot=this.dataRoot;
  this.layout.root=cacheLocation(this.dataRoot).root;
  await fs.mkdir(this.layout.root,{recursive:true});
  await this.verifyPath(this.layout.root);
 }
 async remember(project: Project|null) {
  if (project&&cacheId(project.id)) await atomicJson(path.join(this.ownersDir,project.id+'.json'),ownerOf(project));
 }
 private async owners(current: Project|null) {
  const records=new Map<string,Owner>();
  for (const item of await entries(this.ownersDir)) {
   if (!item.isFile()||!item.name.endsWith('.json')) continue;
   const owner:Owner=await readJson(path.join(this.ownersDir,item.name));
   if (cacheId(owner.id)&&Array.isArray(owner.assets)) records.set(owner.id,owner);
  }
  if (current) records.set(current.id,ownerOf(current));
  return records;
 }
 async overview(current: Project|null,indexed?:FileEntry[]): Promise<CacheOverview> {
  const [jobs,owners,files]=await Promise.all([this.layout.jobs(),this.owners(current),indexed??filesIn(this.layout.root)]);
  const exports=new Map<string,{revision:number;exists:boolean}[]>();
  const snapshots=new Map<string,Owner>();
  const root=path.join(this.dataRoot,'exports');
  for (const dir of await entries(root)) {
   if (!dir.isDirectory()||dir.isSymbolicLink()) continue;
   try {
    const prefix=path.join(root,dir.name);
    const task=await readJson(path.join(prefix,'task.json'));
    if (task.status!=='completed'||!cacheId(task.projectId)) continue;
    const matches=exports.get(task.projectId)??[];
    matches.push({revision:task.revision,exists:(await fs.stat(task.outputPath).catch(()=>null))?.isFile()??false});
    exports.set(task.projectId,matches);
    const project=await readJson(path.join(prefix,'snapshot.json')) as Project;
    if (project.id===task.projectId&&(snapshots.get(project.id)?.revision??-1)<project.revision) snapshots.set(project.id,ownerOf(project));
   } catch { /* Invalid historical export records cannot mark a project safe. */ }
  }
  const ids=new Set([...owners.keys(),...snapshots.keys(),...jobs.flatMap(j=>j.manifest.projectId?[j.manifest.projectId]:[])]);
  const projects:CacheProject[]=[];
  for (const id of ids) {
   const owner=owners.get(id)??snapshots.get(id);
   const revisions=jobs.filter(j=>j.manifest.projectId===id).map(j=>j.manifest.revision??-1);
   const revision=Math.max(owner?.revision??-1,...revisions);
   const output=exports.get(id)??[];
   const offline=owner&&(await Promise.all(owner.assets.map(async asset=>!(await fs.stat(asset.path).catch(()=>null))?.isFile()))).some(Boolean);
   const status=offline?'原素材离线':output.some(item=>item.exists&&item.revision===revision)?'已导出':output.some(item=>item.exists)?'导出后有修改':output.length?'成片不在原位置':'未导出';
   projects.push({id,name:owner?.name??`工程 ${id.slice(0,8)}`,status});
  }
  return {path:this.layout.root,bytes:uniqueBytes(files),projects:projects.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))};
 }
 async plan(selection: CacheSelection,current: Project|null,throughRevision?: number,indexed?:FileEntry[]): Promise<CleanupPlan> {
  const {layout}=this;
  await this.verifyPath(layout.root);
  const chosen=selection.projects?new Set(selection.projects):null;
  const kinds=new Set(selection.kinds);
  const legacyKeys=await exists(layout.legacyKeys)?await readJson(layout.legacyKeys):[];
  if (!Array.isArray(legacyKeys)) throw Error('旧共享缓存清单无法读取。');
  const legacy=new Set<string>(legacyKeys);
  const jobs=await layout.jobs(undefined,true);
  const owners=await this.owners(current);
  const assetRefs=new Map<string,Map<string,CacheAsset[]>>();
  const blobRefs=new Map<string,TaskFolder[]>();
  const taskRefs=new Map<string,TaskFolder[]>();
  const completed=new Set<TaskFolder>();
  const targets:CacheGroup[]=[];
  const references:CacheReference[]=[];
  function target(group:CacheGroup,reason?:string) {
   if (!includesKind(kinds,group)) return;
   if (reason) {
    retained++;
    if (isShared(group)) references.push({name:path.basename(group.folder),projects:group.projects.filter(Boolean),reason});
   } else targets.push(group);
  }
  let retained=0,unknownSharedRefs=false;
  function addAsset(asset:CacheAsset,owner:string) {
   if (!sha256.test(asset.sha256)) return;
   if (!assetRefs.has(asset.sha256)) assetRefs.set(asset.sha256,new Map());
   const projects=assetRefs.get(asset.sha256)!;
   const previous=projects.get(owner)??[];
   if (!previous.some(a=>a.path===asset.path)) projects.set(owner,[...previous,asset]);
  }
  for (const owner of owners.values()) for (const asset of owner.assets) addAsset(asset,owner.id);
  for (const job of jobs) {
   const {manifest}=job;
   if (manifest.status==='cleared') continue;
   const selected=(!chosen||manifest.projectId!==null&&chosen.has(manifest.projectId))&&
    (throughRevision===undefined||manifest.revision!==null&&manifest.revision<=throughRevision);
   const report=selected&&manifest.status==='completed'?await readJson(layout.report(manifest.jobId)).catch(()=>null):null;
   const canClear=report?.status==='completed'&&report.id===manifest.jobId&&report.projectId===manifest.projectId;
   if (canClear) completed.add(job);
   for (const asset of manifest.assets) {
    addAsset(asset,manifest.projectId??'');
    blobRefs.set(asset.sha256,[...(blobRefs.get(asset.sha256)??[]),job]);
   }
   try {
    if (await exists(job.refs)) for (const key of await readJson(job.refs) as string[]) {
     if (typeof key==='string') taskRefs.set(key,[...(taskRefs.get(key)??[]),job]);
    }
   } catch { unknownSharedRefs=true; }
  }
  const verifications=new Map<string,Promise<boolean>>();
  function recoverable(hash:string,asset:CacheAsset) {
   const key=JSON.stringify([hash,asset.path]);
   if (!verifications.has(key)) verifications.set(key,(async()=>{
    try {
     if (!asset.path) return false;
     const source=await fs.realpath(asset.path);
     if (inside(layout.root,source)||inside(layout.dataRoot,source)) return false;
     const before=await fs.stat(asset.path);
     if (!before.isFile()||(asset.size!==undefined&&asset.size!==before.size)) return false;
     if (indexed) return asset.mtimeMs===undefined||asset.mtimeMs===before.mtimeMs;
     const matches=await digest(asset.path)===hash;
     const after=await fs.stat(asset.path);
     return matches&&before.size===after.size&&before.mtimeMs===after.mtimeMs;
    } catch { return false; }
   })());
   return verifications.get(key)!;
  }
  async function safeAsset(hash:string) {
   const known=assetRefs.get(hash);
   if (!known||chosen&&[...known.keys()].some(id=>!chosen.has(id))) return false;
   if ((blobRefs.get(hash)??[]).some(job=>job.manifest.status!=='completed'||throughRevision!==undefined&&(job.manifest.revision??Infinity)>throughRevision)) return false;
   for (const sources of known.values()) for (const asset of sources) if (await recoverable(hash,asset)) return true;
   return false;
  }
  for (const [kind,dir] of [['thumbnails',layout.filmstrip],['media',layout.media],['inputs',layout.inputs]] as const) {
   if (!kinds.has(kind)&&!kinds.has('shared')) continue;
   for (const item of await entries(dir)) {
    if (!item.isDirectory()||item.isSymbolicLink()) continue;
    const hash=kind==='media'&&mediaKey.test(item.name)?item.name.slice(-64):item.name;
    if (!sha256.test(hash)) continue;
    const group={kind,folder:path.join(dir,item.name),projects:[...(assetRefs.get(hash)?.keys()??[])]};
    if (!includesKind(kinds,group)) continue;
    if (!await safeAsset(hash)) {target(group,'原素材或工程引用需保留');continue;}
    const keep=kind==='inputs'&&((blobRefs.get(hash)??[]).some(job=>!completed.has(job))||unknownSharedRefs);
    target(group,keep?'任务仍需使用或引用待核实':undefined);
   }
  }
  for (const job of jobs) {
   if (!completed.has(job)) continue;
   const projects=[job.manifest.projectId??''];
   if (kinds.has('artifacts')) target({kind:'artifacts',folder:job.artifacts,projects});
   if (kinds.has('temp')) target({kind:'temp',folder:job.temp,projects});
   if (kinds.has('inputs')&&job.manifest.assets.length) {
    let safe=true;
    for (const asset of job.manifest.assets) if (!await recoverable(asset.sha256,asset)) {safe=false;break;}
    target({kind:'inputs',folder:job.inputs,projects},safe?undefined:'原素材需保留');
   }
  }
  if (kinds.has('matching')||kinds.has('shared')) for (const type of matchingFolders) {
   const folder=path.join(layout.matching,type);
   for (const unit of await entries(folder)) {
    if (unit.isSymbolicLink()) continue;
    const base=path.join(folder,unit.name),parent=`${type}/${unit.name}`;
    const nested=type==='regions'&&['features-v2','results-v1'].includes(unit.name);
    const candidates=nested?(await entries(base)).filter(item=>!item.isSymbolicLink()).map(item=>({folder:path.join(base,item.name),key:`${parent}/${item.name}`})):[{folder:base,key:parent}];
    for (const candidate of candidates) {
     const refs=taskRefs.get('matching/'+candidate.key)??[];
     const group:CacheGroup={kind:'matching',folder:candidate.folder,projects:[...new Set(refs.map(job=>job.manifest.projectId??''))]};
     const unknown=unknownSharedRefs||legacy.has(candidate.key)||legacy.has(parent)||!refs.length;
     target(group,unknown?'引用待核实':refs.some(job=>!completed.has(job))?'其他工程引用或任务仍需使用':undefined);
    }
   }
  }
  const groups:PlannedGroup[]=[];
  const byFolder=new Map<string,FileEntry[]>();
  if(indexed){
   for(const file of indexed){
    for(let current=file.file;inside(layout.root,current);current=path.dirname(current)){
     const found=byFolder.get(current);
     if(found)found.push(file);
     else byFolder.set(current,[file]);
    }
   }
  }
  for (const group of targets) {
   if (!indexed&&!await exists(group.folder)) continue;
   if (!indexed) await this.verifyPath(group.folder);
   const files=indexed?byFolder.get(group.folder)??[]:await filesIn(group.folder);
   if (files.length) groups.push({...group,files});
  }
  for (const group of groups.filter(isShared)) references.push({
   name:path.basename(group.folder),projects:group.projects.filter(Boolean),bytes:uniqueBytes(group.files,true)
  });
  return {root:layout.root,groups,preview:summarizeCache(groups,[...kinds],retained,references)};
 }
 async clear(plan: CleanupPlan,onProgress?:(progress:CacheProgress)=>void): Promise<CacheResult> {
  if (!samePath(plan.root,this.layout.root)) throw Error('缓存位置已改变，请重新预览。');
  const removed:FileEntry[]=[];
  let failed=0;
  let processed=0;
  const visited=new Set<string>();
  const total=plan.preview.files;
  const removedLinks=new Map<string,number>();
  onProgress?.({processed,total});
  for (const group of plan.groups) {
   const dirs=new Set<string>();
   for (const entry of group.files) {
    if (visited.has(entry.file)) continue;
    visited.add(entry.file);
    try {
     await this.verifyPath(entry.file);
     const stat=await statFile(entry.file);
     if (!stat.isFile()||fileIdentity(stat,entry.file)!==entry.id||Number(stat.size)!==entry.size||String(stat.mtimeNs)!==entry.stamp) throw Error('缓存文件已改变。');
     await fs.unlink(entry.file);
     const previous=removedLinks.get(entry.id)??0;
     removed.push({...entry,links:Number(stat.nlink)+previous});
     removedLinks.set(entry.id,previous+1);
     for (let parent=path.dirname(entry.file);samePath(parent,group.folder)||inside(group.folder,parent);parent=path.dirname(parent)) dirs.add(parent);
    } catch { failed++; }
    processed++;
    onProgress?.({processed,total});
   }
   for (const dir of [...dirs].sort((a,b)=>b.length-a.length)) await fs.rmdir(dir).catch(()=>{});
  }
  return {files:removed.length,bytes:uniqueBytes(removed,true),failed};
 }
 async move(parent:string,browserSession?:string) {
  const target=path.join(await fs.realpath(parent),'SyncCut-cache');
  const source=this.layout.root;
  if (samePath(source,target)) return '已在所选缓存目录。';
  if (inside(source,target)||inside(target,source)||inside(this.dataRoot,target)||inside(target,this.dataRoot)||await exists(target)) throw Error('请选择可建立独立 SyncCut-cache 子目录的位置。');
  await this.verifyPath(source);
  const activeBrowser=browserSession&&samePath(path.dirname(browserSession),source)?browserSession:undefined;
  const temporary=target+'.'+randomUUID()+'.moving';
  const copied=new Map<string,string>();
  let ready=false;
  async function copyFolder(from:string,to:string) {
   await fs.mkdir(to);
   for (const item of await entries(from)) {
    const old=path.join(from,item.name),next=path.join(to,item.name);
    if(activeBrowser&&samePath(old,activeBrowser))continue;
    if (item.isSymbolicLink()) throw Error('缓存中含有链接目录，已保留原位置。');
    if (item.isDirectory()) {await copyFolder(old,next);continue;}
    if (!item.isFile()) throw Error('缓存中含有未知文件类型。');
    const stat=await statFile(old),id=fileIdentity(stat,old);
    const previous=copied.get(id);
    if (previous) await fs.link(previous,next);
    else {
     try {await fs.link(old,next);}
     catch (error:any) {
      if (!['EXDEV','EPERM','ENOTSUP','EACCES'].includes(error.code)) throw error;
      await fs.copyFile(old,next);
      if (await digest(old)!==await digest(next)) throw Error('文件校验失败：'+item.name);
      await fs.utimes(next,Number(stat.atimeMs)/1000,Number(stat.mtimeMs)/1000);
     }
     copied.set(id,next);
    }
   }
  }
  try {
   await copyFolder(source,temporary);
   if (await exists(target)) throw Error('目标目录已存在。');
   await fs.rename(temporary,target);
   ready=true;
   await atomicJson(this.preference,{root:target,browserFrom:browserSession});
  } catch (error) {
   await fs.rm(ready?target:temporary,{recursive:true,force:true}).catch(()=>{});
   throw error;
  }
  this.layout.root=target;
  try {
   if(activeBrowser){
    for(const item of await entries(source)){
     const old=path.join(source,item.name);
     if(!samePath(old,activeBrowser))await fs.rm(old,{recursive:true});
    }
   }else await fs.rm(source,{recursive:true});
   return browserSession?'媒体缓存已迁移。重启同频剪后，程序缓存也会切换到新位置。':'缓存已迁移。';
  }
  catch {return `缓存已切换到新位置，仍有文件留在 ${source}。`;}
 }
 private async verifyPath(file:string) {
  const root=this.layout.root;
  if ((!samePath(file,root)&&!inside(root,file))||!samePath(await fs.realpath(file),file)) throw Error('缓存位置不在应用的实际目录内。');
 }
}
