import * as fs from 'node:fs/promises';
import path from 'node:path';
import {atomicJson} from './storage';
import {CacheLayout, cacheId, entries, exists, inside, mediaKey, moveFile, readJson, sha256, type TaskManifest} from './cache-layout';

interface Move {from:string;to:string}
interface LegacyMigration {version:1; root:string; moves:Move[]; manifests:TaskManifest[]; shared:string[]; done?:boolean}

export async function migrateLegacyCache(layout: CacheLayout) {
 const file = path.join(layout.dataRoot, 'cache-migration-v1.json');
 const plan = await exists(file) ? await readJson(file) as LegacyMigration : await planMigration(layout);
 if (plan.done) return plan;
 if (plan.version !== 1 || plan.root !== layout.root) throw Error('缓存迁移位置发生变化，请恢复上次迁移的位置。');
 await atomicJson(file, plan);
 for (const {from,to} of plan.moves) {
  if (!inside(layout.dataRoot, from) || !(inside(layout.root, to) || inside(layout.reports, to))) throw Error('缓存迁移位置超出同频剪的数据目录。');
  if (!await exists(from) && !await exists(to)) throw Error(`迁移源和目标都不存在：${from}`);
  await moveFile(from,to);
 }
 for (const manifest of plan.manifests) {
  const job = layout.taskFolder(manifest);
  const stored = path.join(job.folder,'manifest.json');
  if (!await exists(stored)) await atomicJson(stored,manifest);
 }
 await atomicJson(layout.legacyKeys, plan.shared);
 const legacyJobs = path.join(layout.dataRoot,'match-jobs');
 for (const manifest of plan.manifests) {
  const dir = path.join(legacyJobs,manifest.jobId);
  if (await exists(dir) && (await entries(dir)).length === 0) await fs.rmdir(dir);
 }
 for (const rel of ['media-cache/matching-v1/inputs','media-cache/matching-v1','media-cache','match-jobs']) {
  const dir = path.join(layout.dataRoot,rel);
  if (await exists(dir) && (await entries(dir)).length === 0) await fs.rmdir(dir);
 }
 plan.done = true;
 await atomicJson(file,plan);
 return plan;
}

