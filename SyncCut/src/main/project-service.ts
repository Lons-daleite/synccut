import {Worker} from 'node:worker_threads';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createProject,projectSchema,type Project,type MediaAsset,type ViewState,type RecoveryChoice} from '../shared/model';
import {matchRunSchema,type MatchRun,type MatchTask,type Candidate} from '../shared/match';
import {MediaService,fingerprint} from './media';
import {parseProject,atomicJson,projectExtension,legacyProjectExtension,projectFileName} from './storage';
import {cacheId,exists} from './cache-layout';
import {applyTimeline,timelineSnapshot,validateTimeline,type TimelineEdit,type TimelineSnapshot} from '../shared/timeline';
import {bClips,freeBPair} from '../shared/tracks';
import {compactAccepted,candidateRange,candidateTimingValid} from '../shared/candidates';
import {clipRate} from '../shared/clip-timing';
import type {ViewUpdate} from '../shared/view-update';
import {exporting,type ExportTask} from '../shared/export';
import {musicInsertion} from '../shared/composition';

interface Recovery {project:Project;savedPath:string|null;savedAt:string}
export class ProjectService {
 private reportVersion=0;private sentReportVersion=-1;private sequence=0;
 private undoStack:TimelineSnapshot[]=[];private redoStack:TimelineSnapshot[]=[];
 private clearHistory(){this.undoStack=[];this.redoStack=[];this.reportVersion++}
 matchTask:MatchTask|null=null;
 private exportTasks=new Map<string,ExportTask>();
 private lastExportTask:ExportTask|null=null;
 exportTaskFor(projectId=this.project?.id){return projectId?this.exportTasks.get(projectId)??null:null}
 publishExportTask(task:ExportTask){this.exportTasks.set(task.projectId,task);this.lastExportTask=task;this.emit()}
 project:Project|null=null;filePath:string|null=null;dirty=false;recoveryAt:string|null=null;busy:string|null=null;
 private notice:string|null=null;
 private nextNoticeId=0;
 private transientNoticeId:number|undefined;

