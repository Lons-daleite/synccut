import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {MediaAsset} from '../shared/model';
import {watchStrip,type StripView} from './filmstrip-layout';

type Peaks={bucketUs:number;levels:Uint8Array[]};
type Request={peaks:Promise<Peaks|null>;controller:AbortController;users:number};
const cache=new Map<string,Peaks>();
const requests=new Map<string,Request>();

function decode(data:ArrayBuffer):Peaks{
 if(data.byteLength<=8)throw Error('波形数据不完整。');
 const bucketUs=new DataView(data).getFloat64(0,true);
 if(!Number.isFinite(bucketUs)||bucketUs<=0)throw Error('波形采样间隔无效。');
 const levels=[new Uint8Array(data,8)];
 while(levels.at(-1)!.length>1){
  const current=levels.at(-1)!,next=new Uint8Array(Math.ceil(current.length/2));
  for(let i=0;i<next.length;i++)next[i]=Math.max(current[i*2],current[i*2+1]??0);
  levels.push(next);
 }
 return {bucketUs,levels};
}

function load(key:string,id:string,receive:(result:Peaks|null)=>void){
 const saved=cache.get(key);
 if(saved){cache.delete(key);cache.set(key,saved);receive(saved);return ()=>{}}
 let request=requests.get(key);
 if(!request){
  const controller=new AbortController();
  const peaks=fetch(`yh-media://waveform/${id}`,{signal:controller.signal}).then(async response=>{
   if(!response.ok||controller.signal.aborted)return null;
   const decoded=decode(await response.arrayBuffer());
   if(controller.signal.aborted)return null;
   cache.set(key,decoded);
   if(cache.size>32)cache.delete(cache.keys().next().value!);
   return decoded;
  }).catch(()=>null).finally(()=>{if(requests.get(key)===request)requests.delete(key)});
  request={peaks,controller,users:0};
  requests.set(key,request);
 }
 const current=request;
 current.users++;
 let active=true;
 void current.peaks.then(peaks=>{if(active)receive(peaks)});
 return ()=>{
  active=false;
  if(--current.users===0&&requests.get(key)===current){requests.delete(key);current.controller.abort()}
 };
}

function peakBetween({bucketUs,levels}:Peaks,startUs:number,endUs:number){
 let start=Math.max(0,Math.floor(startUs/bucketUs));
 let end=Math.min(levels[0].length,Math.ceil(endUs/bucketUs));
 let peak=0;
 // Walk complete power-of-two blocks, querying exactly the buckets in view.
 for(let level=0;start<end;level++,start>>=1,end>>=1){
  if(start%2)peak=Math.max(peak,levels[level][start++]);
  if(end%2)peak=Math.max(peak,levels[level][--end]);
 }
 return peak;
}

type Props={asset:MediaAsset;sourceInUs:number;durationUs:number;positionUs:number;gain:number;muted:boolean};

export const AudioWaveform=React.memo(function AudioWaveform({asset,sourceInUs,durationUs,positionUs,gain,muted}:Props){
 const container=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null);
 const [view,setView]=useState<StripView|null>(null),[data,setData]=useState<{key:string;peaks:Peaks}|null>(null);
 const offsetUs=asset.sourceStartUs-(asset.audioStartUs??asset.sourceStartUs);
 const key=`${asset.fingerprint.sha256}:${asset.audioStreamIndex}:${Math.max(0,asset.durationUs+offsetUs)}`;

 useEffect(()=>watchStrip(container.current!,next=>setView(previous=>previous?.width===next.width&&previous.left===next.left&&previous.right===next.right?previous:next)),[positionUs]);
 const visible=!!view&&view.right>view.left&&asset.status==='online';
 useEffect(()=>{
  setData(null);
  if(visible)return load(key,asset.id,peaks=>setData(peaks?{key,peaks}:null));
 },[asset.id,key,visible]);

 const peaks=visible&&data?.key===key?data.peaks:null;
 useLayoutEffect(()=>{
  const element=canvas.current;
  if(!peaks||!view||!element)return;
  const visibleWidth=view.right-view.left;
  const pixelRatio=Math.min(2,window.devicePixelRatio);
  element.width=Math.ceil(visibleWidth*pixelRatio);
  element.height=Math.ceil(element.clientHeight*pixelRatio);
  const {width,height}=element;
  const context=element.getContext('2d');
  if(!context||!height)return;

  // One shared dBFS scale keeps quieter passages readable and preserves
  // relative levels across clips. Zero has no filled area.
  const floorDb=-48;
  const gainDb=20*Math.log10(gain);
  const heights=new Uint16Array(256);
  for(let peak=1;peak<heights.length;peak++){
   const db=20*Math.log10(peak/255)+gainDb;
   const scaled=Math.max(0,Math.min(1,(db-floorDb)/-floorDb));
   heights[peak]=Math.round(scaled*height);
  }

  const firstColumnUs=offsetUs+sourceInUs+view.left*durationUs/view.width;
  const sourceUsPerColumn=visibleWidth/width*durationUs/view.width;
  const finalColumnUs=offsetUs+sourceInUs+durationUs;
  const fullScale=new Path2D();
  context.fillStyle='#258eb5';
  for(let x=0;x<width;x++){
   const start=firstColumnUs+x*sourceUsPerColumn;
   const end=Math.min(finalColumnUs,start+sourceUsPerColumn);
   if(end<=start)break;
   const peak=peakBetween(peaks,start,end);
   const columnHeight=heights[peak];
   if(columnHeight)context.fillRect(x,height-columnHeight,1,columnHeight);
   if(peak*gain>=255)fullScale.rect(x,0,1,Math.ceil(pixelRatio));
  }
  context.fillStyle='#bc661b';
  context.fill(fullScale);
 },[peaks,view,offsetUs,sourceInUs,durationUs,gain]);

 return <div ref={container} aria-hidden="true" className={`audio-waveform${muted?' muted-waveform':''}`}>
  {peaks&&view&&<canvas ref={canvas} style={{left:view.left,width:view.right-view.left}}/>}
 </div>;
});
