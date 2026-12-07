import type {MediaAsset} from '../shared/model';
import {minPlaybackRate,maxPlaybackRate} from '../shared/clip-timing';

// A local preview with optional timeline audio. Candidate preview uses the silent default.
export class PrecisePlayback {
 private abort=new AbortController();private raf=0;private timer:ReturnType<typeof setInterval>;
 private playing=false;private generation=0;private queued:number|null=null;private job:Promise<boolean>|null=null;
 private rate=1;
 constructor(private videos:[HTMLVideoElement,HTMLVideoElement],private assets:[MediaAsset,MediaAsset],private pts:[number[],number[]],private offset:number,private hooks:{position:(a:number,b:number,aSourceUs:number)=>void;prepareSound?:(us:number)=>Promise<void>;sound?:(us:number)=>void;playing:(value:boolean)=>void;error:(message:string)=>void},private window?:{start:number;end:number}){
  for(let i=0;i<2;i++){const video=videos[i];video.muted=true;video.src=`yh-media://asset/${assets[i].id}`;video.load()}
  this.timer=setInterval(()=>this.tick(),80);
 }
 setMapping(offset:number,rate:number){this.pause();this.offset=offset;this.rate=rate}
 private bTime(aUs:number){return Math.round(aUs*this.rate+this.offset)}
 get limits(){return {start:Math.max(0,Math.ceil(-this.offset/this.rate),this.window?.start??0),end:Math.min(this.assets[0].durationUs,Math.ceil((this.assets[1].durationUs-this.offset-.5)/this.rate),this.window?.end??Infinity)}}
 private frame(i:number,us:number){const pts=this.pts[i];let lo=0,hi=pts.length;while(lo<hi){const mid=(lo+hi)>>>1;if(pts[mid]<=us)lo=mid+1;else hi=mid}const index=Math.max(0,lo-1);return {start:pts[index]??us,end:pts[index+1]??this.assets[i].durationUs}}
 private wait(video:HTMLVideoElement,event:string){return new Promise<void>((resolve,reject)=>{
  const signal=this.abort.signal,finish=(error?:Error)=>{clearTimeout(timer);video.removeEventListener(event,done);video.removeEventListener('error',failed);signal.removeEventListener('abort',cancel);error?reject(error):resolve()},done=()=>finish(),failed=()=>finish(Error('精确调整预览解码失败。')),cancel=()=>finish(Error('预览已关闭。'));
  const timer=setTimeout(()=>finish(Error('精确调整预览定位超时，请重试。')),15000);video.addEventListener(event,done,{once:true});video.addEventListener('error',failed,{once:true});signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();
 })}
 private async position(i:number,us:number){const video=this.videos[i],asset=this.assets[i];if(video.error)throw Error('精确调整预览解码失败。');if(video.readyState<1)await this.wait(video,'loadedmetadata');if(video.readyState<2)await this.wait(video,'loadeddata');if(this.abort.signal.aborted)return;
  const frame=this.frame(i,us),target=(Math.max(0,asset.sourceStartUs)+(frame.start+frame.end)/2)/1e6;
  if(Math.abs(video.currentTime-target)>.000001){video.currentTime=Math.min(target,Math.max(0,video.duration-.000001));if(video.seeking)await this.wait(video,'seeked')}
 }
 pause(){this.playing=false;this.generation++;cancelAnimationFrame(this.raf);this.raf=0;for(const video of this.videos){video.pause();video.playbackRate=1}this.hooks.playing(false)}
 seek(role:0|1,us:number){this.pause();const {start,end}=this.limits;if(end<=start){this.hooks.error('当前入点差超出可同时预览的素材范围。');return Promise.resolve(false)}
  const aUs=role===1?Math.ceil((us-this.offset-.5)/this.rate):us;
  this.queued=Math.min(end-1,Math.max(start,aUs));this.hooks.position(this.frame(0,this.queued).start,this.frame(1,this.bTime(this.queued)).start,this.queued);
  if(!this.job)this.job=this.drain().then(()=>!this.abort.signal.aborted).catch(e=>{if(!this.abort.signal.aborted)this.hooks.error(String(e.message??e));return false}).finally(()=>{this.job=null});return this.job;
 }
 private async drain(){while(this.queued!==null&&!this.abort.signal.aborted){const target=this.queued;this.queued=null;await Promise.all([this.position(0,target),this.position(1,this.bTime(target))])}}
 async toggle(atUs:number){if(this.playing){this.pause();return}return this.start(atUs)}
 private async start(atUs:number){
  const {start,end}=this.limits,target=Math.min(end-1,Math.max(start,atUs));
  const work=this.seek(0,target),token=this.generation;
  const audio=this.hooks.prepareSound?.(target);
  if(!await work||this.abort.signal.aborted||token!==this.generation)return;
  await audio;
  if(this.abort.signal.aborted||token!==this.generation)return;
  this.videos[1].playbackRate=this.rate;this.playing=true;this.hooks.playing(true);
  try{await Promise.all(this.videos.map(video=>video.play()));if(token!==this.generation||this.abort.signal.aborted)return;this.loop()}catch(e:any){if(token!==this.generation||this.abort.signal.aborted)return;this.pause();this.hooks.error(e.message??String(e))}
 }
 private tick(){if(!this.playing||this.abort.signal.aborted)return;const aUs=Math.round(this.videos[0].currentTime*1e6)-Math.max(0,this.assets[0].sourceStartUs),bUs=Math.round(this.videos[1].currentTime*1e6)-Math.max(0,this.assets[1].sourceStartUs),{end}=this.limits;
  this.hooks.position(this.frame(0,aUs).start,this.frame(1,bUs).start,aUs);
  if(aUs>=end-1000||this.videos.some(v=>v.ended)){this.pause();return}
  this.hooks.sound?.(aUs);
  const drift=(this.bTime(aUs)-bUs)/1e6;if(Math.abs(drift)>.25){void this.start(aUs);return}this.videos[1].playbackRate=Math.min(maxPlaybackRate,Math.max(minPlaybackRate,this.rate+(Math.abs(drift)<.008?0:Math.max(-.05,Math.min(.05,drift)))));
 }
 private loop=()=>{this.tick();if(this.playing)this.raf=requestAnimationFrame(this.loop)};
 dispose(){this.abort.abort();this.pause();clearInterval(this.timer);this.queued=null;for(const video of this.videos){video.removeAttribute('src');video.load()}}
}
