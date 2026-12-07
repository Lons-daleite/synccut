import React,{useLayoutEffect,useRef,useState} from 'react';
import type {MediaAsset} from '../shared/model';
import {sampleTime,watchStrip,type StripView} from './filmstrip-layout';
import {thumbnailCache} from './thumbnail-cache';

const Thumbnail=React.memo(function Thumbnail({url,us,left,from,to}:{url:string;us:number;left:number;from:number;to:number}){
 const ref=useRef<HTMLImageElement>(null);
 useLayoutEffect(()=>{
  const element=ref.current!;
  const show=(src:string,time:number)=>{
   if(element.getAttribute('src')!==src)element.src=src;
   element.dataset.displayedSourceUs=String(time);
   element.style.visibility='visible';
  };
  element.style.visibility='hidden';
  delete element.dataset.displayedSourceUs;
  const releaseFallback=thumbnailCache.holdNearby(url,from,to,show);
  if(!element.dataset.displayedSourceUs)element.removeAttribute('src');
  const release=thumbnailCache.acquire(url,src=>{if(src){show(src,us);releaseFallback()}});
  return ()=>{release();releaseFallback()};
 },[url,us,from,to]);
 return <img ref={ref} data-source-us={us} alt="" draggable={false} decoding="async" style={{left,width:72,visibility:'hidden'}}/>;
});

type Snapshot=Pick<StripView,'width'|'first'|'last'>&{sourceInUs:number;durationUs:number};
export const Filmstrip=React.memo(function Filmstrip({asset,sourceInUs,durationUs,positionUs}:{asset:MediaAsset;sourceInUs:number;durationUs:number;positionUs:number}){
 const ref=useRef<HTMLDivElement>(null),[view,setView]=useState<Snapshot|null>(null);
 useLayoutEffect(()=>watchStrip(ref.current!,next=>{
  setView(old=>old&&old.width===next.width&&old.first===next.first&&old.last===next.last&&old.sourceInUs===sourceInUs&&old.durationUs===durationUs
   ?old:{width:next.width,first:next.first,last:next.last,sourceInUs,durationUs});
 }),[sourceInUs,durationUs,positionUs,asset.id]);
 const tiles=[];
 const shift=view?.durationUs?(view.sourceInUs-sourceInUs)*view.width/view.durationUs:0;
 if(view&&view.width>0){
  const span=view.durationUs*72/view.width;
  for(let i=view.first;i<=view.last;i++){
   const us=sampleTime(view.sourceInUs,view.durationUs,view.width,i,asset.durationUs);
   const start=view.sourceInUs+i*span;
   const from=Math.max(view.sourceInUs,start-span/2),to=Math.min(view.sourceInUs+view.durationUs,start+span);
   const url=`yh-media://frame/${encodeURIComponent(asset.id)}?us=${us}&v=${asset.fingerprint.sha256}`;
   tiles.push(<Thumbnail key={i} url={url} us={us} left={i*72} from={Math.min(us,from)} to={to}/>);
  }
 }
 return <div ref={ref} className="filmstrip" aria-hidden="true" style={{'--filmstrip-source-offset':`${shift}px`} as React.CSSProperties}>{asset.status==='online'&&tiles}</div>;
});
