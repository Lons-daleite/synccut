// Metadata only. Never use these decoder options to produce matching/playback pixels.
export interface IndexResult {pts:number[];start:number;lastDuration:number;variableFrameRate:boolean;route:'cpu'|'h264-metadata'|'av1-nvdec';fallbackReason?:string}
export interface IndexVideo {index:number;codec_name:string;time_base:string;nb_frames?:string}
export type IndexExecute=(file:string,args:string[],maxBytes?:number,options?:{onLine?:(line:string)=>void;onStderrLine?:(line:string)=>void})=>Promise<string>;
const missing='视频存在缺失时间戳的画面，无法精确定位。请先修复素材时间戳后重新导入；未跳过画面或自动补时间。';

export function timestampUs(ticks:string,timeBase:string):number{
 if(!/^-?\d+$/.test(ticks)||!/^\d+\/\d+$/.test(timeBase))throw Error(missing);
 const [num,den]=timeBase.split('/').map(BigInt);if(num<=0n||den<=0n)throw Error('无效时间基。');
 const n=BigInt(ticks)*num*1000000n;let q=n/den;const r=n%den;
 if(r*2n>=den)q++;else if(r*2n< -den)q--;
 const us=Number(q);if(!Number.isSafeInteger(us))throw Error('视频时间戳超出精确定位范围。');return us;
}
function collector(nominal:number,progress:(count:number,time:number)=>void){
 const result:IndexResult={pts:[],start:0,lastDuration:0,variableFrameRate:false,route:'cpu'};
 return {result,push(raw:number,duration:number){
  if(!Number.isSafeInteger(raw))throw Error(missing);
  if(!result.pts.length)result.start=raw;const timestamp=raw-result.start,last=result.pts.at(-1);
  if(!Number.isSafeInteger(timestamp)||timestamp<0||last!==undefined&&timestamp<=last)throw Error('视频帧时间戳重复或倒退，需要先修复媒体时间戳。');
  if(last!==undefined&&Math.abs(timestamp-last-nominal)>2)result.variableFrameRate=true;
  result.pts.push(timestamp);result.lastDuration=duration;progress(result.pts.length,timestamp);
 },finish(){if(!result.pts.length)throw Error('无法解码视频时间戳。');return result}};
}
const fields=(line:string)=>Object.fromEntries(line.split('|').filter(x=>x.includes('=')).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),x.slice(i+1)]}));

export async function buildFrameIndex(config:{ffprobe:string;ffmpeg:string;fastProbe:string|null},file:string,video:IndexVideo,nominal:number,execute:IndexExecute,progress:(count:number,time:number)=>void,phase:(message:string)=>void):Promise<IndexResult>{
 const cpu=async(binary:string,fast:boolean)=>{
  const c=collector(nominal,progress),opts=['h264','hevc'].includes(video.codec_name)?['-threads','4','-skip_loop_filter','all','-skip_idct','all']:[];
  if(fast)opts.push('-skip_pred','all');
  await execute(binary,['-v','error',...opts,'-select_streams',String(video.index),'-show_frames','-show_entries','frame=media_type,best_effort_timestamp_time,duration_time,pkt_duration_time','-of','compact=p=0:nk=0',file],1024*1024,{onLine:line=>{
   const f=fields(line);if(f.media_type!=='video')return;
   if(!f.best_effort_timestamp_time||f.best_effort_timestamp_time==='N/A')throw Error(missing);
   c.push(Math.round(Number(f.best_effort_timestamp_time)*1e6),Math.round(Number(f.duration_time??f.pkt_duration_time)*1e6));
  }});
  const result=c.finish();result.route=fast?'h264-metadata':'cpu';return result;
 };
 let fallbackReason:string|undefined;
 if(video.codec_name==='h264'&&config.fastProbe){
  try{phase('建立逐帧索引 · CPU 元数据');return await cpu(config.fastProbe,true)}catch(e){fallbackReason=String(e);phase('元数据索引未通过，使用 CPU 重新核验');}
 }
 if(video.codec_name==='av1'){
  try{
   // Packet PTS is only a cross-check. Ambiguous packets go back to the decoded
   // CPU baseline, never become synthesized times or a partial imported asset.
   phase('核验视频包时间戳');const packets:number[]=[],durations=new Map<number,number>();let ambiguous=false;
   await execute(config.ffprobe,['-v','error','-select_streams',String(video.index),'-show_packets','-show_entries','packet=stream_index,pts,duration','-of','compact=p=0:nk=0',file],1024*1024,{onLine:line=>{
    const p=fields(line);if(p.stream_index===undefined)return;
    if(!p.pts||p.pts==='N/A'){ambiguous=true;return}
    const timestamp=timestampUs(p.pts,video.time_base);
    if(durations.has(timestamp))ambiguous=true;
    packets.push(timestamp);durations.set(timestamp,p.duration&&p.duration!=='N/A'?timestampUs(p.duration,video.time_base):0);
   }});
   packets.sort((a,b)=>a-b);
   if(ambiguous||!packets.length||video.nb_frames&&/^\d+$/.test(video.nb_frames)&&Number(video.nb_frames)!==packets.length)throw Error('视频包缺失、重复或帧数无法核验');
   phase('建立逐帧索引 · NVIDIA NVDEC');const c=collector(nominal,progress);let timeBase='',cudaFrames=0;
   await execute(config.ffmpeg,['-nostdin','-hide_banner','-nostats','-loglevel','info','-xerror','-copyts','-hwaccel','cuda','-hwaccel_output_format','cuda','-i',file,'-map',`0:${video.index}`,'-an','-sn','-dn','-vf','showinfo=checksum=0','-fps_mode','passthrough','-c:v','wrapped_avframe','-f','null','-'],1024*1024,{onStderrLine:line=>{
    if(!line.includes('Parsed_showinfo'))return;
    const tb=/config in time_base:\s*(\d+\/\d+)/.exec(line);if(tb)timeBase=tb[1];
    const frame=/\bn:\s*(\d+)\s+pts:\s*(\S+).*?\bduration:\s*(\S+).*?\bfmt:(\S+)/.exec(line);
    if(!frame){if(/\bn:\s*\d+\s+pts:/.test(line))throw Error('无法读取 GPU 帧元数据');return}
    if(Number(frame[1])!==c.result.pts.length||frame[4]!=='cuda')throw Error('GPU 帧序列或格式异常');
    const raw=timestampUs(frame[2],timeBase),duration=timestampUs(frame[3],timeBase);
    if(raw!==packets[c.result.pts.length])throw Error('GPU 与视频包显示时间不一致');
    c.push(raw,duration);cudaFrames++;
   }});
   const result=c.finish(),last=packets.at(-1)!;
   if(cudaFrames!==packets.length||result.lastDuration<=0||durations.get(last)!==result.lastDuration)throw Error('GPU 帧数或末帧时长未通过核验');
   result.route='av1-nvdec';return result;
  }catch(e){fallbackReason=String(e);phase('GPU 索引未通过，使用 CPU 重新核验');}
 }
 const result=await cpu(config.ffprobe,false);if(fallbackReason)result.fallbackReason=fallbackReason;return result;
}
