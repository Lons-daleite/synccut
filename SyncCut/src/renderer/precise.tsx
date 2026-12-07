import React,{useState,useRef,useEffect,useLayoutEffect,useSyncExternalStore} from 'react';
import {adjacentFrame,formatTime,type Clip,type Project} from '../shared/model';
import {clipRate,minPlaybackRate,maxPlaybackRate,sourceDuration} from '../shared/clip-timing';
import {TimecodeField,TimeInput,validTimeFields} from './time-input';
import {applyTimeline,sourceTime,type TimelineEdit} from '../shared/timeline';
import {TimeClock} from './transport';
import {PrecisePlayback} from './precise-playback';
import {PreciseAudio} from './precise-audio';
import {AudioMonitor,type Monitor} from './audio-monitor';

export function PreviewTimeline({role,duration,clock,seek}:{role:'A'|'B';duration:number;clock:TimeClock;seek:(us:number)=>void}){
 const value=useSyncExternalStore(clock.subscribe,clock.get);
 return <div className="precise-timebar">
  <TimeInput label={`精调 ${role} 时间跳转`} time={value} duration={duration} disabled={false} seek={seek}/>
  <input aria-label={role==='A'?'精调 A 时间轴':'精调源时间轴'} type="range" min="0" max={Math.max(0,duration-1)} step="1" value={Math.min(value,duration-1)} onChange={e=>seek(Number(e.target.value))}/>
  <div className="precise-ticks" aria-label={`${role} 时间刻度`}>{Array.from({length:5},(_,i)=><span key={i}>{formatTime(Math.round(duration*i/4))}</span>)}</div>
 </div>;
}

export function useComparisonOverlay(videos:React.RefObject<(HTMLVideoElement|null)[]>,overlay:boolean){
 useLayoutEffect(()=>{
  const pair=videos.current[0]?.closest('.precise-pair');if(!pair)return;
  const position=()=>{for(const video of videos.current)if(video){
   video.style.transform='';
   if(overlay){const box=video.getBoundingClientRect(),container=pair.getBoundingClientRect();video.style.transform=`translateX(${container.left+container.width/2-box.left-box.width/2}px)`}
  }};
  position();const observer=new ResizeObserver(position);observer.observe(pair);return()=>observer.disconnect();
 },[overlay]);
}

function ProjectPosition({clock}:{clock:TimeClock}){
 return <div>项目播放头 <time>{formatTime(useSyncExternalStore(clock.subscribe,clock.get))}</time></div>;
}

