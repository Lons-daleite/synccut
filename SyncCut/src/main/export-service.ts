import {spawn,type ChildProcess} from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {Project} from '../shared/model';
import {exportAudioTracks,exporting,type ExportSettings,type ExportTask} from '../shared/export';
import {buildExportPlan} from './export-plan';
import {fingerprint,type MediaConfig} from './media';
import {atomicJson} from './storage';

export class ExportService {
 task:ExportTask|null=null;private child?:ChildProcess;private cancelled=false;private completion:Promise<void>=Promise.resolve();private hardware=new Map<string,boolean>();
 constructor(readonly config:Pick<MediaConfig,'ffmpeg'|'ffprobe'>&{root:string},private publish:(task:ExportTask)=>void){}
 get active(){return exporting(this.task)}
 private emit(){this.publish(structuredClone(this.task!))}
 private check(){if(this.cancelled)throw Error('导出已取消')}
 async start(project:Project,outputPath:string,settings:ExportSettings,overwrite=false,afterVerified?:()=>Promise<string>){
  if(this.active)throw Error('已有导出任务正在运行。');
  await this.completion;
  const snapshot=structuredClone(project),id=randomUUID(),dir=path.join(this.config.root,id);let plan=buildExportPlan(snapshot,settings);
  const target=path.resolve(outputPath);if(path.extname(target).toLowerCase()!=='.'+settings.container)throw Error('输出扩展名与容器不一致。');
  let targetStat;try{targetStat=await fs.stat(target);if(!targetStat.isFile())throw Error('输出目标不是普通文件。');if(!overwrite)throw Error('输出文件已存在，请更换名称或确认覆盖。')}catch(e:any){if(e.code!=='ENOENT')throw e}
  for(const asset of snapshot.assets){if(path.resolve(asset.path).toLowerCase()===target.toLowerCase())throw Error('不能覆盖源素材。');if(targetStat){const stat=await fs.stat(asset.path).catch(()=>null);if(stat?.ino&&stat.ino===targetStat.ino&&stat.dev===targetStat.dev)throw Error('不能覆盖源素材或其硬链接。')}}
  await fs.mkdir(dir,{recursive:true});await atomicJson(path.join(dir,'snapshot.json'),snapshot);
  const audioTracks=exportAudioTracks(snapshot);
  this.cancelled=false;this.task={id,projectId:snapshot.id,projectName:snapshot.name,revision:snapshot.revision,status:'preparing',progress:0,message:'校验导出素材',outputPath:target,logPath:path.join(dir,'export.log'),snapshotHash:createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),settings,durationUs:plan.durationUs,audioClips:plan.audio.length,gains:{a:snapshot.tracks.find(t=>t.id==='audio-a')!.gain,b:snapshot.tracks.find(t=>t.id==='audio-b')!.gain},audioTracks};this.emit();
  const temp=path.join(path.dirname(target),`.${path.basename(target)}.${id}.partial.${settings.container}`);
  const started=performance.now(),timings:Record<string,number>={};let phase=started;
  const mark=(name:string)=>{timings[name]=performance.now()-phase;phase=performance.now()};
  this.completion=(async()=>{try{
   for(const asset of plan.assets){this.check();if((await fingerprint(asset.path)).sha256!==asset.fingerprint.sha256)throw Error('素材内容已变化：'+asset.name)}this.check();
   mark('sourceVerification');
   const sourceInfo=JSON.parse(await this.run(this.config.ffprobe,['-v','error','-show_streams','-of','json',plan.a.path]));
   const sourceVideo=sourceInfo.streams.find((s:any)=>s.index===plan.a.videoStreamIndex),mode=settings.videoMode??'auto';
   const copy=plan.copyEligible&&mode==='auto'&&sourceVideo?.codec_name===(settings.codec==='h264'?'h264':'hevc');
   let gpu=false;if(mode!=='cpu')gpu=await this.hasHardware(settings.codec);this.check();
   if(mode==='nvenc'&&!gpu)throw Error('当前 FFmpeg 或驱动不能使用 NVIDIA NVENC，请改用 CPU 编码。');
   const encoder=copy?'copy':gpu?(settings.codec==='h264'?'h264_nvenc':'hevc_nvenc'):(settings.codec==='h264'?'libx264':'libx265');
   this.task!.videoMode=copy?'copy':gpu?'nvenc':'cpu';this.task!.encoder=encoder;plan=buildExportPlan(snapshot,settings,copy);
   const filter=path.join(dir,'filters.txt');await fs.writeFile(filter,plan.filter,'utf8');await atomicJson(path.join(dir,'plan.json'),{...plan,encoder,assets:plan.assets.map(a=>({id:a.id,path:a.path,sha256:a.fingerprint.sha256}))});
   mark('prepareEncoder');this.task!.status='running';this.task!.message=copy?'保留 A 原画面，正在混合音轨':gpu?'正在使用 NVIDIA NVENC 编码':'正在使用 CPU 编码';this.emit();
   const videoOptions=copy?['-c:v','copy']:gpu?['-c:v',encoder,'-preset','p5','-rc','vbr','-cq',settings.quality==='high'?'18':'23','-b:v','0','-pix_fmt','yuv420p','-fps_mode:v','passthrough']:['-c:v',encoder,'-preset','fast','-crf',settings.quality==='high'?'18':'23','-pix_fmt','yuv420p','-fps_mode:v','passthrough','-threads','2'];
   const inputs=plan.assets.flatMap((a,i)=>[...(copy&&i===0?['-itsoffset',String(-a.sourceStartUs/1e6)]:[]),'-i',a.path]);
   const args=['-nostdin','-n','-v','error',...(copy?['-copyts']:[]),'-threads','2',...inputs,'-filter_complex_threads','1','-filter_complex_script',filter,'-map',copy?`0:${plan.a.videoStreamIndex}`:'[vout]','-map','[aout]',...videoOptions,'-c:a','aac','-b:a','256k','-ar','48000','-ac','2','-t',String(plan.durationUs/1e6),'-map_metadata','-1',...(settings.container==='mp4'?['-movflags','+faststart']:[]),'-progress','pipe:1','-nostats',temp];
   await atomicJson(path.join(dir,'command.json'),{binary:this.config.ffmpeg,args});
   await this.run(this.config.ffmpeg,args,line=>{const m=(copy?/^frame=(\d+)$/:/^out_time_us=(\d+)$/).exec(line);if(m){this.task!.progress=Math.max(this.task!.progress,Math.min(.97,Number(m[1])/(copy?plan.a.frameCount:plan.durationUs)*.97));this.emit()}});this.check();
   mark('render');this.task!.message='验证输出';this.task!.progress=.98;this.emit();
   const info=JSON.parse(await this.run(this.config.ffprobe,['-v','error','-show_streams','-show_format','-of','json',temp]));const v=info.streams.find((s:any)=>s.codec_type==='video'),a=info.streams.find((s:any)=>s.codec_type==='audio');
   const tolerance=Math.max(.1,2*plan.a.fpsDen/plan.a.fpsNum);if(!v||!a||Math.abs(Number(info.format.duration)-plan.durationUs/1e6)>tolerance)throw Error('输出流或时长验证失败，未替换旧文件。');
   const verify=['-nostdin','-v','error','-xerror'];let hardwareDecoded=false;
   if(gpu){try{await this.run(this.config.ffmpeg,[...verify,'-hwaccel','cuda','-hwaccel_output_format','cuda','-i',temp,'-map','0:v:0','-map','0:a:0','-f','null','-']);hardwareDecoded=true}catch{this.check()}}
   if(!hardwareDecoded)await this.run(this.config.ffmpeg,[...verify,'-i',temp,'-map','0:v:0','-map','0:a:0','-f','null','-']);this.check();mark('outputVerification');
   for(const asset of plan.assets){this.check();if((await fingerprint(asset.path)).sha256!==asset.fingerprint.sha256)throw Error('素材在导出期间发生变化：'+asset.name)}this.check();
   mark('finalSourceVerification');await atomicJson(path.join(dir,'verification.json'),{snapshotHash:this.task!.snapshotHash,probe:info,totalSamples:plan.totalSamples,decoded:true,hardwareDecoded,encoder});
   if(overwrite){let current;try{current=await fs.stat(target)}catch(e:any){if(e.code!=='ENOENT')throw e}if(targetStat&&(current?.size!==targetStat.size||current?.mtimeMs!==targetStat.mtimeMs))throw Error('目标文件在导出期间被修改，未覆盖。');await fs.rename(temp,target)}
   else{await fs.link(temp,target);await fs.unlink(temp)}
   let cleanup='';
   if(afterVerified){
    this.task!.cacheCleaning=true;this.task!.message='成片已验证，正在整理工程缓存';this.emit();
    try{cleanup=await afterVerified()}catch(e){cleanup='缓存未能清理：'+(e instanceof Error?e.message:String(e))}
    this.task!.cacheCleaning=false;
   }
   this.task!.status='completed';this.task!.progress=1;this.task!.message='导出完成';this.task!.cacheResult=cleanup||undefined;
  }catch(e){
   const task=this.task!;
   task.status=this.cancelled?'cancelled':'failed';
   task.message=this.cancelled?(targetStat?'已取消导出，已有文件已保留。':'已取消导出，未生成成片。'):'导出失败，未生成新成片。';
   if(!this.cancelled){task.error=String(e);await fs.appendFile(task.logPath,`\n${task.error}\n`).catch(()=>{})}
  }finally{timings.total=performance.now()-started;await atomicJson(path.join(dir,'timings.json'),timings).catch(()=>{});await fs.rm(temp,{force:true}).catch(()=>{});this.child=undefined;this.emit();await atomicJson(path.join(dir,'task.json'),this.task).catch(()=>{})}})();
 }
 private async hasHardware(codec:string){
  if(this.hardware.has(codec))return this.hardware.get(codec)!;
  let available=false;try{await this.run(this.config.ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','color=size=320x180:rate=30:duration=1','-frames:v','1','-c:v',codec==='h264'?'h264_nvenc':'hevc_nvenc','-f','null','-']);available=true}catch{this.check()}
  this.hardware.set(codec,available);return available;
 }
 private run(binary:string,args:string[],onLine?:(line:string)=>void):Promise<string>{
  this.check();return new Promise((resolve,reject)=>{const p=spawn(binary,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});this.child=p;let output='',partial='',error='';
   p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');p.stdout.on('data',(chunk:string)=>{if(onLine){partial+=chunk;let i;while((i=partial.indexOf('\n'))>=0){onLine(partial.slice(0,i).trim());partial=partial.slice(i+1)}}else output+=chunk});
   p.stderr.on('data',(chunk:string)=>{error=(error+chunk).slice(-8000);void fs.appendFile(this.task!.logPath,chunk).catch(()=>{})});
   p.on('error',reject);p.on('close',code=>{if(this.child===p)this.child=undefined;code===0?resolve(output):reject(Error(error||'媒体组件退出码 '+code))});
  });
 }
 async cancel(){if(!this.active||this.task?.cacheCleaning)return;this.cancelled=true;this.task!.status='cancelling';this.task!.message='正在停止导出';this.emit();this.child?.kill();await this.completion}
 async settled(){await this.completion}
}
