import type {Clip,Project} from '../shared/model';
import {clipRate} from '../shared/clip-timing';
import {PlaybackIndex} from '../shared/playback-index';
import {sourceTime} from '../shared/timeline';
import type {Monitor} from './audio-monitor';

type Routing={ai:number;bi:number;sourceId:string;sound:Monitor;rate:number};
type Deck={element:HTMLAudioElement;gain:GainNode;assetId?:string;playing?:Promise<void>};

export class PreciseAudio{
 private index:PlaybackIndex;
 private tracks:Project['tracks'];
 private decks=new Map<string,Deck>();
 private context?:AudioContext;
 private generation=0;

 constructor(project:Project,private aClip:Clip,private bClip:Clip,private error:(message:string)=>void){
  this.index=new PlaybackIndex(project);
  const bVideo=this.index.tracks.get(bClip.trackId);
  this.tracks=project.tracks.filter(t=>t.kind==='audio'&&(t.role!=='B'||(bVideo?.pairId?t.pairId===bVideo.pairId:t.id==='audio-b')));
 }
 private segments(time:number,route:Routing){
  return this.tracks.flatMap(track=>{
   if(track.muted||!route.sound[track.role])return [];
   const clip=this.index.at(track.id,time),gain=track.gain*(clip?.gain??0);
   if(!clip||clip.muted||!gain)return [];
   const linkedA=track.role==='A'&&!!clip.linkGroupId&&clip.linkGroupId===this.aClip.linkGroupId;
   const linkedB=track.role==='B'&&!!clip.linkGroupId&&clip.linkGroupId===this.bClip.linkGroupId;
   const asset=this.index.assets.get(linkedB?route.sourceId:clip.sourceAssetId);
   if(!asset||asset.status!=='online'||asset.audioStreamIndex===null)return [];
   const adjustment=linkedA?route.ai-this.aClip.sourceInUs:linkedB?route.bi-this.bClip.sourceInUs:0;
   const rate=linkedB?route.rate:clipRate(clip);
   const us=sourceTime(linkedB?{...clip,playbackRate:rate}:clip,time)+adjustment;
   if(us<0||us>=asset.durationUs)return [];
   return [{track,asset,target:(us+Math.max(0,asset.sourceStartUs))/1e6,gain,rate}];
  });
 }
 private deck(trackId:string,assetId:string){
  let deck=this.decks.get(trackId);
  if(!deck){
   const element=document.createElement('audio');element.crossOrigin='anonymous';element.preload='auto';
   const gain=this.context!.createGain();gain.gain.value=0;
   this.context!.createMediaElementSource(element).connect(gain).connect(this.context!.destination);
   deck={element,gain};this.decks.set(trackId,deck);
  }
  if(deck.assetId!==assetId){
   deck.element.pause();deck.gain.gain.value=0;deck.assetId=assetId;
   deck.element.src='yh-media://asset/'+assetId;deck.element.load();
  }
  return deck;
 }
 async prepare(time:number,route:Routing){
  try{
   this.context??=new AudioContext();
   const resume=this.context.resume();
   for(const {track,asset,target,rate} of this.segments(time,route)){
    const {element}=this.deck(track.id,asset.id);element.currentTime=target;element.playbackRate=rate;
   }
   await resume;
  }catch(e){this.error('无法启用精确调整音频：'+String(e))}
 }
 sync(time:number,route:Routing){
  if(this.context?.state!=='running')return;
  const segments=this.segments(time,route);
  for(const [id,deck] of this.decks)if(!segments.some(s=>s.track.id===id)){
   deck.gain.gain.value=0;deck.element.pause();
  }
  for(const {track,asset,target,gain,rate} of segments){
   const deck=this.deck(track.id,asset.id),element=deck.element;
   if(element.error||element.ended&&Math.abs(element.currentTime-target)<.15)continue;
   if(!element.seeking&&(element.paused&&!deck.playing||Math.abs(element.currentTime-target)>.12))element.currentTime=target;
   element.playbackRate=rate;deck.gain.gain.value=gain;
   if(element.paused&&!deck.playing){
    const token=this.generation;
    deck.playing=element.play().catch(e=>{if(token===this.generation&&e.name!=='AbortError')this.error('精确调整音频播放失败：'+String(e))}).finally(()=>{deck.playing=undefined});
   }
  }
 }
 pause(){
  this.generation++;
  for(const deck of this.decks.values()){deck.gain.gain.value=0;deck.element.pause()}
 }
 dispose(){
  this.pause();
  for(const deck of this.decks.values()){deck.element.removeAttribute('src');deck.element.load();deck.gain.disconnect()}
  this.decks.clear();void this.context?.close();
 }
}
