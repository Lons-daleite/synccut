import {spawn} from 'node:child_process';
import {WorkQueue} from './work-queue';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {assetSchema,type MediaAsset} from '../shared/model';
import {buildFrameIndex} from './frame-index';
import {type CacheLayout,inside,mediaKey} from './cache-layout';
import {WaveformPeaks} from './waveform';
import type {RunMediaJob} from './media-background';
import {appEnvironment} from './user-data';

export interface MediaConfig {ffprobe:string;ffmpeg:string;cacheDir:string;indexProbe?:string;layout?:CacheLayout}
interface ExecuteOptions {onLine?:(line:string)=>void;onBytes?:(chunk:Buffer)=>void;onStderrLine?:(line:string)=>void;idleTimeoutMs?:number;signal?:AbortSignal}
export async function execute(file:string,args:string[],maxBytes=64*1024*1024,options:ExecuteOptions={}):Promise<string>{
 options.signal?.throwIfAborted();
 const started=Date.now();
 const diagnostic=(code:unknown)=>{const log=appEnvironment('DIAGNOSTICS');if(log)void fs.appendFile(log,JSON.stringify({binary:path.basename(file),args,started,elapsedMs:Date.now()-started,code})+'\n').catch(()=>{})};
 return new Promise((resolve,reject)=>{
  const p=spawn(file,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});let text='',error='',stderrLine='',size=0,failed:Error|undefined;
  const fail=(e:Error)=>{if(failed)return;failed=e;clearTimeout(timer);p.kill()};
  const timer=setTimeout(()=>fail(Error('媒体读取长时间没有进展，请检查文件是否损坏或磁盘是否可用。')),options.idleTimeoutMs??120000);
  const abort=()=>fail(Error('媒体任务已取消。'));
  options.signal?.addEventListener('abort',abort,{once:true});
  if(!options.onBytes)p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');
  p.stdout.on('data',(chunk:string|Buffer)=>{if(failed)return;timer.refresh();
   try{if(typeof chunk!=='string')options.onBytes!(chunk);
   else if(options.onLine){
    text+=chunk;let end:number;while((end=text.indexOf('\n'))>=0){options.onLine(text.slice(0,end).replace(/\r$/,''));text=text.slice(end+1)}
    if(Buffer.byteLength(text)>maxBytes)throw Error('媒体单行数据超出读取上限。');
   }else{size+=Buffer.byteLength(chunk);if(size>maxBytes)throw Error('媒体元数据超出读取上限。');text+=chunk}}
   catch(e){fail(e instanceof Error?e:Error(String(e)))}
  });
  p.stderr.on('data',(chunk:string)=>{if(failed)return;error=(error+chunk).slice(-4000);
   if(options.onStderrLine){timer.refresh();try{
    stderrLine+=chunk;let end:number;while((end=stderrLine.indexOf('\n'))>=0){options.onStderrLine(stderrLine.slice(0,end).replace(/\r$/,''));stderrLine=stderrLine.slice(end+1)}
    if(Buffer.byteLength(stderrLine)>maxBytes)throw Error('媒体单行数据超出读取上限。');
   }catch(e){fail(e instanceof Error?e:Error(String(e)))}}
  });
  p.on('error',e=>{failed??=Error(`无法启动媒体组件：${e.message}`)});
  p.on('close',code=>{
   clearTimeout(timer);options.signal?.removeEventListener('abort',abort);diagnostic(failed?.message??code);
   if(failed){reject(failed);return}
   if(code!==0){reject(Error(`媒体读取失败：${error||'退出码 '+code}`));return}
   try{if(options.onStderrLine&&stderrLine)options.onStderrLine(stderrLine);if(options.onLine&&text)options.onLine(text);resolve(options.onLine?'':text)}catch(e){reject(e)}
  });
 });
}
export async function fingerprint(file:string,onProgress?:(fraction:number)=>void):Promise<MediaAsset['fingerprint']>{
 const stat=await fs.stat(file);if(!stat.isFile()||!stat.size)throw Error('文件为空或不是普通文件。');
 const handle=await fs.open(file,'r');const quick=createHash('sha256').update(String(stat.size));
 try{for(const position of new Set([0,Math.max(0,Math.floor(stat.size/2)-32768),Math.max(0,stat.size-65536)])){
  const buffer=Buffer.alloc(Math.min(65536,stat.size-position));const {bytesRead}=await handle.read(buffer,0,buffer.length,position);quick.update(buffer.subarray(0,bytesRead));
 }}finally{await handle.close()}
 const full=createHash('sha256');let read=0;for await(const chunk of createReadStream(file,{highWaterMark:4*1024*1024})){full.update(chunk);read+=chunk.length;onProgress?.(read/stat.size)}
 const after=await fs.stat(file);if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw Error('文件在读取时发生变化，请稍后重新导入。');
 return {size:stat.size,mtimeMs:stat.mtimeMs,quickHash:quick.digest('hex'),sha256:full.digest('hex')};
}
const numberUs=(value:unknown)=>Math.round(Number(value)*1e6);
function rational(value:string){const [num,den]=value.split('/').map(Number);if(!Number.isSafeInteger(num)||!Number.isSafeInteger(den)||num<=0||den<=0)throw Error('无法读取有效视频帧率。');return {num,den}}

