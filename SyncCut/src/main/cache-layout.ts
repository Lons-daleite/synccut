import * as fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {atomicJson} from './storage';

export const cacheId = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9_-]{1,100}$/i.test(id);
export const mediaKey = /^v1-[a-f0-9]{12}-[a-f0-9]{64}$/;
export const sha256 = /^[a-f0-9]{64}$/;
export const samePath = (a: string, b: string) => !path.relative(a, b);
export function inside(root: string, candidate: string) {
 const rel = path.relative(root, candidate);
 return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
export async function entries(dir: string) {
 try { return await fs.readdir(dir, {withFileTypes:true}); }
 catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
}
export async function exists(file: string) {
 try { await fs.lstat(file); return true; }
 catch (error: any) { if (error.code === 'ENOENT') return false; throw error; }
}
export async function readJson(file: string) {
 return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}
export async function moveFile(source: string, target: string) {
 if (!await exists(source)) return;
 if (await exists(target)) throw Error(`缓存迁移发现同名内容：${target}`);
 await fs.mkdir(path.dirname(target), {recursive:true});
 await fs.rename(source, target);
}

export interface CacheAsset {sha256:string; path:string; size?:number; mtimeMs?:number}
export interface TaskManifest {
 version:1; jobId:string; projectId:string|null; revision:number|null; createdAt:string;
 lastUsedAt:string; status:'preparing'|'running'|'completed'|'interrupted'|'unknown'|'cleared';
 assets:CacheAsset[]; legacy?:boolean;
}

export class TaskFolder {
 constructor(readonly folder: string, readonly manifest: TaskManifest) {}
 get resume() { return path.join(this.folder, 'resume'); }
 get request() { return path.join(this.resume, 'request.json'); }
 get inputs() { return path.join(this.folder, 'inputs'); }
 get artifacts() { return path.join(this.folder, 'artifacts'); }
 get temp() { return path.join(this.folder, 'temp'); }
 get log() { return path.join(this.temp, 'match.log'); }
 get refs() { return path.join(this.resume, 'shared-refs.json'); }
 async update(status: TaskManifest['status']) {
  const updated = {...this.manifest, status, lastUsedAt:new Date().toISOString()};
  await atomicJson(path.join(this.folder, 'manifest.json'), updated);
  Object.assign(this.manifest, updated);
 }
}

export class CacheLayout {
 constructor(public root: string, public dataRoot: string) {}
 get media() { return path.join(this.root, 'shared', 'media-index'); }
 get filmstrip() { return path.join(this.root, 'shared', 'filmstrip'); }
 get inputs() { return path.join(this.root, 'shared', 'inputs'); }
 get matching() { return path.join(this.root, 'shared', 'matching'); }
 get tasksRoot() { return path.join(this.root, 'tasks'); }
 get reports() { return path.join(this.dataRoot, 'match-reports'); }
 get legacyKeys() { return path.join(this.root, 'legacy-shared.json'); }
 report(jobId: string) {
  if (!cacheId(jobId)) throw Error('匹配任务编号无效。');
  return path.join(this.reports, jobId, 'match-run.json');
 }
 taskFolder(manifest: TaskManifest) {
  if (!cacheId(manifest.jobId) || (manifest.projectId !== null && !cacheId(manifest.projectId))) throw Error('缓存任务编号无效。');
  const timestamp = new Date(manifest.createdAt).toISOString().replace(/[:.]/g, '-');
  return new TaskFolder(path.join(this.tasksRoot, manifest.projectId ?? '_unassigned', `${timestamp}_${manifest.jobId}`), manifest);
 }
 async createJob(projectId: string, revision: number, assets: CacheAsset[], jobId = randomUUID()) {
  const now = new Date().toISOString();
  const job = this.taskFolder({version:1,jobId,projectId,revision,createdAt:now,lastUsedAt:now,status:'preparing',assets});
  if (await exists(job.folder)) throw Error('缓存任务目录已经存在。');
  await job.update('preparing');
  await Promise.all([job.resume, job.inputs, job.artifacts, job.temp].map(dir => fs.mkdir(dir, {recursive:true})));
  return job;
 }
 async jobs(projectId?: string, strict=false) {
  if (projectId && !cacheId(projectId)) return [];
  const partitions = projectId ? [projectId] : (await entries(this.tasksRoot)).filter(e => e.isDirectory() && !e.isSymbolicLink() && cacheId(e.name)).map(e => e.name);
  const jobs: TaskFolder[] = [];
  for (const partition of partitions) {
   const projectDir = path.join(this.tasksRoot, partition);
   if (!await exists(projectDir) || !(await fs.lstat(projectDir)).isDirectory()) continue;
   for (const entry of await entries(projectDir)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const folder = path.join(projectDir, entry.name);
    try {
     const manifest: TaskManifest = await readJson(path.join(folder, 'manifest.json'));
     if (manifest.version !== 1 || !Array.isArray(manifest.assets) || !samePath(this.taskFolder(manifest).folder, folder)) throw Error('任务清单无效');
     jobs.push(new TaskFolder(folder, manifest));
    } catch (error) { if (strict) throw Error('任务清单无法核验：'+folder,{cause:error}); }
   }
  }
  return jobs;
 }
}