async function planMigration(layout: CacheLayout): Promise<LegacyMigration> {
 const plan: LegacyMigration = {version:1,root:layout.root,moves:[],manifests:[],shared:[]};
 const media = path.join(layout.dataRoot,'media-cache');
 const jobs = path.join(layout.dataRoot,'match-jobs');
 const archives = path.join(layout.dataRoot,'cache-catalog','已归档文件.json');
 const oldArchives: (Move & {jobId:string;kind:string})[] = await exists(archives) ? await readJson(archives) : [];
 const stage = (from:string,to:string) => plan.moves.push({from,to});
 for (const entry of await entries(media)) {
  const source = path.join(media,entry.name);
  if (entry.isSymbolicLink()) continue;
  if (entry.name === 'filmstrip-v1' && entry.isDirectory()) stage(source,layout.filmstrip);
  else if (mediaKey.test(entry.name) && entry.isDirectory()) stage(source,path.join(layout.media,entry.name));
  else if (entry.name === 'matching-v1' && entry.isDirectory()) {
   for (const group of await entries(source)) {
    const groupPath = path.join(source,group.name);
    if (group.isSymbolicLink()) continue;
    if (group.name === 'inputs' && group.isDirectory()) {
     for (const file of await entries(groupPath)) {
      if (file.isSymbolicLink()) continue;
      const id = path.parse(file.name).name;
      const target = file.isFile() && sha256.test(id) ? path.join(layout.inputs,id,file.name) : path.join(layout.root,'legacy-unclassified','inputs',file.name);
      stage(path.join(groupPath,file.name),target);
     }
    } else {
     stage(groupPath,path.join(layout.matching,group.name));
     for (const item of await entries(groupPath).catch(error=>{if (error.code === 'ENOTDIR') return []; throw error;})) {
      plan.shared.push(`${group.name}/${item.name}`);
     }
    }
   }
  } else stage(source,path.join(layout.root,'legacy-unclassified','media',entry.name));
 }
 const top = await entries(jobs);
 const ids = new Set(top.filter(e=>e.isDirectory()&&!e.isSymbolicLink()&&cacheId(e.name)).map(e=>e.name));
 for (const entry of top) {
  const match = entry.isFile() && /^([a-z0-9_\-]+)\.request\.json$/i.exec(entry.name);
  if (match && cacheId(match[1])) ids.add(match[1]);
 }
 const covered = new Set<string>();
 for (const id of ids) {
  const dir = path.join(jobs,id);
  const reportPath = path.join(dir,'match-run.json');
  const requestPath = path.join(jobs,id+'.request.json');
  const request = await readJson(requestPath).catch(()=>null);
  const report = await readJson(reportPath).catch(()=>null);
  const chosen = request?.jobId === id ? request : report?.id === id ? report : null;
  const projectId = cacheId(chosen?.projectId) ? chosen.projectId : null;
  const time = (await fs.stat(dir).catch(()=>fs.stat(requestPath))).birthtime.toISOString();
  const assets = [request?.payload?.reference,...(Array.isArray(request?.payload?.sources)?request.payload.sources:[])].flatMap(a=>sha256.test(a?.sha256) && typeof a.path === 'string' ? [{sha256:a.sha256,path:a.path}] : []);
  for (const hash of Object.values(report?.inputFingerprints??{})) {
   if (typeof hash==='string'&&sha256.test(hash)&&!assets.some(asset=>asset.sha256===hash)) assets.push({sha256:hash,path:''});
  }
  const manifest: TaskManifest = {version:1,jobId:id,projectId,revision:Number.isSafeInteger(chosen?.revision)?chosen.revision:null,createdAt:time,lastUsedAt:time,status:report?.status==='completed'?'completed':request?.jobId===id?'interrupted':'unknown',assets,legacy:true};
  const job = layout.taskFolder(manifest);
  plan.manifests.push(manifest);
  async function register(from: string,to: string) {
   if (!await exists(from)) return;
   if ((await fs.lstat(from)).isSymbolicLink()) return;
   stage(from,to); covered.add(from);
  }
  await register(requestPath,job.request);
  await register(path.join(jobs,id+'.log'),job.log);
  for (const entry of top) {
   if (!entry.isFile() || !entry.name.startsWith(id+'-') || !entry.name.endsWith('.pts.json')) continue;
   const assetId = entry.name.slice(id.length+1,-'.pts.json'.length);
   if (cacheId(assetId)) await register(path.join(jobs,entry.name),path.join(job.resume,assetId+'.pts.json'));
  }
  for (const entry of await entries(dir)) {
   const target = entry.name === 'inputs' ? job.inputs : entry.name === 'artifacts' ? job.artifacts :
    entry.name === 'match-run.json' ? layout.report(id) : /^(config\.toml|step[1-4]\.complete\.json)$/.test(entry.name) ? path.join(job.resume,entry.name) :
    /^(frame-candidates|verified)\.json$/.test(entry.name) ? path.join(job.artifacts,entry.name) : path.join(job.temp,entry.name);
   await register(path.join(dir,entry.name),target);
  }
  for (const archive of oldArchives.filter(a=>a.jobId===id)) {
   if (!inside(path.join(layout.dataRoot,'cache-catalog','已归档'),archive.to)) continue;
   await register(archive.to,path.join(job.temp,'archived',path.basename(archive.to)));
  }
 }
 for (const entry of top) {
  const from = path.join(jobs,entry.name);
  if (entry.isSymbolicLink() || covered.has(from) || ids.has(entry.name)) continue;
  stage(from,path.join(layout.root,'legacy-unclassified','jobs',entry.name));
 }
 return plan;
}