export function PreciseEditor({clip,p,aPts,loadFrames,apply,cancel,projectTime,monitor,bTrack}:{clip:Clip;p:Project;aPts:number[];bPts:number[];projectTime:number;monitor:Monitor;bTrack:string;loadFrames:(id:string)=>Promise<number[]>;apply:(e:TimelineEdit)=>Promise<boolean>;cancel:()=>void}){
 const [sound,setSound]=useState(monitor);
 const selectedIsA=p.tracks.find(t=>t.id===clip.trackId)?.role==='A';
 const overlaps=(c:Clip)=>c.timelineStartUs<clip.timelineStartUs+clip.durationUs&&c.timelineStartUs+c.durationUs>clip.timelineStartUs;
 const bVideo=new Set(p.tracks.filter(t=>t.kind==='video'&&t.role==='B').map(t=>t.id));
 const distance=(c:Clip)=>Math.max(0,Math.max(clip.timelineStartUs,c.timelineStartUs)-projectTime,projectTime-Math.min(clip.timelineStartUs+clip.durationUs,c.timelineStartUs+c.durationUs)+1);
 const aClip=selectedIsA?clip:p.clips.filter(c=>c.trackId==='video-a'&&overlaps(c)).sort((a,b)=>distance(a)-distance(b)||a.timelineStartUs-b.timelineStartUs)[0];
 const bClip=selectedIsA?p.clips.filter(c=>bVideo.has(c.trackId)&&overlaps(c)).sort((a,b)=>distance(a)-distance(b)||Number(b.trackId===bTrack)-Number(a.trackId===bTrack)||a.timelineStartUs-b.timelineStartUs)[0]:clip;
 const [ai,setAi]=useState(aClip?.sourceInUs??0),[ao,setAo]=useState((aClip?.sourceInUs??0)+(aClip?.durationUs??0));
 const [bi,setBi]=useState(bClip?.sourceInUs??0),[bo,setBo]=useState(bClip?bClip.sourceInUs+sourceDuration(bClip):0);
 const [bDuration,setBDuration]=useState(bClip?.durationUs??0);
 const [rate,setRate]=useState(bClip?clipRate(bClip):1),[rateText,setRateText]=useState(String(rate));
 const [sourceId,setSourceId]=useState(bClip?.sourceAssetId??clip.sourceAssetId),[sourcePts,setSourcePts]=useState<number[]>([]);
 const [overlay,setOverlay]=useState(false),[opacity,setOpacity]=useState(50),[seconds,setSeconds]=useState('1');
 const [loading,setLoading]=useState(true),[error,setError]=useState(''),[playing,setPlaying]=useState(false),[saving,setSaving]=useState(false);
 const videos=useRef<(HTMLVideoElement|null)[]>([]),engine=useRef<PrecisePlayback|null>(null);
 const reference=p.assets.find(a=>a.id===p.referenceAssetId)!,source=p.assets.find(a=>a.id===sourceId)!;
 const overlapStart=Math.max(aClip?.timelineStartUs??0,bClip?.timelineStartUs??0);
 const overlapEnd=Math.min((aClip?.timelineStartUs??0)+(aClip?.durationUs??0),(bClip?.timelineStartUs??0)+(bClip?.durationUs??0));
 const startTime=Math.min(Math.max(projectTime,overlapStart),overlapEnd-1);
 const initialA=aClip&&bClip?sourceTime(aClip,startTime):0;
 const initialB=aClip&&bClip?sourceTime(bClip,startTime):0;
 const initialPosition=useRef(initialA);
 const [clocks]=useState(()=>[new TimeClock(initialA),new TimeClock(initialB),new TimeClock(Math.max(0,startTime))] as const);
 const routing=useRef({ai,bi,sourceId,sound,rate});routing.current={ai,bi,sourceId,sound,rate};
 const lastMapping=useRef<{offset:number;rate:number}|undefined>(undefined);
 const offset=bi+rate*((aClip?.timelineStartUs??0)-(bClip?.timelineStartUs??0)-ai);
 const ready=!loading&&aPts.length>0&&sourcePts.length>0;
 const validRate=rateText!==''&&Number(rateText)>=minPlaybackRate&&Number(rateText)<=maxPlaybackRate;
 const bSourceEnd=bi+sourceDuration({durationUs:bDuration,playbackRate:rate});
 const speedError=!validRate?`请输入 ${minPlaybackRate}–${maxPlaybackRate} 倍之间的数值。`:Math.max(bo,bSourceEnd)>source.durationUs?'B 出点超出素材末尾，请调低倍速或缩短取材范围。':'';
 const valid=ready&&!speedError&&source.status==='online'&&reference.status==='online'&&ai>=0&&bi>=0&&ao>ai&&bo>bi&&bDuration>0&&bSourceEnd>bi&&ao<=reference.durationUs&&!!aClip&&!!bClip;
 useEffect(()=>{
  let active=true;setLoading(true);setError('');setSourcePts([]);
  void loadFrames(sourceId).then(pts=>{if(active){setSourcePts(pts);setLoading(false)}}).catch(e=>{if(active){setError(String(e));setLoading(false)}});
  return()=>{active=false};
 },[sourceId]);
 useEffect(()=>{
  if(!videos.current[0]||!videos.current[1]||!ready||!aClip||!bClip)return;
  const mix=new PreciseAudio(p,aClip,bClip,setError);
  const projectAt=(us:number)=>Math.max(0,aClip.timelineStartUs+us-routing.current.ai);
  const preview=new PrecisePlayback([videos.current[0],videos.current[1]],[reference,source],[aPts,sourcePts],offset,{
   position:(a,b,position)=>{clocks[0].set(a);clocks[1].set(b);clocks[2].set(projectAt(position))},
   prepareSound:us=>mix.prepare(projectAt(us),routing.current),
   sound:us=>mix.sync(projectAt(us),routing.current),
   playing:value=>{setPlaying(value);if(!value)mix.pause()},error:setError
  });
  if(rate!==1)preview.setMapping(offset,rate);
  engine.current=preview;lastMapping.current={offset,rate};void preview.seek(0,initialPosition.current);
  return()=>{preview.dispose();mix.dispose();if(engine.current===preview)engine.current=null};
 },[reference.id,source.id,aPts,sourcePts,loading]);
 useEffect(()=>{
  const preview=engine.current;if(!preview||lastMapping.current?.offset===offset&&lastMapping.current.rate===rate)return;
  lastMapping.current={offset,rate};
  const position=clocks[0].get();preview.setMapping(offset,rate);void preview.seek(0,position);
 },[offset,rate]);
 useEffect(()=>()=>clocks.forEach(c=>c.dispose()),[]);
 useComparisonOverlay(videos,overlay);
 function seek(i:0|1,us:number){setError('');void engine.current?.seek(i,us)}
 function ranges(aIn=ai,aOut=ao,bIn=bi,duration=bDuration):TimelineEdit{
  const values:Extract<TimelineEdit,{kind:'precisePair'}>['ranges']=[];
  if(aClip&&(aIn!==aClip.sourceInUs||aOut-aIn!==aClip.durationUs))values.push({clipId:aClip.id,sourceAssetId:aClip.sourceAssetId,sourceInUs:aIn,durationUs:aOut-aIn});
  if(bClip)values.push({clipId:bClip.id,sourceAssetId:sourceId,sourceInUs:bIn,durationUs:duration,playbackRate:rate});
  return {kind:'precisePair',ranges:values};
 }
 function changeRate(value:string){
  const next=Number(value);setRateText(value);setError('');engine.current?.pause();
  if(!value||!Number.isFinite(next)||next<minPlaybackRate||next>maxPlaybackRate)return;
  setRate(next);setBo(bi+sourceDuration({durationUs:bDuration,playbackRate:next}));
 }
 function bRangeDuration(bIn:number,bOut:number){
  return bOut-bIn===bo-bi?bDuration:Math.round((bOut-bIn)/rate);
 }
 function setBRange(bIn:number,bOut:number,duration=bRangeDuration(bIn,bOut)){
  setBDuration(duration);setBi(bIn);setBo(bOut);
 }
 function changeRange(aIn:number,aOut:number,bIn:number,bOut:number){
  try{
   if(aIn<0||aOut>reference.durationUs||aOut<=aIn)throw Error('A 已到素材边界');
   if(bIn<0||bOut>source.durationUs||bOut<=bIn)throw Error('B 已到素材边界');
   const duration=bRangeDuration(bIn,bOut);
   applyTimeline(p,ranges(aIn,aOut,bIn,duration));engine.current?.pause();setError('');setAi(aIn);setAo(aOut);setBRange(bIn,bOut,duration);
  }catch(e){setError(String(e))}
 }
 function shift(i:0|1,direction:-1|1){
  const start=i===0?ai:bi,target=adjacentFrame(i===0?aPts:sourcePts,start,direction),delta=target-start;
  if(!delta){setError('已到素材帧边界');return}
  changeRange(i===0?ai+delta:ai,i===0?ao+delta:ao,i===1?bi+delta:bi,i===1?bo+delta:bo);
 }
 function adjust(i:0|1,edge:'in'|'out',direction:-1|1){
  const amount=Math.round(Number(seconds)*1e6);
  if(!Number.isSafeInteger(amount)||amount<=0){setError('请输入大于零的调整秒数');return}
  const delta=direction*amount;
  changeRange(ai+(i===0&&edge==='in'?delta:0),ao+(i===0&&edge==='out'?delta:0),bi+(i===1&&edge==='in'?delta:0),bo+(i===1&&edge==='out'?delta:0));
 }
 function choose(id:string){
  engine.current?.pause();initialPosition.current=clocks[0].get();setLoading(true);setSourcePts([]);setSourceId(id);
  const start=id===bClip?.sourceAssetId?bClip.sourceInUs:0;setBRange(start,start+bo-bi);
 }
 if(!aClip||!bClip)return <p role="alert">请选择时间上有重叠的 A、B 片段进行精确调整。</p>;
 const rows=[{role:'A' as const,asset:reference,start:ai,end:ao,setStart:setAi,setEnd:setAo,original:aClip},{role:'B' as const,asset:source,start:bi,end:bo,setStart:(us:number)=>setBRange(us,bo),setEnd:(us:number)=>setBRange(bi,us),original:bClip}];
 const changes=rows.map(row=>`${row.role} 入点 ${((row.start-row.original.sourceInUs)/1e6).toFixed(3)} 秒 · 出点 ${((row.end-row.original.sourceInUs-sourceDuration(row.original))/1e6).toFixed(3)} 秒`);
 return <div className="precise-editor refined-editor">
  <div className="precise-project-controls"><ProjectPosition clock={clocks[2]}/>
   <AudioMonitor label="精确调整试听音轨" value={sound} onChange={setSound} hasMusic={p.tracks.some(track=>track.role==='music'&&track.clipIds.length>0)}/>
  </div>
  {startTime!==projectTime&&<p className="precise-boundary" role="status">原播放头位于所选 A/B 重叠范围外，已定位至 {formatTime(startTime)}。</p>}
  <div className={overlay?'precise-pair aligned':'precise-pair'} style={{'--overlay-opacity':opacity/100} as React.CSSProperties}>
   {rows.map((row,i)=><section key={row.role}>
   <div className="precise-heading"><h3>{row.role} · {row.asset.name}</h3>{i===1&&<select aria-label="精调 B 来源" value={sourceId} disabled={saving} onChange={e=>choose(e.target.value)}>{p.assets.filter(a=>a.role==='B').map(a=><option key={a.id} value={a.id} disabled={a.status!=='online'}>{a.note||a.name}</option>)}</select>}</div>
    <video className="precise-video" ref={el=>{videos.current[i]=el}} muted playsInline preload="auto"/>
   </section>)}
  </div>
  <div className="comparison-controls">
   {([0,1] as const).map(i=><div className={'frame-controls-side side-'+i} key={i}><button aria-label={`精调 ${rows[i].role} 上一帧`} disabled={!ready||saving} onClick={()=>seek(i,adjacentFrame(i===0?aPts:sourcePts,clocks[i].get(),-1))}>上一帧</button><button aria-label={`精调 ${rows[i].role} 下一帧`} disabled={!ready||saving} onClick={()=>seek(i,adjacentFrame(i===0?aPts:sourcePts,clocks[i].get(),1))}>下一帧</button></div>)}
   <button className="sync-play primary" disabled={!ready||saving} aria-pressed={playing} onClick={()=>void engine.current?.toggle(clocks[0].get())}>{playing?'同步暂停':'同步播放'}</button>
  </div>
  <div className="precise-range-pair">{rows.map((row,index)=>{const i=index as 0|1;return <section key={row.role}>
   <PreviewTimeline role={row.role} duration={row.asset.durationUs} clock={clocks[i]} seek={us=>seek(i,us)}/>
   <div className="precise-fields"><label>入点<TimecodeField label={`精调 ${row.role} 入点`} value={row.start} duration={row.asset.durationUs} disabled={saving} onChange={value=>{engine.current?.pause();row.setStart(value)}}/></label><label>出点<TimecodeField label={`精调 ${row.role} 出点`} value={row.end} duration={row.asset.durationUs} disabled={saving} onChange={value=>{engine.current?.pause();row.setEnd(value)}}/></label></div>
   <div className="range-actions"><button disabled={!ready||saving} onClick={()=>{engine.current?.pause();row.setStart(clocks[i].get())}}>设为入点</button><button disabled={!ready||saving} onClick={()=>{engine.current?.pause();row.setEnd(clocks[i].get())}}>设为出点</button><button disabled={!ready||saving} onClick={()=>seek(i,row.start)}>跳到入点</button><span>平移取材范围</span><button aria-label={`精调 ${row.role} 取材前移一帧`} disabled={!ready||saving} onClick={()=>shift(i,-1)}>← 1 帧</button><button aria-label={`精调 ${row.role} 取材后移一帧`} disabled={!ready||saving} onClick={()=>shift(i,1)}>1 帧 →</button></div>
   <div className="range-actions seconds-actions">{(['in','out'] as const).map(edge=><React.Fragment key={edge}><span>{edge==='in'?'入点':'出点'}</span>{([-1,1] as const).map(direction=><button key={direction} aria-label={`精调 ${row.role} ${edge==='in'?'入点':'出点'}${direction===1?'加秒':'减秒'}`} disabled={!ready||saving} onClick={()=>adjust(i,edge,direction)}>{direction===1?'+':'−'} {seconds||'0'} 秒</button>)}</React.Fragment>)}</div>
  </section>})}</div>
  <div className="precise-bottom"><div className="precise-overlap"><button aria-pressed={overlay} onClick={()=>setOverlay(v=>!v)}>对齐检查</button>{overlay&&<label>叠加比例<input aria-label="叠加比例" type="range" min="0" max="100" value={opacity} onChange={e=>setOpacity(Number(e.target.value))}/></label>}<label>调整秒数<input aria-label="精调调整秒数" type="number" min="0.000001" step="any" value={seconds} disabled={saving} onChange={e=>setSeconds(e.target.value)}/></label><label title="修改 B 的素材出点，保持时间线时长">B 倍速<input aria-label="B 倍速" aria-invalid={!validRate} type="number" min={minPlaybackRate} max={maxPlaybackRate} step="any" required value={rateText} disabled={saving} onChange={e=>changeRate(e.target.value)}/>×</label></div>
   <p className={error||speedError?'error-text':'subtle'} role={error||speedError?'alert':undefined}>{error||speedError||changes.join('　｜　')+(sourceId!==bClip.sourceAssetId?'　｜　替换 B 来源':'')}</p>
   <footer><span className="precise-footer-spacer"/><button disabled={saving} onClick={cancel}>取消</button><button className="primary" disabled={!valid||saving} onClick={async e=>{if(!validTimeFields(e.currentTarget.closest('.precise-editor')))return;engine.current?.pause();setSaving(true);try{if(await apply(ranges()))cancel()}finally{setSaving(false)}}}>应用</button></footer>
  </div>
 </div>;
}