 private setNotice(message:string|null,transient=false){
  this.notice=message;
  this.transientNoticeId=transient?++this.nextNoticeId:undefined;
 }
 private recoveryEpoch=new Map<string,number>();
 private recoveryJobs=new Map<string,Promise<void>>();
 private timer?:ReturnType<typeof setTimeout>;private pending=Promise.resolve();private recoveryMap=new Map<string,Recovery>();
 constructor(readonly media:MediaService,readonly recoveryDir:string,private publish:(s:ViewState)=>void=()=>{},readonly autosaveMs=30000){}
 private view():ViewState{
  const task=this.lastExportTask;
  const backgroundExportTask=task&&exporting(task)&&task.projectId!==this.project?.id?{projectId:task.projectId,projectName:task.projectName}:null;
  return {project:this.project,filePath:this.filePath,dirty:this.dirty,recoveryAt:this.recoveryAt,busy:this.busy,notice:this.notice,transientNoticeId:this.transientNoticeId,
   matchTask:this.matchTask,exportTask:this.exportTaskFor(),backgroundExportTask,canUndo:this.undoStack.length>0,canRedo:this.redoStack.length>0,recoveries:[...this.recoveryMap.values()].map(r=>({id:r.project.id,name:r.project.name,revision:r.project.revision,updatedAt:r.savedAt,savedPath:r.savedPath} satisfies RecoveryChoice))};
 }
 state():ViewState{return structuredClone(this.view())}
 update(full=false):ViewUpdate {
  const {project,...state}=this.view();
  let compact:ViewUpdate['project']=null;
  if(project){
   const {matchRuns,...rest}=project;
   compact=rest;
   if(full||this.sentReportVersion!==this.reportVersion)compact.matchRuns=matchRuns;
  }
  this.sentReportVersion=this.reportVersion;
  return {sequence:++this.sequence,reportVersion:this.reportVersion,state,project:compact};
 }
 onUpdate?: (update:ViewUpdate)=>void;
 emit(){if(this.onUpdate)this.onUpdate(this.update());else this.publish(this.state())}
 async run<T>(label:string,task:()=>Promise<T>):Promise<T>{
  const result=this.pending.then(async()=>{this.busy=label;this.emit();try{return await task()}finally{this.busy=null;this.emit()}});
  this.pending=result.then(()=>{},()=>{});return result;
 }
 async initialize(){await fs.mkdir(this.recoveryDir,{recursive:true});for(const file of await fs.readdir(this.recoveryDir)){
  if(!file.endsWith('.recovery.json'))continue;
  try{const data=JSON.parse(await fs.readFile(path.join(this.recoveryDir,file),'utf8'));const project=parseProject(JSON.stringify(data.project),false);
   if(!/^[a-zA-Z0-9-]+$/.test(project.id)||file!==project.id+'.recovery.json'||typeof data.savedAt!=='string'||(data.savedPath!==null&&typeof data.savedPath!=='string'))continue;
   if(data.savedPath){
    if(path.extname(data.savedPath).toLowerCase()===legacyProjectExtension&&!await exists(data.savedPath)){
     const renamed=projectFileName(data.savedPath);
     try{if(parseProject(await fs.readFile(renamed,'utf8')).id===project.id)data.savedPath=renamed}catch{/* keep the original recovery reference */}
    }
    try{const saved=parseProject(await fs.readFile(data.savedPath,'utf8'));if(saved.id===project.id&&saved.revision>=project.revision)continue}catch{/* saved file missing/damaged, keep recovery */}
   }
   this.recoveryMap.set(project.id,{project,savedPath:data.savedPath,savedAt:data.savedAt});
  }catch{/* malformed recovery remains on disk for diagnosis, never overwrite */}
 }this.emit()}
 private current(){if(!this.project)throw Error('请先新建项目。');return this.project}
 expect(revision:number){if(this.current().revision!==revision)throw Error('项目已发生变化，请重新执行这次操作。')}
 private changed(timelineOnly=false){const p=this.current();p.revision++;p.updatedAt=new Date().toISOString();if(!timelineOnly){projectSchema.parse(p);this.reportVersion++}this.dirty=true;this.recoveryAt=null;this.schedule();this.emit()}
 private schedule(){clearTimeout(this.timer);this.timer=setTimeout(()=>{void this.autosave().catch(e=>{this.setNotice('恢复副本保存失败：'+e.message);this.emit()})},this.autosaveMs);this.timer.unref()}
 async newProject(name:string,volumes?:{a:number;b:number}){clearTimeout(this.timer);this.clearHistory();this.project=createProject(name,volumes);this.filePath=null;this.dirty=true;this.recoveryAt=null;this.setNotice(null);this.schedule();this.emit()}
 async importFiles(role:'A'|'B',files:string[],revision:number){
  this.expect(revision);const p=this.current();
  if(role==='B'&&!p.referenceAssetId)throw Error('请先导入 A 参考视频。');
  if(role==='A'&&(p.referenceAssetId||files.length!==1))throw Error(p.referenceAssetId?'当前项目已有 A。替换 A 请新建项目，避免覆盖现有匹配版本。':'A 只能导入一个视频。');
  const messages:string[]=[];let added=0;
  for(const file of files){try{
   const real=await fs.realpath(file);
   if(p.assets.some(a=>a.path.toLocaleLowerCase()===real.toLocaleLowerCase())){messages.push(`${path.basename(file)} 已在项目中`);continue}
   this.busy='读取 '+path.basename(file);this.emit();const asset=await this.media.probe(real,role,undefined,progress=>{this.busy=path.basename(file)+' · '+progress;this.emit()});
   const a=p.assets.find(a=>a.id===p.referenceAssetId);
   if(role==='B'&&a?.fingerprint.sha256===asset.fingerprint.sha256){messages.push(`${asset.name} 与 A 是同一内容，已排除`);continue}
   p.assets.push(asset);
   if(role==='A'){
    p.referenceAssetId=asset.id;
    for(const kind of ['video','audio'] as const){if(kind==='audio'&&asset.audioStreamIndex===null)continue;
     const track=p.tracks.find(t=>t.id===kind+'-a')!;const clip={id:randomUUID(),trackId:track.id,sourceAssetId:asset.id,groupId:null,linkGroupId:null,timelineStartUs:0,sourceInUs:0,durationUs:asset.durationUs,gain:1,note:''};
     p.clips.push(clip);track.clipIds.push(clip.id);
    }p.timelineRevision++;
   }else p.sourceAssetIds.push(asset.id);
   added++;
  }catch(e:any){messages.push(`${path.basename(file)}：${e.message}`)}}
  this.setNotice(`已导入 ${added} 个素材`+(messages.length?'；'+messages.join('；'):''),!messages.length);
  if(added)this.changed();else this.emit();return {added,messages};
 }
 async importMusic(file:string,startUs:number,revision:number){
  this.expect(revision);
  const p=this.current(),reference=p.assets.find(a=>a.id===p.referenceAssetId);
  if(!reference||startUs>=reference.durationUs)throw Error('请选择 A 视频范围内的音乐插入位置。');
  const asset=await this.media.probeMusic(file);this.expect(revision);
  const placement=musicInsertion(p.clips,startUs,asset.durationUs,reference.durationUs);
  if(placement.conflicts.length)throw Error('与已有音乐重叠，请换一个插入位置。');
  const next=structuredClone(p);
  const existing=next.assets.find(a=>a.role==='music'&&a.path===asset.path&&a.fingerprint.sha256===asset.fingerprint.sha256&&a.status==='online');
  if(!existing)next.assets.push(asset);
  let track=next.tracks.find(t=>t.id==='audio-music');
  if(!track){track={id:'audio-music',role:'music',kind:'audio',muted:false,locked:false,gain:1,clipIds:[]};next.tracks.push(track)}
  const clip:Project['clips'][number]={id:randomUUID(),trackId:track.id,sourceAssetId:(existing??asset).id,groupId:null,linkGroupId:null,
   timelineStartUs:startUs,sourceInUs:0,durationUs:placement.durationUs,gain:1,note:''};
  next.clips.push(clip);track.clipIds.push(clip.id);validateTimeline(next);
  this.undoStack.push(timelineSnapshot(p));this.redoStack=[];next.timelineRevision++;this.project=next;
  this.setNotice('已导入音乐',true);this.changed();
 }
 updateNote(id:string,note:string,revision:number){this.expect(revision);if(note.length>2000)throw Error('备注最多 2000 字。');const a=this.asset(id);if(a.note===note)return;a.note=note;this.changed()}
 updateEnabled(id:string,enabled:boolean,revision:number){this.expect(revision);const a=this.asset(id);if(a.role!=='B')throw Error('只有 B 素材可选择搜索范围。');if(a.enabled===enabled)return;a.enabled=enabled;this.changed()}
 remove(id:string,revision:number){this.expect(revision);const p=this.current(),a=this.asset(id);if(a.role==='A')throw Error('A 参考视频不能从当前项目删除。');if(p.matchRuns.some(r=>r.candidates.some(c=>c.sourceAssetId===id)))throw Error('匹配报告仍引用该素材，请在新项目中整理素材集合。');if(p.clips.some(c=>c.sourceAssetId===id))throw Error('该素材仍被时间线引用，请先处理引用片段。');p.assets=p.assets.filter(x=>x.id!==id);p.sourceAssetIds=p.sourceAssetIds.filter(x=>x!==id);this.changed()}
 asset(id:string):MediaAsset {const asset=this.current().assets.find(a=>a.id===id);if(!asset)throw Error('找不到该素材。');return asset}
 async relink(id:string,file:string,revision:number){this.expect(revision);const old=this.asset(id),candidate=await (old.role==='music'?this.media.probeMusic(file,id):this.media.probe(file,old.role,id));
  const identityFields=['durationUs','sourceStartUs','width','height','fpsNum','fpsDen','frameCount','videoStreamIndex','audioStreamIndex','sampleRate','audioStartUs','rotation'] as const;
  if(candidate.fingerprint.sha256!==old.fingerprint.sha256||identityFields.some(k=>candidate[k]!==old[k]))throw Error('所选文件与原素材内容或媒体参数不一致，已保留原关联。');
  if(this.current().assets.some(a=>a.id!==id&&a.path.toLocaleLowerCase()===candidate.path.toLocaleLowerCase()))throw Error('该路径已关联到另一素材，不能合并身份。');
  Object.assign(old,candidate,{note:old.note,enabled:old.enabled,relativePath:undefined});this.setNotice('素材已重新关联。',true);this.changed();
 }
 async save(file=this.filePath){const p=this.current();if(!file)throw Error('尚未选择项目保存位置。');if(!p.referenceAssetId)throw Error('请先导入一个 A 参考视频，再保存正式项目。');
  const target=path.resolve(file);if(path.extname(target).toLowerCase()!==projectExtension)throw Error('项目文件须使用 .bidui 扩展名。');
  const copy=structuredClone(p);for(const a of copy.assets)a.relativePath=path.relative(path.dirname(target),a.path);
  await atomicJson(target,copy,{backup:true,validate:parseProject});
  this.project=copy;this.filePath=target;this.dirty=false;this.recoveryAt=null;clearTimeout(this.timer);
  try{await this.discardRecovery(p.id);this.setNotice('项目已保存。',true)}catch{this.setNotice('项目已保存，但旧恢复副本未能清理。')}this.emit();
 }
 private unlockLegacyVideoTracks(project:Project){
  // Earlier versions exposed video locks. Clear them when opening a project so it remains editable.
  for(const track of [...project.tracks,...project.drafts.flatMap(d=>d.tracks??[])])if(track.kind==='video')track.locked=false;
 }
 async open(file:string){const next=parseProject(await fs.readFile(file,'utf8'));this.unlockLegacyVideoTracks(next);await this.checkAssets(next,file);await this.resolveMatchPaths(next);
  this.clearHistory();
  clearTimeout(this.timer);this.project=next;this.filePath=path.resolve(file);this.dirty=false;this.recoveryAt=null;this.setNotice(null);this.emit();
 }
 async openBackup(file:string){const next=parseProject(await fs.readFile(file+'.bak','utf8'));this.unlockLegacyVideoTracks(next);await this.checkAssets(next,file);await this.resolveMatchPaths(next);
  this.clearHistory();
  clearTimeout(this.timer);this.project=next;this.filePath=null;this.dirty=true;this.recoveryAt=null;this.setNotice('已打开上次成功版本。原项目未修改，请另存为新的项目文件。');this.schedule();this.emit();
 }
 private async checkAssets(p:Project,projectPath:string|null){for(const a of p.assets){
  let changed=false;const candidates=[...(projectPath&&a.relativePath?[path.resolve(path.dirname(projectPath),a.relativePath)]:[]),a.path];a.status='offline';
  for(const file of new Set(candidates)){try{const actual=await fingerprint(file);if(actual.sha256!==a.fingerprint.sha256){changed=true;continue}a.path=await fs.realpath(file);a.fingerprint=actual;a.status='online';break}catch{/* unavailable path */}}
  if(a.status!=='online'&&changed)a.status='changed';
 }}
 private async resolveMatchPaths(project:Project){
  const layout=this.media.config.layout;if(!layout||!project.matchRuns.length)return;
  const jobs=new Map((await layout.jobs(project.id)).map(job=>[job.manifest.jobId,job]));
  for(const run of project.matchRuns){
   if(!cacheId(run.id)||!await exists(layout.report(run.id)))continue;
   const job=jobs.get(run.id),name=path.basename(run.rawCandidatesPath);
   if(name==='match-run.json')run.rawCandidatesPath=layout.report(run.id);
   else if(job&&name==='coarse_match_results2.csv')run.rawCandidatesPath=path.join(job.artifacts,name);
   else if(job&&run.engine.name==='Video Alignment CPU'&&name==='verified.json')run.rawCandidatesPath=path.join(job.artifacts,'independent-v1',name);
  }
 }
 async recheck(){await this.checkAssets(this.current(),this.filePath);this.emit()}
 async autosave():Promise<void>{
  const p=this.project;if(!p||!this.dirty)return;
  const epoch=this.recoveryEpoch.get(p.id)??0,previous=this.recoveryJobs.get(p.id);
  if(previous){await previous;if(this.project?.id===p.id&&(this.recoveryEpoch.get(p.id)??0)===epoch)return this.autosave();return}
  const savedAt=new Date().toISOString();
  const recovery:Recovery={project:p,savedPath:this.filePath,savedAt};
  const job=new Promise<void>((resolve,reject)=>{
   const worker=new Worker(path.join(__dirname,'recovery-worker.cjs'),{workerData:{target:path.join(this.recoveryDir,p.id+'.recovery.json'),recovery}});
   let finished=false;
   worker.on('message',message=>{
    const valid=(this.recoveryEpoch.get(p.id)??0)===epoch;
    if(message.ready){worker.postMessage(valid);return}
    finished=true;
    if(message.error){if(valid)reject(Error(message.error));else resolve();return}
    if(valid){
     this.recoveryMap.set(p.id,message.recovery);
     if(this.project?.id===p.id&&this.project.revision===message.recovery.project.revision)this.recoveryAt=savedAt;
     this.emit();
    }
    resolve();
   });
   worker.on('error',reject);
   worker.on('exit',code=>{if(!finished)reject(Error('恢复写入提前退出：'+code))});
  });
  this.recoveryJobs.set(p.id,job);
  try{await job}finally{if(this.recoveryJobs.get(p.id)===job)this.recoveryJobs.delete(p.id)}
 }
 async restore(id:string){const record=this.recoveryMap.get(id);if(!record)throw Error('恢复副本不存在。');const p=structuredClone(record.project);this.unlockLegacyVideoTracks(p);await this.checkAssets(p,record.savedPath);await this.resolveMatchPaths(p);
  this.clearHistory();
  clearTimeout(this.timer);this.project=p;this.filePath=record.savedPath;this.dirty=true;this.recoveryAt=record.savedAt;this.setNotice('已载入恢复副本，请检查后保存。');this.schedule();this.emit();
 }
 async discardRecovery(id:string){this.recoveryEpoch.set(id,(this.recoveryEpoch.get(id)??0)+1);await this.recoveryJobs.get(id)?.catch(()=>{});if(!/^[a-zA-Z0-9-]+$/.test(id))throw Error('恢复记录 ID 无效。');await fs.rm(path.join(this.recoveryDir,id+'.recovery.json'),{force:true});this.recoveryMap.delete(id);this.emit()}
 async discardCurrent(){clearTimeout(this.timer);if(this.project)await this.discardRecovery(this.project.id);this.dirty=false;this.emit()}
 addMatchRun(value:unknown,projectId:string,revision:number){
  this.expect(revision);const p=this.current();if(p.id!==projectId)throw Error('项目已切换，匹配结果未写入当前项目。');
  const run=matchRunSchema.parse(value);if(run.projectId!==p.id||run.revision!==revision)throw Error('匹配报告版本不一致。');
  for(const [id,hash] of Object.entries(run.inputFingerprints))if(this.asset(id).fingerprint.sha256!==hash)throw Error('匹配素材内容已变化。');
  const a=this.asset(p.referenceAssetId!);for(const c of run.candidates){const source=this.asset(c.sourceAssetId);if(source.role!=='B'||c.matchRunId!==run.id||c.aEndUs>a.durationUs||!candidateTimingValid(c,c.playbackRate===undefined?undefined:source.durationUs))throw Error('匹配报告区间或来源无效。')}
  if(run.scope)for(const c of run.candidates)if(!run.scope.ranges.some(r=>c.aStartUs>=r.aStartUs&&c.aEndUs<=r.aEndUs))throw Error('补配候选越过了本次未匹配范围。');
  if(new Set(run.candidates.map(c=>c.id)).size!==run.candidates.length||p.matchRuns.some(r=>r.id===run.id))throw Error('重复匹配报告。');
  p.matchRuns.push({...run,createdAt:new Date().toISOString()});this.changed();
 }
 private assertCandidateRange(c:Candidate,p=this.current()){
  const a=p.assets.find(a=>a.id===p.referenceAssetId),b=p.assets.find(a=>a.id===c.sourceAssetId);
  if(!a||!b||b.role!=='B'||c.aStartUs<0||c.aEndUs> a.durationUs||c.aEndUs<=c.aStartUs||c.sourceInUs<0||!candidateTimingValid(c,b.durationUs))throw Error('候选区间越界或时长不一致，不能直接生成剪辑；请选择范围有效的候选。');
 }
 reviewCandidate(runId:string,candidateId:string,decision:'accepted'|'rejected'|'pending',revision:number,range:'stable'|'full'='full'){
  this.expect(revision);const run=this.current().matchRuns.find(r=>r.id===runId),c=run?.candidates.find(c=>c.id===candidateId);if(!run||!c)throw Error('候选不存在。');
  if(decision==='accepted'){
   const selected=candidateRange(c,range);this.assertCandidateRange(selected);
   for(const other of run.candidates){const used=candidateRange(other);if(other.id!==c.id&&other.regionId===c.regionId&&used.aStartUs<selected.aEndUs&&selected.aStartUs<used.aEndUs&&other.reviewState==='accepted')other.reviewState='pending'}
   c.adoptedRange=range;
  }
  c.reviewState=decision;this.changed();
 }
 private retainDraft(p:Project){const current=p.drafts.find(d=>d.id===p.activeDraftId);if(current){current.clips=structuredClone(bClips(p));current.tracks=structuredClone(p.tracks.filter(t=>t.role==='B'))}}
 reviewCandidates(runId:string,ids:string[],decision:'accepted'|'rejected'|'pending',revision:number,range:'stable'|'full'='full'){
  this.expect(revision);const p=structuredClone(this.current()),run=p.matchRuns.find(r=>r.id===runId);if(!run)throw Error('报告不存在。');
  const chosen=ids.map(id=>{const c=run.candidates.find(c=>c.id===id);if(!c)throw Error('候选不存在。');if(decision==='accepted')this.assertCandidateRange(candidateRange(c,range),p);return c}).sort((a,b)=>a.aStartUs-b.aStartUs);
  const effective=chosen.map(c=>candidateRange(c,range)).sort((a,b)=>a.aStartUs-b.aStartUs);
  if(decision==='accepted')for(let i=1;i<effective.length;i++)if(effective.slice(0,i).some(c=>c.regionId===effective[i].regionId&&c.aEndUs>effective[i].aStartUs))throw Error('采用范围互相重叠，请选择对应备选。');
  for(const c of chosen){
   if(decision==='accepted'){
    const selected=candidateRange(c,range);
    for(const other of run.candidates){const used=candidateRange(other);if(other.id!==c.id&&other.regionId===c.regionId&&used.aStartUs<selected.aEndUs&&selected.aStartUs<used.aEndUs&&other.reviewState==='accepted')other.reviewState='pending'}
    c.adoptedRange=range;
   }
   c.reviewState=decision;
  }
  this.project=p;this.changed();
 }
 private setDraft(p:Project,id:string){const draft=p.drafts.find(d=>d.id===id);if(!draft)throw Error('草稿版本不存在。');p.clips=[...p.clips.filter(c=>p.tracks.find(t=>t.id===c.trackId)?.role!=='B'),...structuredClone(draft.clips)];if(draft.tracks)p.tracks=[...p.tracks.filter(t=>t.role!=='B'),...structuredClone(draft.tracks)];else p.tracks=p.tracks.filter(t=>t.role!=='B'||['video-b','audio-b'].includes(t.id));for(const t of p.tracks.filter(t=>t.role==='B'))t.clipIds=p.clips.filter(c=>c.trackId===t.id).map(c=>c.id);p.activeDraftId=id;p.timelineRevision++}
 generateDraft(runId:string,revision:number){
  this.expect(revision);const p=structuredClone(this.current()),run=p.matchRuns.find(r=>r.id===runId);if(!run)throw Error('报告不存在。');
  if(run.region){this.generateRegionDraft(p,run);return}
  const reference=p.assets.find(a=>a.id===p.referenceAssetId);if(!reference||reference.status!=='online'||reference.fingerprint.sha256!==run.inputFingerprints[reference.id])throw Error('参考视频离线或已变化，请先重新关联原文件。');
  const accepted=run.candidates.filter(c=>c.reviewState==='accepted').map(c=>candidateRange(c)).sort((a,b)=>a.aStartUs-b.aStartUs);if(!accepted.length)throw Error('请先采用至少一个候选。');
  let retained:Project['clips']=[];
  if(run.scope){
   const scope=run.scope;if(scope.baseDraftId!==p.activeDraftId||scope.baseTimelineRevision!==p.timelineRevision)throw Error('补配后时间线已修改，请基于当前草稿重新补配，避免覆盖人工编辑。');
   for(const [id,hash] of Object.entries(scope.retainedFingerprints)){const asset=p.assets.find(a=>a.id===id);if(!asset||asset.status!=='online'||asset.fingerprint.sha256!==hash)throw Error('已保留片段的源素材离线或变化，请先重新关联。')}
   if(scope.baseDraftId)retained=structuredClone(bClips(p));
   else{const base=p.matchRuns.find(r=>r.id===scope.baseRunId);for(const id of scope.retainedCandidateIds){const c=base?.candidates.find(c=>c.id===id);if(!c||c.reviewState!=='accepted')throw Error('原报告的采用状态已改变，请重新补配。');accepted.push(candidateRange(c))}accepted.sort((a,b)=>a.aStartUs-b.aStartUs)}
  }
  for(const c of accepted)this.assertCandidateRange(c,p);
  const clips:Project['clips']=[...retained];let end=0;
  for(const parts of compactAccepted(accepted)){const first=parts[0],last=parts.at(-1)!,c=parts.length===1?first:{...first,aEndUs:last.aEndUs,sourceOutUs:first.sourceInUs+last.aEndUs-first.aStartUs};const source=p.assets.find(a=>a.id===c.sourceAssetId);if(!source||source.status!=='online'||source.fingerprint.sha256!==(run.inputFingerprints[source.id]??run.scope?.retainedFingerprints[source.id]))throw Error('候选素材离线或已变化。');
   if(c.aStartUs<end||c.sourceOutUs>source.durationUs)throw Error('已采用候选有重叠或越界。');end=c.aEndUs;
   const groupId=randomUUID(),linkGroupId=randomUUID();for(const kind of ['video','audio']){if(kind==='audio'&&source.audioStreamIndex===null)continue;clips.push({id:randomUUID(),trackId:kind+'-b',sourceAssetId:source.id,groupId,linkGroupId,timelineStartUs:c.aStartUs,sourceInUs:c.sourceInUs,durationUs:c.aEndUs-c.aStartUs,...(c.playbackRate&&{playbackRate:c.playbackRate}),gain:1,note:'',candidateId:c.id})}
  }
  this.retainDraft(p);const id=randomUUID();p.drafts.push({id,name:'草稿 '+(p.drafts.length+1),runId,clips,tracks:structuredClone(p.tracks.filter(t=>t.role==='B'))});this.setDraft(p,id);validateTimeline(p);const validated=projectSchema.parse(p);this.undoStack.push(timelineSnapshot(this.current()));this.redoStack=[];this.project=validated;this.setNotice(run.scope?'已生成补充草稿，已有片段与原版本保留。':'已生成新草稿，原版本保留。',true);this.changed();
 }
 private generateRegionDraft(p:Project,run:MatchRun){
  const accepted=run.candidates.filter(c=>c.reviewState==='accepted').map(c=>candidateRange(c)).sort((a,b)=>a.aStartUs-b.aStartUs);
  if(!accepted.length)throw Error('请先采用至少一个候选');
  const base=run.scope?p.matchRuns.find(r=>r.id===run.scope!.baseRunId):undefined;
  if(run.scope){
   const scope=run.scope;if(scope.baseDraftId!==p.activeDraftId||scope.baseTimelineRevision!==p.timelineRevision)throw Error('补配后时间线已修改，请基于当前草稿重新补配，避免覆盖人工编辑。');
   for(const [id,hash] of Object.entries(scope.retainedFingerprints)){const asset=p.assets.find(a=>a.id===id);if(!asset||asset.status!=='online'||asset.fingerprint.sha256!==hash)throw Error('已保留片段的源素材离线或变化，请先重新关联。')}
   if(!scope.baseDraftId)for(const id of scope.retainedCandidateIds){const c=base?.candidates.find(c=>c.id===id);if(!c||c.reviewState!=='accepted')throw Error('原报告的采用状态已改变，请重新补配。');accepted.push(candidateRange(c))}
   accepted.sort((a,b)=>a.aStartUs-b.aStartUs);
  }
  const reference=p.assets.find(a=>a.id===p.referenceAssetId)!;if(reference.status!=='online'||reference.fingerprint.sha256!==run.inputFingerprints[reference.id])throw Error('参考素材已变化');
  this.retainDraft(p);const clips=structuredClone(bClips(p));
  for(const c of accepted){this.assertCandidateRange(c,p);const source=p.assets.find(a=>a.id===c.sourceAssetId)!;if(source.status!=='online'||source.fingerprint.sha256!==(run.inputFingerprints[source.id]??run.scope?.retainedFingerprints[source.id]))throw Error('候选素材已变化');
   // Multiple regions can detect the very same source. Do not duplicate its sound.
   if(clips.some(x=>x.sourceAssetId===c.sourceAssetId&&x.sourceInUs===c.sourceInUs&&x.timelineStartUs===c.aStartUs&&x.durationUs===c.aEndUs-c.aStartUs&&clipRate(x)===clipRate(c)))continue;
   const pair=freeBPair(p,clips,c.aStartUs,c.aEndUs,randomUUID),groupId=randomUUID(),linkGroupId=randomUUID();
   for(const t of pair){if(t.kind==='audio'&&source.audioStreamIndex===null)continue;clips.push({id:randomUUID(),trackId:t.id,sourceAssetId:source.id,groupId,linkGroupId,timelineStartUs:c.aStartUs,sourceInUs:c.sourceInUs,durationUs:c.aEndUs-c.aStartUs,...(c.playbackRate&&{playbackRate:c.playbackRate}),gain:1,muted:t.kind==='audio'&&!t.muted,note:run.region!.regions.find(r=>r.id===c.regionId)?.name??base?.region?.regions.find(r=>r.id===c.regionId)?.name??'',candidateId:c.id})}
  }
  const id=randomUUID();p.drafts.push({id,name:'区域补充 '+(p.drafts.length+1),runId:run.id,clips,tracks:structuredClone(p.tracks.filter(t=>t.role==='B'))});this.setDraft(p,id);validateTimeline(p);this.undoStack.push(timelineSnapshot(this.current()));this.redoStack=[];this.project=projectSchema.parse(p);this.setNotice('区域结果已加入新草稿，新增音频默认静音。',true);this.changed();
 }
 switchDraft(id:string,revision:number){this.expect(revision);const p=structuredClone(this.current());this.retainDraft(p);this.setDraft(p,id);const validated=projectSchema.parse(p);this.undoStack.push(timelineSnapshot(this.current()));this.redoStack=[];this.project=validated;this.changed()}
 async editTimeline(edit:TimelineEdit,revision:number){this.expect(revision);const p=this.current();let pts:number[]|undefined;if(edit.kind==='align'){const c=p.clips.find(x=>x.id===edit.clipId);if(!c)throw Error('片段不存在。');pts=await this.media.frames(this.asset(c.sourceAssetId));this.expect(revision)}const next=applyTimeline(p,edit,{pts});this.undoStack.push(timelineSnapshot(p));this.redoStack=[];next.timelineRevision++;this.project=next;this.setNotice(null);this.changed(true)}
 undoTimeline(redo:boolean,revision:number){this.expect(revision);const from=redo?this.redoStack:this.undoStack,to=redo?this.undoStack:this.redoStack;if(!from.length)throw Error(redo?'没有可重做操作。':'没有可撤销操作。');const p=this.current(),next={...p,...structuredClone(from.at(-1)!)};validateTimeline(next,false);to.push(timelineSnapshot(p));from.pop();next.timelineRevision++;this.project=next;this.setNotice(null);this.changed(true)}
 dispose(){clearTimeout(this.timer);for(const id of this.recoveryJobs.keys())this.recoveryEpoch.set(id,(this.recoveryEpoch.get(id)??0)+1)}
}
