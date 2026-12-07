import {regionSearchSchema,type RegionSearch} from '../shared/regions';
import {spawn,type ChildProcess} from 'node:child_process';
import * as fs from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {matching,matchSettingsSchema,defaultMatchSettings,type MatchSettings} from '../shared/match';
import type {ProjectService} from './project-service';
import {atomicJson} from './storage';
import {unmatchedScope,scopeInRange} from '../shared/match-scope';
import {cacheId,readJson,type CacheLayout,type TaskFolder} from './cache-layout';

export class MatchService {
 private child?:ChildProcess;private request:any;private job?:TaskFolder;private cancelled=false;private completion:Promise<void>=Promise.resolve();
 constructor(readonly service:ProjectService,readonly config:{root:string;python:string;worker:string;layout?:CacheLayout}){}
 get active(){return matching(this.service.matchTask)}
 private clockStart:number|null=null;
 private previousElapsed=0;
 private startClock(reset:boolean){
  const task=this.service.matchTask!;
  this.clockStart=performance.now();this.previousElapsed=reset?0:task.elapsedMs??0;
  task.elapsedMs=this.previousElapsed;
 }
 private stopClock(){
  this.updateElapsed();this.clockStart=null;
 }
 private updateElapsed(){
  if(this.clockStart!==null&&this.service.matchTask)this.service.matchTask.elapsedMs=this.previousElapsed+Math.floor(performance.now()-this.clockStart);
 }
 private publish(){this.updateElapsed();this.service.emit()}
 private organizedRequest(r:any, job:TaskFolder){
  const layout=this.config.layout!;
  const withPts=(asset:any)=>{if(!cacheId(asset.id))throw Error('匹配素材编号无效。');return {...asset,ptsPath:path.join(job.resume,asset.id+'.pts.json')}};
  return {...r,payload:{...r.payload,reference:withPts(r.payload.reference),sources:r.payload.sources.map(withPts),jobRoot:layout.tasksRoot,jobDir:job.folder,cacheRoot:layout.matching,reportPath:layout.report(job.manifest.jobId),ffmpeg:this.service.media.config.ffmpeg}};
 }
 async refresh(){
  if(this.active)return;const p=this.service.project;if(!p){this.service.matchTask=null;return}
  if(this.service.matchTask?.projectId===p.id&&this.service.matchTask.revision===p.revision)return;this.service.matchTask=null;this.request=undefined;this.job=undefined;
  const layout=this.config.layout;
  if(layout){
   const requests:{job:TaskFolder;r:any;time:number}[]=[];
   for(const job of await layout.jobs(p.id)){
    if(job.manifest.status==='cleared'||p.matchRuns.some(r=>r.id===job.manifest.jobId))continue;
    try{const r=await readJson(job.request);if(r.projectId===p.id&&r.revision===p.revision&&r.jobId===job.manifest.jobId)requests.push({job,r:this.organizedRequest(r,job),time:(await fs.stat(job.request)).mtimeMs})}catch{/* incomplete request */}
   }
   const latest=requests.sort((a,b)=>b.time-a.time)[0];
   if(latest){this.job=latest.job;this.restoreTask(latest.r,latest.job.log)}else this.publish();
   return;
  }
  let files:string[]=[];try{files=(await fs.readdir(this.config.root)).filter(n=>n.endsWith('.request.json'))}catch{return}
  const requests=[];for(const name of files){try{const r=JSON.parse(await fs.readFile(path.join(this.config.root,name),'utf8'));if(r.projectId===p.id&&r.revision===p.revision&&path.resolve(r.payload.jobRoot)===path.resolve(this.config.root)&&/^[a-zA-Z0-9_-]+$/.test(r.jobId)&&!p.matchRuns.some(x=>x.id===r.jobId))requests.push({r,time:(await fs.stat(path.join(this.config.root,name))).mtimeMs})}catch{/* incomplete request */}}
  requests.sort((a,b)=>b.time-a.time);if(!requests.length){this.publish();return}const r=requests[0].r;this.restoreTask(r,path.join(this.config.root,r.jobId+'.log'));
 }
 private restoreTask(r:any,logPath:string){
  const message=r.payload.enginePath||r.payload.proxyResolution?'旧任务可使用内置匹配引擎重新计算':'发现中断的匹配任务，可校验缓存后继续';
  this.request=r;this.service.matchTask={id:r.jobId,projectId:r.projectId,revision:r.revision,status:'cancelled',stage:'recovery',completed:0,total:4,message,resumable:true,logPath};this.publish();
 }
 async start(revision:number,settings?:MatchSettings,options:{unmatchedOnly?:boolean;baseRunId?:string;region?:RegionSearch}={}){
  settings=matchSettingsSchema.parse(settings??defaultMatchSettings);
  if(this.active)throw Error('已有匹配任务正在运行。');this.service.expect(revision);const p=this.service.project!;
  const a=p.assets.find(a=>a.id===p.referenceAssetId),sources=p.assets.filter(a=>a.role==='B'&&a.enabled);
  if(!a||!sources.length)throw Error('请先导入 A 并勾选至少一个 B。');if([a,...sources].some(a=>a.status!=='online'))throw Error('匹配素材离线或已变化，请先重新关联。');
  const region=options.region?regionSearchSchema.parse(options.region):undefined;if(region&&region.aEndUs>a.durationUs)throw Error('区域范围超出 A 时长');
  let scope=options.unmatchedOnly?unmatchedScope(p,options.baseRunId):undefined;if(scope&&region)scope=scopeInRange(scope,region.aStartUs,region.aEndUs);if(scope&&!scope.ranges.length)throw Error(region?'所选 A 范围已全部采用，无需补配。':'当前 A 时间线已全部采用，无需补配。');
  this.cancelled=false;this.request=undefined;const id=randomUUID();
  const layout=this.config.layout;
  if(layout)this.job=await layout.createJob(p.id,revision,[a,...sources].map(asset=>({path:asset.path,...asset.fingerprint})),id);
  else await fs.mkdir(this.config.root,{recursive:true});
  this.service.matchTask={id,projectId:p.id,revision,status:'preparing',stage:'prepare',completed:0,total:4,progress:0,message:'准备素材时间戳',resumable:false,logPath:this.job?.log??path.join(this.config.root,id+'.log')};this.startClock(true);this.publish();
  try{
   await fs.access(this.config.python);await fs.access(this.config.worker);const assets=[];
   for(const asset of [a,...sources]){
    if(!cacheId(asset.id))throw Error('匹配素材编号无效。');
    const pts=await this.service.media.frames(asset);
    const ptsPath=this.job?path.join(this.job.resume,asset.id+'.pts.json'):path.join(this.config.root,id+'-'+asset.id+'.pts.json');
    await atomicJson(ptsPath,pts);
    assets.push({id:asset.id,path:asset.path,sha256:asset.fingerprint.sha256,ptsPath,
     videoStreamIndex:asset.videoStreamIndex,sourceStartUs:asset.sourceStartUs,frameCount:asset.frameCount,
     durationUs:asset.durationUs,width:asset.width,height:asset.height});
   }
   this.request={protocolVersion:1,requestId:randomUUID(),jobId:id,operation:'match.start',projectId:p.id,revision,payload:{reference:assets[0],sources:assets.slice(1),jobRoot:this.config.root,cacheRoot:path.join(this.service.media.config.cacheDir,'matching-v1'),ffmpeg:this.service.media.config.ffmpeg,...(region?{region}:{}),settings,...(scope?{scope}:{})}};
   if(this.cancelled){this.stopClock();this.service.matchTask!.status='cancelled';await this.job?.update('interrupted');this.publish();return}await this.launch(false);
  }catch(e){this.stopClock();this.service.matchTask!.status='failed';this.service.matchTask!.message=String(e);await this.job?.update('interrupted').catch(console.warn);this.publish();throw e}
 }
 async resume(){
  if(this.active||!this.request||!this.service.matchTask?.resumable)throw Error('没有可以续跑的任务。');
  this.service.expect(this.request.revision);if(this.service.project?.id!==this.request.projectId)throw Error('项目已切换，请重新匹配。');
  if(this.config.layout){
   const current=(await this.config.layout.jobs(this.request.projectId)).find(job=>job.manifest.jobId===this.request.jobId);
   if(!current||current.manifest.status==='cleared')throw Error('原任务缓存已经清理，请重新匹配。');
   this.job=current;this.service.matchTask!.logPath=current.log;
  }
  this.cancelled=false;await this.launch(true);
 }
 private async launch(resume:boolean){
  const task=this.service.matchTask!,job=this.job,source=job?this.organizedRequest(this.request,job):this.request;
  const payload={...source.payload,settings:matchSettingsSchema.parse(source.payload.settings??defaultMatchSettings)};
  delete payload.proxyResolution;delete payload.proxyToolKey;delete payload.enginePath;
  if(!payload.region)payload.frameInput='source';
  const request={...source,payload,parentPid:process.pid,requestId:randomUUID(),operation:resume?'match.resume':'match.start'},requestFile=job?.request??path.join(this.config.root,task.id+'.request.json');
  await fs.mkdir(path.dirname(task.logPath),{recursive:true});await atomicJson(requestFile,request);await job?.update('running');task.status='running';if(resume)this.startClock(false);task.message=resume?'核对完整阶段缓存':'启动匹配';task.completed=0;task.progress=0;task.resumable=false;this.publish();
  const env={...process.env,OMP_NUM_THREADS:'4',OPENBLAS_NUM_THREADS:'4',PATH:path.dirname(this.service.media.config.ffmpeg)+path.delimiter+process.env.PATH};
  if(job)Object.assign(env,{TEMP:job.temp,TMP:job.temp,TMPDIR:job.temp});
  const log=createWriteStream(task.logPath,{flags:'a'}),child=spawn(this.config.python,['-E','-s','-B','-X','utf8','-u',request.payload.region?path.join(path.dirname(this.config.worker),'region_worker.py'):this.config.worker,requestFile],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});this.child=child;
  let buffer='',sequence=0,terminal='',failure='';child.stderr!.pipe(log);child.stdout!.setEncoding('utf8');
  child.stdout!.on('data',(text:string)=>{buffer+=text;if(buffer.length>1024*1024){failure='匹配进度数据异常';void this.cancel();return}
   let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line.trim())continue;
    try{const e=JSON.parse(line);if(e.jobId!==task.id||e.requestId!==request.requestId||e.revision!==request.revision||e.projectId!==request.projectId||!Number.isSafeInteger(e.sequence)||e.sequence<=sequence)throw Error('任务身份或事件顺序不一致');sequence=e.sequence;if(Number.isSafeInteger(e.workerPid)&&e.workerPid>0)task.workerPid=e.workerPid;
     if(['failed','completed','cancelled'].includes(e.type)){terminal=e.type;if(e.error)failure=e.error}
     if(!this.cancelled){if(e.type!=='cache'){task.stage=String(e.stage);task.completed=Number(e.completed)||0;task.total=Number(e.total)||4}if(Number.isFinite(e.progress))task.progress=Math.max(task.progress??0,Math.min(99,Math.max(0,e.progress)));task.message=String(e.message??e.error??'匹配中');this.publish()}
    }catch(e){failure='无法读取匹配进度：'+String(e);void this.cancel()}
   }
  });
  child.on('error',e=>{failure=e.message});
  log.on('error',error=>console.warn('匹配日志写入失败：',error));
  this.completion=new Promise(resolve=>child.once('close',async code=>{
   log.end();this.child=undefined;
   try{
    if(this.cancelled){task.status=failure?'failed':'cancelled';task.message=failure||'匹配已取消，可从完整阶段继续'}
    else if(code!==0||terminal!=='completed')throw Error(failure||'匹配进程未正常完成，请检查日志后重试。');
    else{const report=await readJson(this.config.layout?.report(task.id)??path.join(this.config.root,task.id,'match-run.json'));await this.service.run('记录匹配报告',async()=>this.service.addMatchRun(report,request.projectId,request.revision));task.status='completed';task.progress=100;task.message='匹配完成，请审核候选后生成草稿'}
   }catch(e){task.status='failed';task.message=String(e)}
   finally{this.stopClock();await job?.update(task.status==='completed'?'completed':'interrupted').catch(console.warn);task.resumable=['cancelled','failed'].includes(task.status)&&this.service.project?.id===request.projectId&&this.service.project?.revision===request.revision;this.publish();resolve()}
  }));
 }
 async cancel(){
  if(!this.active)return;this.cancelled=true;const task=this.service.matchTask!;task.status='cancelling';task.message='正在停止匹配进程';this.publish();const child=this.child;
  if(child?.pid){if(process.platform==='win32')await new Promise<void>((resolve,reject)=>{const killer=spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});killer.on('error',reject);killer.on('close',code=>code===0||child.exitCode!==null?resolve():reject(Error('未能停止匹配进程，请稍后重试')))});else child.kill();await this.completion}
 }
 async settled(){await this.completion}
}
