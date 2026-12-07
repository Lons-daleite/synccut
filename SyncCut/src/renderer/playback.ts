import {compositionDuration} from '../shared/composition';
import {sourceTime} from '../shared/timeline';
import {PlaybackIndex} from '../shared/playback-index';
import {clipRate,sourceDuration,minPlaybackRate,maxPlaybackRate} from '../shared/clip-timing';
import type {Project,MediaAsset} from '../shared/model';
export type PlaybackStatus='paused'|'preparing'|'playing';
type Hooks={time:(us:number)=>void;status:(value:PlaybackStatus)=>void;b:(assetId:string|null,us:number)=>void;error:(message:string)=>void;peak:(value:boolean)=>void};
type Deck={element:HTMLMediaElement;assetId:string|null;trackId?:string;gain?:GainNode};
type WarmDeck={clipId:string;deck:Deck;ready:boolean;cancelled:boolean};
const url=(id:string)=>`yh-media://asset/${id}`;
// A's decoded media clock is authoritative. Other elements never accumulate time.
export class PlaybackService{
 private index:PlaybackIndex;private aDeck:Deck;private durationUs:number;
 private scrubbing=false;private scrubTarget:number|null=null;private scrubTimer:ReturnType<typeof setTimeout>|null=null;private scrubJob:Promise<void>|null=null;private scrubLast=0;private scrubDecoded:number|null=null;
 private bTrackId='video-b';
 private p:Project;private desired=false;private sequence=0;private raf=0;private disposed=false;private synchronizing=false;private logicalTime=0;
 private status:PlaybackStatus='paused';
 private video:Deck;private audio:Deck[];private context?:AudioContext;private analyser?:AnalyserNode;private peakData?:Float32Array<ArrayBuffer>;
 private sync=true;private prepared=new Map<string,WarmDeck>();private spareVideo:Deck;private ownedVideo:HTMLVideoElement;private spareAudio=new Map<string,Deck>();private independent=false;private aOnly=false;private referenceInspect=false;
 private previewGains=new Map<string,number>();
 private starting=new Map<HTMLMediaElement,object>();
 private fullscreen:'A'|'B'|null=null;private fullQueue:Promise<void>=Promise.resolve();private clockAt=0;private independentUs=0;private independentAt=0;
 private activeAClip:string|null=null;private lastTick=0;private timer:ReturnType<typeof setInterval>;
 previewTrackGain(id:string,value:number|null){if(value===null)this.previewGains.delete(id);else this.previewGains.set(id,value);if(this.independent)this.independentGain();else this.updateGains(this.time())}
 constructor(private a:HTMLVideoElement,b:HTMLVideoElement,p:Project,private hooks:Hooks){
  this.p=p;this.durationUs=compositionDuration(p);this.index=new PlaybackIndex(p);this.aDeck={element:a,assetId:null};this.a.muted=true;this.video={element:b,assetId:null};
  const standby=document.createElement('video');standby.muted=true;standby.preload='auto';standby.playsInline=true;standby.dataset.bStandby='true';standby.style.visibility='hidden';b.parentElement!.appendChild(standby);this.ownedVideo=standby;this.spareVideo={element:standby,assetId:null};this.markVideo();
  this.audio=[];this.ensureAudio();this.tick();
  // Hidden/occluded windows can suspend animation frames while media keeps playing.
  // Keep transport/gap control alive without creating a second animation loop.
  this.timer=setInterval(()=>{if(this.desired&&performance.now()-this.lastTick>=30)this.update()},20);
 }
 configure(p:Project,seekUs?:number){
  const timing=(p:Project)=>JSON.stringify(p.clips.map(c=>[c.id,c.trackId,c.sourceAssetId,c.timelineStartUs,c.sourceInUs,c.durationUs,clipRate(c)]));
  const edited=p.id!==this.p.id||timing(p)!==timing(this.p);
  const at=(project:Project)=>JSON.stringify(project.clips.filter(c=>c.timelineStartUs<=this.logicalTime&&this.logicalTime<c.timelineStartUs+c.durationUs).map(c=>[c.trackId,c.sourceAssetId,sourceTime(c,this.logicalTime),clipRate(c)]));
  const reposition=at(p)!==at(this.p);
  if(edited)this.clearPrepared();
  this.p=p;this.durationUs=compositionDuration(p);this.index=new PlaybackIndex(p);this.ensureAudio();
  if(!p.tracks.some(t=>t.id===this.bTrackId))this.bTrackId='video-b';
  // Apply a deferred pointer target after rebuilding the index, without first
  // seeking the old playhead position and competing for the same decoders.
  if(seekUs!==undefined||edited&&reposition)void this.seek(seekUs??this.logicalTime);
  else if(this.independent)this.independentGain();else this.updateGains(this.time());
 }
 private ensureAudio(){
  for(const t of this.p.tracks.filter(t=>t.kind==='audio'))if(!this.audio.some(d=>d.trackId===t.id)){const element=document.createElement('audio');element.crossOrigin='anonymous';element.preload='auto';const deck:Deck={element,assetId:null,trackId:t.id};this.audio.push(deck);if(this.context)this.connectAudio(deck)}
  for(const d of [...this.audio])if(!this.p.tracks.some(t=>t.id===d.trackId)){d.element.pause();d.element.removeAttribute('src');d.element.load();d.gain?.disconnect();this.audio=this.audio.filter(x=>x!==d);const spare=this.spareAudio.get(d.trackId!);if(spare){spare.element.removeAttribute('src');spare.element.load();spare.gain?.disconnect();this.spareAudio.delete(d.trackId!)}}
 }
 private connectAudio(deck:Deck){deck.gain=this.context!.createGain();this.context!.createMediaElementSource(deck.element).connect(deck.gain).connect(this.analyser!)}
 private bAudioTrack(){const v=this.p.tracks.find(t=>t.id===this.bTrackId);return this.p.tracks.find(t=>t.role==='B'&&t.kind==='audio'&&(v?.pairId?t.pairId===v.pairId:t.id==='audio-b'))!}
 private bDeck(){return this.audio.find(d=>d.trackId===this.bAudioTrack().id)!}
 setBTrack(id:string){
  if(id===this.bTrackId||!this.p.tracks.some(t=>t.id===id&&t.role==='B'&&t.kind==='video'))return;
  const resume=this.canPause;
  this.stop();
  this.bTrackId=id;
  if(resume&&this.independent)void this.playB();
  else if(resume)void this.play(!this.sync);
  else void this.seek(this.logicalTime);
 }
 private audioClip(deck:Deck,t:number){const track=this.index.tracks.get(deck.trackId!);if(!track||track.muted||track.gain<=0||this.aOnly&&track.role!=='A')return undefined;const c=this.index.at(track.id,t);return c&&!c.muted&&c.gain>0?c:undefined}
 setSync(value:boolean,reposition=true){this.sync=value;this.pause();if(value&&reposition)void this.seek(this.logicalTime)}
 private independentGain(){const track=this.bAudioTrack(),clip=this.index.at(track.id,this.logicalTime),applies=clip?.sourceAssetId===this.video.assetId;for(const d of this.audio)if(d!==this.bDeck()&&d.gain)d.gain.gain.value=0;if(this.bDeck().gain)this.bDeck().gain!.gain.value=!track.muted&&!(applies&&clip?.muted)?(this.previewGains.get(track.id)??track.gain)*(applies?clip?.gain??1:1):0}
 private async audioContext(){if(!this.context){this.context=new AudioContext();this.analyser=this.context.createAnalyser();this.analyser.fftSize=256;this.peakData=new Float32Array(256);this.analyser.connect(this.context.destination);for(const deck of [...this.audio,...this.spareAudio.values()])this.connectAudio(deck)}if(this.context.state==='suspended')await this.context.resume()}
 private stopFollowers(){this.video.element.pause();for(const d of this.audio){d.element.pause();if(d.gain)d.gain.gain.value=0}}
 private startMedia(element:HTMLMediaElement){const request={};this.starting.set(element,request);return element.play().finally(()=>{if(this.starting.get(element)===request)this.starting.delete(element)})}
 private drifted(element:HTMLMediaElement,target:number,nominalRate:number){
  const delta=target-element.currentTime;
  // Separate media clocks report short startup/output-latency offsets. Chase
  // small offsets smoothly instead of pausing A and flushing every decoder.
  const correction=Math.abs(delta)<.008||Math.abs(delta)>.25?0:Math.max(-.05,Math.min(.05,delta*1.5));
  const rate=Math.max(minPlaybackRate,Math.min(maxPlaybackRate,nominalRate+correction));element.preservesPitch=true;if(Math.abs(element.playbackRate-rate)>.005)element.playbackRate=rate;
  return Math.abs(delta)>.25;
 }
 get canPause(){return this.status!=='paused'}
 private setStatus(status:PlaybackStatus){this.status=status;this.hooks.status(status)}
 private current(token:number){return token===this.sequence&&!this.disposed}
 private stop(){
  this.cancelScrub();
  if(this.desired){if(this.independent)this.independentUs=this.independentTime();else this.logicalTime=this.time()}
  this.desired=false;this.synchronizing=false;this.sequence++;this.starting.clear();
  this.a.pause();this.stopFollowers();this.clearPrepared();this.hooks.peak(false);
 }
 pause(){
  this.stop();
  this.setStatus('paused');
  if(this.independent)this.hooks.b(this.video.assetId,this.independentUs);
  else this.hooks.time(this.logicalTime);
 }
 /** Drop the hidden video resource, retaining its logical position and audio decks. */
 setFullscreen(role:'A'|'B'|null){this.fullQueue=this.fullQueue.catch(()=>{}).then(()=>this.changeFullscreen(role));return this.fullQueue}
 private async changeFullscreen(role:'A'|'B'|null){
  if(this.disposed||this.fullscreen===role)return;
  const running=this.canPause,independent=this.independent,aOnly=this.aOnly,t=this.time(),bId=this.video.assetId,bUs=bId?this.independentTime():0;
  this.stop();
  const token=this.sequence;
  if(running)this.setStatus('preparing');
  this.fullscreen=role;
  this.clearPrepared();this.spareVideo.element.pause();this.spareVideo.element.removeAttribute('src');this.spareVideo.element.load();this.spareVideo.assetId=null;
  const hidden=role==='A'?this.video.element:role==='B'?this.a:null;if(hidden){hidden.pause();hidden.removeAttribute('src');hidden.load()}
  try{
   if(independent){
    this.independentUs=bUs;this.independentAt=performance.now();
    if(role!=='B'){const reference=this.asset(this.p.referenceAssetId!);await this.position(this.aDeck,reference,t,token)}
    if(bId&&role!=='A')await this.position(this.video,this.asset(bId),bUs,token);
    if(running&&this.current(token))await this.playB();
   }else{
    await this.positionTimeline(t,token);
    if(!this.sync&&bId&&role!=='A')await this.position(this.video,this.asset(bId),bUs,token);
    if(running&&this.current(token))await this.play(aOnly);
   }
  }catch(error){
   if(this.current(token)){this.pause();throw error}
  }
 }
 private mediaTime(asset:MediaAsset,us:number){return (us+Math.max(0,asset.sourceStartUs))/1e6}
 private async position(deck:Deck,asset:MediaAsset,us:number,token:number,valid=()=>true){
  const current=()=>token===this.sequence&&!this.disposed&&valid();if(!current())return;
  const v=deck.element;v.playbackRate=1;if(deck.assetId!==asset.id||!v.getAttribute('src')){v.pause();deck.assetId=asset.id;v.src=url(asset.id);v.load()}
  if(v.readyState<1)await this.wait(v,'loadedmetadata',token,valid);
  if(!current())return;
  // Let the initial frame decode before seeking. Seeking during initial load
  // can strand Chromium at HAVE_METADATA after a superseded seek.
  if(v.readyState<2)await this.wait(v,'loadeddata',token,valid);
  if(!current())return;
  const target=this.mediaTime(asset,us)+0.000001;if(Math.abs(v.currentTime-target)>0.0000005){v.currentTime=Math.min(target,Math.max(0,v.duration-0.000001));if(v.seeking)await this.wait(v,'seeked',token,valid)}
  if(!current())return;
  if(v.readyState<2)await this.wait(v,'loadeddata',token,valid);
 }
 private async wait(v:HTMLMediaElement,event:string,token:number,valid=()=>true){const deadline=performance.now()+(event==='seeked'?10000:30000);while(token===this.sequence&&!this.disposed&&valid()){if(v.error)throw Error('媒体不能解码：'+v.error.message);if(event==='loadedmetadata'?v.readyState>=1:event==='seeked'?!v.seeking:v.readyState>=2)return;if(performance.now()>deadline)throw Error('媒体定位超时（'+event+'），请重试');await new Promise(r=>setTimeout(r,20))}}
 private asset(id:string){return this.index.assets.get(id)!}
 private markVideo(){this.video.element.dataset.active='true';this.video.element.style.visibility='visible';this.spareVideo.element.dataset.active='false';this.spareVideo.element.style.visibility='hidden'}
 private clearPrepared(){for(const warm of this.prepared.values()){warm.cancelled=true;warm.deck.element.pause();warm.deck.element.removeAttribute('src');warm.deck.element.load();warm.deck.assetId=null}this.prepared.clear()}
 /** Decode the next in-point, including jumps within the same source file. */
 private prepareNext(t:number){
  const tracks=[...(this.sync&&this.fullscreen!=='A'?[this.bTrackId]:[]),...this.audio.filter(d=>!this.aOnly||this.index.tracks.get(d.trackId!)?.role==='A').map(d=>d.trackId!)];
  for(const trackId of tracks){
   const next=this.index.next(trackId,t),current=this.index.at(trackId,t),track=this.index.tracks.get(trackId)!;
   const continuous=next&&current&&next.sourceAssetId===current.sourceAssetId&&clipRate(next)===clipRate(current)&&next.timelineStartUs===current.timelineStartUs+current.durationUs&&Math.abs(next.sourceInUs-current.sourceInUs-sourceDuration(current))<2;
   if(!next||next.timelineStartUs-t>2000000||continuous||this.asset(next.sourceAssetId).status!=='online'||track.kind==='audio'&&(track.muted||track.gain<=0||next.muted||next.gain<=0||this.asset(next.sourceAssetId).audioStreamIndex===null))continue;
   const existing=this.prepared.get(trackId);if(existing?.clipId===next.id)continue
   if(existing){existing.cancelled=true;existing.deck.element.pause()}
   let deck:Deck;
   if(track.kind==='video')deck=this.spareVideo;
   else {let spare=this.spareAudio.get(trackId);if(!spare){const element=document.createElement('audio');element.crossOrigin='anonymous';element.preload='auto';spare={element,assetId:null,trackId};if(this.context){this.connectAudio(spare);spare.gain!.gain.value=0}this.spareAudio.set(trackId,spare)}deck=spare}
   const warm:WarmDeck={clipId:next.id,deck,ready:false,cancelled:false};this.prepared.set(trackId,warm);const token=this.sequence,valid=()=>!warm.cancelled&&this.prepared.get(trackId)===warm;
   void this.position(deck,this.asset(next.sourceAssetId),next.sourceInUs,token,valid).then(()=>{if(valid()&&token===this.sequence)warm.ready=true}).catch(()=>{/* A cold transition still reports actual media failures. */});
  }
 }
 /** Switch already-decoded decks without pausing A at a B cut. */
 private activatePrepared(t:number){
  for(const [trackId,warm]of this.prepared){const clip=this.index.at(trackId,t);if(!warm.ready||warm.cancelled||clip?.id!==warm.clipId||Math.abs(warm.deck.element.currentTime-this.mediaTime(this.asset(clip.sourceAssetId),sourceTime(clip,t)))>.12)continue;
   this.prepared.delete(trackId);const video=trackId===this.bTrackId&&this.index.tracks.get(trackId)?.kind==='video';
   if(video){const old=this.video;old.element.pause();this.video=warm.deck;this.spareVideo=old;this.markVideo()}
   else {const i=this.audio.findIndex(d=>d.trackId===trackId);if(i<0)continue;const old=this.audio[i];old.element.pause();if(old.gain)old.gain.gain.value=0;this.audio[i]=warm.deck;this.spareAudio.set(trackId,old)}
   warm.deck.element.playbackRate=clipRate(clip);this.updateGains(t);const token=this.sequence;void this.startMedia(warm.deck.element).catch(e=>{if(token===this.sequence&&this.desired){this.pause();this.hooks.error(String(e))}});
  }
 }
 private updateGains(t:number){for(const deck of this.audio){const track=this.index.tracks.get(deck.trackId!)!,clip=this.audioClip(deck,t);if(deck.gain)deck.gain.gain.value=clip?clip.gain*(this.previewGains.get(track.id)??track.gain):0}}
 private async positionA(t:number,token:number){
  this.referenceInspect=false;
  const clip=this.index.at('video-a',t);this.activeAClip=clip?.id??null;this.a.style.visibility=clip?'visible':'hidden';
  if(clip)await this.position(this.aDeck,this.asset(clip.sourceAssetId),sourceTime(clip,t),token);else this.a.pause();
 }
 private async followers(t:number,token:number,withAudio=true){
  const tasks:Promise<void>[]=[];const clip=this.index.at(this.bTrackId,t);
  if(this.sync){if(clip){const asset=this.asset(clip.sourceAssetId);if(asset.status!=='online')throw Error('当前 B 素材离线');this.video.element.style.visibility='visible';this.hooks.b(asset.id,sourceTime(clip,t));if(this.fullscreen!=='A')tasks.push(this.position(this.video,asset,sourceTime(clip,t),token))}else{this.video.element.pause();this.video.element.style.visibility='hidden';this.hooks.b(null,0)}}
  if(withAudio)for(const deck of this.audio){const c=this.audioClip(deck,t);if(c&&this.asset(c.sourceAssetId).audioStreamIndex!==null){const asset=this.asset(c.sourceAssetId);if(asset.status!=='online')throw Error('当前音频素材离线');tasks.push(this.position(deck,asset,sourceTime(c,t),token))}else{deck.element.pause();if(deck.gain)deck.gain.gain.value=0}}
  await Promise.all(tasks);if(token===this.sequence)this.updateGains(t);
 }
 /** A drag has one in-flight video seek and one replaceable latest target. */
 private cancelScrub(){this.scrubbing=false;this.scrubTarget=null;if(this.scrubTimer!==null)clearTimeout(this.scrubTimer);this.scrubTimer=null}
 scrub(us:number){
  if(!this.scrubbing){this.pause();this.scrubbing=true;this.scrubDecoded=null;this.scrubLast=0}
  const t=Math.max(0,Math.min(us,Math.max(0,this.durationUs-1)));
  this.logicalTime=t;this.hooks.time(t);this.scrubTarget=t;
  const clip=this.index.at(this.bTrackId,t);if(this.sync)this.hooks.b(clip?.sourceAssetId??null,clip?sourceTime(clip,t):0);
  this.scheduleScrub();
 }
 private scheduleScrub(){
  if(!this.scrubbing||this.scrubJob||this.scrubTimer!==null||this.scrubTarget===null)return;
  const delay=Math.max(0,83-(performance.now()-this.scrubLast));
  this.scrubTimer=setTimeout(()=>{this.scrubTimer=null;if(!this.scrubbing||this.scrubTarget===null)return;const t=this.scrubTarget;this.scrubTarget=null;
   if(t===this.scrubDecoded){this.scheduleScrub();return}
   const token=++this.sequence;this.scrubLast=performance.now();
   this.scrubJob=(async()=>{try{const tasks:Promise<void>[]=[];if(this.fullscreen!=='B')tasks.push(this.positionA(t,token));tasks.push(this.followers(t,token,false));await Promise.all(tasks);if(token===this.sequence)this.scrubDecoded=t}catch(e){if(token===this.sequence)this.hooks.error(String(e))}})().finally(()=>{this.scrubJob=null;this.scheduleScrub()});
  },delay);
 }
 async finishScrub(us:number){await this.seek(us)}
 private async positionTimeline(t:number,token:number){
  if(!this.current(token))return;
  this.logicalTime=t;
  this.hooks.time(t);
  const tasks=[this.followers(t,token)];
  if(this.fullscreen!=='B')tasks.push(this.positionA(t,token));
  await Promise.all(tasks);
 }
 async seek(us:number){
  this.stop();
  this.setStatus('paused');
  const token=this.sequence,t=Math.max(0,Math.min(us,Math.max(0,this.durationUs-1)));
  try{await this.positionTimeline(t,token)}catch(error){if(this.current(token))this.hooks.error(String(error))}
 }
 async play(aOnly=false){
  this.stop();
  this.independent=false;
  this.aOnly=aOnly;
  const token=this.sequence,t=this.logicalTime;
  this.setStatus('preparing');
  try{
   await this.audioContext();
   if(!this.current(token))return;
   if(this.referenceInspect)await this.followers(t,token);
   else await this.positionTimeline(t,token);
   if(!this.current(token))return;
   this.desired=true;
   this.synchronizing=true;
   await this.resumeElements(t,token);
   if(this.current(token)){this.synchronizing=false;this.setStatus('playing')}
  }catch(error){if(this.current(token)){this.pause();this.hooks.error(String(error))}}
 }
 async playA(){this.sync=false;await this.play(true)}
 async playTogether(){this.sync=true;await this.play()}
 async playB(){
  this.stop();
  this.sync=false;
  if(!this.video.assetId){this.setStatus('paused');return}
  const t=this.independentTime(),token=this.sequence,asset=this.asset(this.video.assetId);
  this.independent=true;this.aOnly=false;this.independentUs=t;
  this.setStatus('preparing');
  try{
   await this.audioContext();
   if(!this.current(token))return;
   const audio=asset.audioStreamIndex!==null?this.bDeck():null;
   if(audio)await this.position(audio,asset,t,token);
   if(this.fullscreen!=='A')await this.position(this.video,asset,t,token);
   if(!this.current(token))return;
   this.independentGain();
   const play:Promise<void>[]=[];
   if(audio)play.push(this.startMedia(audio.element));
   if(this.fullscreen!=='A')play.push(this.startMedia(this.video.element));
   await Promise.all(play);
   if(this.current(token)){this.independentAt=performance.now();this.desired=true;this.setStatus('playing')}
  }catch(error){if(this.current(token)){this.pause();this.hooks.error(String(error))}}
 }
 private async resumeElements(t:number,token:number){
  if(token!==this.sequence||!this.desired)return;
  this.logicalTime=t;this.clockAt=performance.now();
  const play:Promise<void>[]=[],a=this.index.at('video-a',t),b=this.index.at(this.bTrackId,t);
  if(this.fullscreen!=='B'&&(this.referenceInspect||a)){this.a.playbackRate=this.referenceInspect||!a?1:clipRate(a);play.push(this.a.play())}
  if(this.sync&&this.fullscreen!=='A'&&b){this.video.element.playbackRate=clipRate(b);play.push(this.startMedia(this.video.element))}
  for(const deck of this.audio){const c=this.audioClip(deck,t);if(c&&this.asset(c.sourceAssetId).audioStreamIndex!==null){deck.element.playbackRate=clipRate(c);play.push(this.startMedia(deck.element))}}
  await Promise.all(play);
 }
 private time(){
  if(!this.desired||this.synchronizing)return this.logicalTime;
  if(this.referenceInspect)return Math.max(0,Math.round(this.a.currentTime*1e6)-Math.max(0,this.asset(this.p.referenceAssetId!).sourceStartUs));
  const clip=this.p.clips.find(c=>c.id===this.activeAClip);
  if(this.fullscreen!=='B'&&clip&&!this.a.paused&&!this.a.ended)return clip.timelineStartUs+Math.round((this.a.currentTime*1e6-Math.max(0,this.asset(clip.sourceAssetId).sourceStartUs)-clip.sourceInUs)/clipRate(clip));
  return Math.min(this.durationUs,Math.round(this.logicalTime+(performance.now()-this.clockAt)*1000));
 }
 private independentTime(){if(this.fullscreen==='A')return Math.round(this.independentUs+(this.desired&&this.independent?(performance.now()-this.independentAt)*1000:0));const asset=this.video.assetId?this.asset(this.video.assetId):null;return Math.max(0,Math.round(this.video.element.currentTime*1e6)-Math.max(0,asset?.sourceStartUs??0))}
 private tick=()=>{if(this.disposed)return;this.raf=requestAnimationFrame(this.tick);this.update()};
 private update(){this.lastTick=performance.now();if(this.disposed||!this.desired||this.synchronizing)return;if(this.independent){const v=this.video.element,asset=this.asset(this.video.assetId!);const us=this.independentTime();if(us>=asset.durationUs||(this.fullscreen!=='A'&&v.ended)){this.pause();return}this.hooks.b(asset.id,us);const target=this.mediaTime(asset,us);if(asset.audioStreamIndex!==null&&Math.abs(this.bDeck().element.currentTime-target)>0.045)this.bDeck().element.currentTime=target;return}const t=this.time(),reference=this.asset(this.p.referenceAssetId!);if(t>=(this.referenceInspect?reference.durationUs:this.durationUs)){this.pause();this.hooks.time(this.referenceInspect?reference.durationUs:this.durationUs);return}this.hooks.time(t);
  this.activatePrepared(t);const ac=this.index.at('video-a',t);let needs=!this.referenceInspect&&!!ac&&this.fullscreen!=='B'&&(this.activeAClip!==ac.id||this.aDeck.assetId!==ac.sourceAssetId||this.a.paused||this.a.ended||Math.abs(this.a.currentTime-this.mediaTime(this.asset(ac.sourceAssetId),sourceTime(ac,t)))>.25);if(!ac&&!this.referenceInspect){this.a.pause();this.a.style.visibility='hidden'}const c=this.index.at(this.bTrackId,t);if(this.sync){if(!c){this.video.element.pause();this.video.element.style.visibility='hidden';this.hooks.b(null,0)}else{this.hooks.b(c.sourceAssetId,sourceTime(c,t));needs=needs||this.fullscreen!=='A'&&!this.starting.has(this.video.element)&&(this.video.assetId!==c.sourceAssetId||this.video.element.paused||this.drifted(this.video.element,this.mediaTime(this.asset(c.sourceAssetId),sourceTime(c,t)),clipRate(c)))}}
  for(const deck of this.audio){const clip=this.audioClip(deck,t);if(!clip||this.asset(clip.sourceAssetId).audioStreamIndex===null){deck.element.pause();if(deck.gain)deck.gain.gain.value=0}else if(!this.starting.has(deck.element)&&(deck.assetId!==clip.sourceAssetId||deck.element.paused||this.drifted(deck.element,this.mediaTime(this.asset(clip.sourceAssetId),sourceTime(clip,t)),clipRate(clip))))needs=true}
  this.updateGains(t);if(needs){this.clearPrepared();this.logicalTime=t;this.synchronizing=true;this.a.pause();this.stopFollowers();const token=++this.sequence;void Promise.all([this.followers(t,token),this.fullscreen!=='B'?this.positionA(t,token):Promise.resolve()]).then(async()=>{if(token===this.sequence&&this.desired)await this.resumeElements(t,token)}).catch(e=>{if(token===this.sequence){this.pause();this.hooks.error(String(e))}}).finally(()=>{if(this.current(token))this.synchronizing=false})}
  if(this.analyser&&this.peakData){this.analyser.getFloatTimeDomainData(this.peakData);this.hooks.peak(this.peakData.some(v=>Math.abs(v)>0.99))}
  if(!this.synchronizing)this.prepareNext(t);
 }
 async inspectReference(us:number){
  this.pause();this.referenceInspect=true;this.activeAClip=null;this.logicalTime=us;this.hooks.time(us);this.a.style.visibility='visible';
  const token=++this.sequence;
  try{await this.position(this.aDeck,this.asset(this.p.referenceAssetId!),us,token)}catch(e){if(token===this.sequence)this.hooks.error(String(e))}
 }
 async inspect(id:string,us:number){this.pause();const token=++this.sequence;this.video.element.style.visibility='visible';this.hooks.b(id,us);try{this.independentUs=us;if(this.fullscreen!=='A')await this.position(this.video,this.asset(id),us,token);else this.video.assetId=id}catch(e){if(token===this.sequence)this.hooks.error(String(e))}}
 dispose(){this.disposed=true;this.pause();cancelAnimationFrame(this.raf);clearInterval(this.timer);for(const d of [...this.audio,...this.spareAudio.values(),this.video,this.spareVideo]){d.element.removeAttribute('src');d.element.load()}this.ownedVideo.remove();void this.context?.close()}
}