export class MediaService {
 private version?:string;
 private indexDecoder?:Promise<{file:string;version:string}|null>;
 private filmstripWork=new WorkQueue<string>(1);
 private waveformWork=new WorkQueue<string>(1);
 private filmstripFrames=new Map<string,Promise<number[]>>();
 private frameLoads=new Map<string,Promise<number[]>>();
 private clearing=false;
 constructor(readonly config:MediaConfig,private background?:RunMediaJob,private executeProcess=execute){}
 async maintain<T>(action:()=>Promise<T>){
  if(this.clearing)throw Error('正在整理缓存。');this.clearing=true;
  try{
   await Promise.allSettled([...this.frameLoads.values()]);
   await Promise.all([this.filmstripWork.idle(),this.waveformWork.idle()]);
   return await action();
  }finally{this.filmstripFrames.clear();this.clearing=false}
 }
 async cacheUsage(){
  const size=async(dir:string):Promise<number>=>{let bytes=0;for(const item of await fs.readdir(dir,{withFileTypes:true}).catch(()=>[])){
   const file=path.join(dir,item.name);if(item.isSymbolicLink())continue;if(item.isDirectory())bytes+=await size(file);else if(item.isFile())bytes+=(await fs.stat(file).catch(()=>({size:0}))).size;
  }return bytes};
  let indexBytes=0,thumbnailBytes=0,matchingBytes=0;for(const item of await fs.readdir(this.config.cacheDir,{withFileTypes:true}).catch(()=>[])){
   if(!item.isDirectory()||item.isSymbolicLink())continue;
   if(item.name==='filmstrip-v1')thumbnailBytes+=await size(path.join(this.config.cacheDir,item.name));
   else if(item.name==='matching-v1')matchingBytes+=await size(path.join(this.config.cacheDir,item.name));
   else if(/^v1-[a-f0-9]{12}-[a-f0-9]{64}$/.test(item.name))indexBytes+=await size(path.join(this.config.cacheDir,item.name));
  }return {path:this.config.cacheDir,indexBytes,thumbnailBytes,matchingBytes};
 }
 async clearCache(scope:'thumbnails'|'media'|'matching'){
  if(this.clearing)throw Error('正在清理缓存。');this.clearing=true;
  try{
   await Promise.allSettled([this.filmstripWork.idle(),this.waveformWork.idle(),...this.frameLoads.values()]);
   const root=await fs.realpath(this.config.cacheDir).catch(()=>path.resolve(this.config.cacheDir));
   for(const item of await fs.readdir(root,{withFileTypes:true}).catch(()=>[])){
    const selected=scope==='matching'?item.name==='matching-v1':item.name==='filmstrip-v1'||scope==='media'&&/^v1-[a-f0-9]{12}-[a-f0-9]{64}$/.test(item.name);
    if(!selected)continue;
    if(item.isSymbolicLink()||!item.isDirectory())continue;
    const target=await fs.realpath(path.join(root,item.name));if(path.dirname(target)!==root)throw Error('缓存位置不在应用缓存目录内。');
    await fs.rm(target,{recursive:true,force:true});
   }
   this.filmstripFrames.clear();
  }finally{this.clearing=false}
 }
 private fastDecoder(){return this.indexDecoder??=Promise.resolve().then(async()=>{
  const file=this.config.indexProbe??path.join(path.dirname(this.config.ffprobe),'ffprobe-index.exe');
  try{await fs.access(file);const [help,version]=await Promise.all([this.executeProcess(file,['-hide_banner','-h','full']),this.executeProcess(file,['-version'])]);
   return /-skip_pred\s/.test(help)?{file,version:version.split('\n')[0]}:null;
  }catch{return null}
 })}
 private async signature(){if(this.version)return this.version;
  const fast=await this.fastDecoder();const versions=await Promise.all([this.executeProcess(this.config.ffprobe,['-version']),this.executeProcess(this.config.ffmpeg,['-version'])]);
  return this.version=createHash('sha256').update(JSON.stringify(['index-routing-v1',...versions.map(v=>v.split('\n')[0]),fast?.version??null])).digest('hex').slice(0,12);
 }
 async musicInfo(file:string){
  if(path.extname(file).toLowerCase()!=='.mp3')throw Error('请选择 MP3 音乐文件。');
  const data=JSON.parse(await this.executeProcess(this.config.ffprobe,['-v','error','-show_streams','-show_format','-of','json',file]));
  const audio=data.streams.find((s:any)=>s.codec_type==='audio'&&s.codec_name==='mp3');
  const durationUs=numberUs(audio?.duration??data.format?.duration),sampleRate=Number(audio?.sample_rate);
  if(!audio||!Number.isSafeInteger(durationUs)||durationUs<=0||!Number.isInteger(sampleRate)||sampleRate<=0)throw Error('无法读取 MP3 音轨或时长。');
  return {durationUs,sampleRate,audioStreamIndex:Number(audio.index)};
 }
 async probeMusic(file:string,assetId:string=randomUUID()):Promise<MediaAsset>{
  const real=await fs.realpath(file),before=await fingerprint(real);
  const {durationUs,sampleRate,audioStreamIndex}=await this.musicInfo(real);
  const after=await fingerprint(real);
  if(before.sha256!==after.sha256||before.mtimeMs!==after.mtimeMs)throw Error('音乐文件已变化，请重新选择。');
  // MP3 has no project timestamp origin. The decoder exposes its first audible sample at zero.
  return {id:assetId,role:'music',path:real,name:path.basename(real),note:'',enabled:true,fingerprint:after,durationUs,sourceStartUs:0,
   videoStreamIndex:null,audioStreamIndex,fpsNum:1,fpsDen:1,width:1,height:1,sampleRate,audioStartUs:0,rotation:0,colorSpace:null,
   frameCount:1,variableFrameRate:false,ptsIndexRef:'',thumbnailRef:null,status:'online'};
 }
 async probe(file:string,role:'A'|'B',assetId:string=randomUUID(),onProgress?:(message:string)=>void):Promise<MediaAsset>{
  let lastProgress=0;const progress=(message:string,force=false)=>{if(force||Date.now()-lastProgress>=1000){lastProgress=Date.now();onProgress?.(message)}};
  progress('校验素材内容',true);
  const real=await fs.realpath(file),fp=await fingerprint(real,fraction=>progress(`校验素材内容 ${Math.floor(fraction*100)}%`));
  const key=`v1-${await this.signature()}-${fp.sha256}`;
  const folder=path.join(this.config.layout?.media??this.config.cacheDir,key);await fs.mkdir(folder,{recursive:true});
  const metaPath=path.join(folder,'metadata.json');let info:Record<string,unknown>|undefined;
  try{const parsed=JSON.parse(await fs.readFile(metaPath,'utf8'));const pts=JSON.parse(await fs.readFile(path.join(folder,'pts.json'),'utf8'));
   if(parsed.indexValidation===2&&Array.isArray(pts)&&pts.length===parsed.frameCount&&pts.every((x:unknown)=>Number.isSafeInteger(x)))info=parsed;
  }catch{/* incomplete cache is rebuilt */}
  if(!info){
   progress('读取媒体信息',true);
   const data=JSON.parse(await this.executeProcess(this.config.ffprobe,['-v','error','-show_streams','-show_format','-of','json',real]));
   const video=data.streams.find((s:any)=>s.codec_type==='video'&&s.disposition?.attached_pic!==1);
   if(!video)throw Error('该文件没有可用的视频流。');
   const audio=data.streams.find((s:any)=>s.codec_type==='audio');
   const rate=rational(video.avg_frame_rate!=='0/0'?video.avg_frame_rate:video.r_frame_rate);
   const nominal=Math.round(1e6*rate.den/rate.num),expectedDuration=numberUs(video.duration??data.format?.duration);
   progress('建立逐帧索引 · 0 帧',true);
   const decoder=await this.fastDecoder();
   const index=await buildFrameIndex({...this.config,fastProbe:decoder?.file??null},real,video,nominal,this.executeProcess,(count,timestamp)=>{
    progress(`建立逐帧索引 · ${count.toLocaleString()} 帧${expectedDuration>0?' · '+Math.min(99,Math.floor(timestamp/expectedDuration*100))+'%':''}`);
   },message=>progress(message,true));
   const {pts,start,lastDuration,variableFrameRate}=index;
   const lastRaw=start+pts.at(-1)!,streamEnd=numberUs(video.start_time??start/1e6)+numberUs(video.duration);
   const finalDuration=lastDuration>0?lastDuration:Number.isFinite(streamEnd)&&streamEnd>lastRaw?streamEnd-lastRaw:pts.length>1?pts.at(-1)!-pts.at(-2)!:nominal;
   progress('生成素材缩略图',true);
   const thumb=path.join(folder,'thumbnail.jpg');let thumbnailRef:string|null=`${key}/thumbnail.jpg`;
   try{await this.executeProcess(this.config.ffmpeg,['-y','-v','error','-i',real,'-map',`0:${video.index}`,'-frames:v','1','-vf','scale=480:270:force_original_aspect_ratio=decrease','-q:v','4',thumb])}catch{thumbnailRef=null}
   info={indexValidation:2,indexRoute:index.route,...(index.fallbackReason?{indexFallbackReason:index.fallbackReason}:{}),durationUs:pts.at(-1)!+finalDuration,sourceStartUs:start,videoStreamIndex:video.index,audioStreamIndex:audio?.index??null,
    fpsNum:rate.num,fpsDen:rate.den,width:video.width,height:video.height,sampleRate:audio?Number(audio.sample_rate):null,
    audioStartUs:audio?numberUs(audio.start_time??0):null,rotation:Number(video.side_data_list?.find((s:any)=>s.rotation!==undefined)?.rotation??video.tags?.rotate??0),colorSpace:video.color_space??null,
    frameCount:pts.length,variableFrameRate,ptsIndexRef:`${key}/pts.json`,thumbnailRef};
   await this.writeCache(path.join(folder,'pts.json'),pts);
   await this.writeCache(metaPath,info);
  }
  return assetSchema.parse({...info,id:assetId,role,path:real,name:path.basename(real),note:'',enabled:true,fingerprint:fp,status:'online'});
 }
 private async writeCache(target:string,data:unknown){const temp=target+'.'+randomUUID()+'.tmp';try{await fs.writeFile(temp,JSON.stringify(data));await fs.rename(temp,target)}finally{await fs.rm(temp,{force:true})}}
 cachePath(ref:string){
  const layout=this.config.layout;
  if(layout){
   const [key,name,extra]=ref.split('/');
   if(!mediaKey.test(key)||extra!==undefined||!['thumbnail.jpg','pts.json'].includes(name))throw Error('缓存路径无效。');
   return path.join(layout.media,key,name);
  }
  const candidate=path.resolve(this.config.cacheDir,ref);if(!inside(this.config.cacheDir,candidate))throw Error('缓存路径无效。');return candidate;
 }
 async thumbnail(asset:MediaAsset){
  if(this.clearing)return null;
  if(!asset.thumbnailRef)return null;
  const cached=this.cachePath(asset.thumbnailRef);
  if((await fs.stat(cached).catch(()=>null))?.size)return cached;
  return this.filmstrip(asset,0);
 }
 async filmstrip(asset:MediaAsset,timeUs:number,signal?:AbortSignal):Promise<string>{
  if(this.clearing)throw Error('正在清理缓存，请稍后重试。');
  if(!Number.isSafeInteger(timeUs)||timeUs<0||timeUs>=asset.durationUs)throw Error('缩略图时间超出素材范围。');
  const stat=await fs.stat(asset.path);
  if(stat.size!==asset.fingerprint.size||stat.mtimeMs!==asset.fingerprint.mtimeMs)throw Error('素材已变更。');
  const hash=asset.fingerprint.sha256;
  let frames=this.filmstripFrames.get(hash);
  if(!frames){frames=this.frames(asset);this.filmstripFrames.set(hash,frames);void frames.catch(()=>this.filmstripFrames.delete(hash))}
  const pts=await frames;let lo=0,hi=pts.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(pts[mid]<=timeUs)lo=mid+1;else hi=mid}
  if(this.clearing)throw Error('正在整理缓存，请稍后重试。');
  const frame=Math.max(0,lo-1),folder=this.config.layout?path.join(this.config.layout.filmstrip,hash):this.cachePath(`filmstrip-v1/${hash}`),target=path.join(folder,`${frame}.jpg`);
  try{if((await fs.stat(target)).size>0)return target}catch{/* generate missing frame */}
  if(this.clearing)throw Error('正在整理缓存，请稍后重试。');
  return this.filmstripWork.run(target,async()=>{
   try{if((await fs.stat(target)).size>0)return target}catch{/* check again after waiting */}
   const temp=path.join(folder,`${frame}-${randomUUID()}.jpg`);
   try{
    await fs.mkdir(folder,{recursive:true});
    const file=this.config.ffmpeg;
    const args=['-y','-v','error','-threads','1','-seek_timestamp','1','-ss',((asset.sourceStartUs+pts[frame])/1e6).toFixed(6),'-i',asset.path,'-map',`0:${asset.videoStreamIndex}`,'-frames:v','1','-filter_threads','1','-vf','scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2','-q:v','5',temp];
    if(this.background)await this.background({kind:'extract',file,args});
    else await this.executeProcess(file,args);
    if(!(await fs.stat(temp)).size)throw Error('未能生成缩略图。');
    await fs.rename(temp,target);return target;
   }finally{await fs.rm(temp,{force:true})}
  },signal);
 }
 async waveform(asset:MediaAsset,signal?:AbortSignal):Promise<string>{
  const stream=asset.audioStreamIndex,rate=asset.sampleRate;
  if(this.clearing||stream===null||rate===null)throw Error('无法读取素材波形。');
  const verify=async()=>{
   const stat=await fs.stat(asset.path);
   if(stat.size!==asset.fingerprint.size||stat.mtimeMs!==asset.fingerprint.mtimeMs)throw Error('素材已变更。');
  };
  await verify();
  if(this.clearing)throw Error('正在整理缓存，请稍后重试。');
  const spanUs=Math.max(0,asset.durationUs+asset.sourceStartUs-(asset.audioStartUs??asset.sourceStartUs));
  const root=this.config.layout?.filmstrip??this.cachePath('filmstrip-v1');
  const folder=path.join(root,asset.fingerprint.sha256,'waveform-v1');
  const target=path.join(folder,`${stream}-${spanUs}.bin`);
  const cached=async()=>(await fs.stat(target).catch(()=>null))?.size;
  if(await cached())return target;
  if(this.clearing)throw Error('正在整理缓存，请稍后重试。');
  return this.waveformWork.run(target,async()=>{
   if(await cached())return target;
   if(this.background){
    await this.background({kind:'waveform',config:this.config,asset});
    return target;
   }
   const peaks=new WaveformPeaks(rate,spanUs);
   if(spanUs>0)await this.executeProcess(this.config.ffmpeg,['-nostdin','-v','error','-threads','1','-i',asset.path,'-map',`0:${stream}`,'-vn','-sn','-dn','-t',(spanUs/1e6).toFixed(6),'-filter_threads','1','-af',`aresample=${rate}:async=1,asetpts=N/SR/TB`,'-ac','2','-f','s16le','pipe:1'],0,{onBytes:chunk=>peaks.add(chunk)});
   await verify();
   await fs.mkdir(folder,{recursive:true});
   const temp=path.join(folder,randomUUID()+'.tmp');
   try{await fs.writeFile(temp,peaks.encode());await fs.rename(temp,target);return target}
   finally{await fs.rm(temp,{force:true})}
  },signal);
 }
 frames(asset:MediaAsset):Promise<number[]>{
  if(asset.role==='music')return Promise.reject(Error('音乐素材没有视频帧。'));
  if(this.clearing)return Promise.reject(Error('正在清理缓存，请稍后重试。'));
  const key=asset.fingerprint.sha256,existing=this.frameLoads.get(key);if(existing)return existing;
  const job=this.readFrames(asset).finally(()=>this.frameLoads.delete(key));this.frameLoads.set(key,job);return job;
 }
 private async readFrames(asset:MediaAsset):Promise<number[]>{
  try{const meta=JSON.parse(await fs.readFile(path.join(path.dirname(this.cachePath(asset.ptsIndexRef)),'metadata.json'),'utf8'));if(meta.indexValidation!==2)throw Error('索引需要重新核验');return JSON.parse(await fs.readFile(this.cachePath(asset.ptsIndexRef),'utf8'))}catch{
   if(asset.role==='music')throw Error('音乐素材没有视频帧。');
   if(this.background){
    const ref=await this.background({kind:'reindex',config:this.config,asset});
    if(!ref)throw Error('后台未能重建帧索引。');
    return JSON.parse(await fs.readFile(this.cachePath(ref),'utf8'));
   }
   const reprobed=await this.probe(asset.path,asset.role,asset.id);
   if(reprobed.fingerprint.sha256!==asset.fingerprint.sha256)throw Error('素材已变更，不能沿用旧时间轴。');
   return JSON.parse(await fs.readFile(this.cachePath(reprobed.ptsIndexRef),'utf8'));
  }
 }
}
