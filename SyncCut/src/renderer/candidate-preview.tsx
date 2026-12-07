import React,{useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {adjacentFrame,formatTime,type Command,type ViewState} from '../shared/model';
import {candidateGroups,candidateRange} from '../shared/candidates';
import {matching,type Candidate,type MatchRun} from '../shared/match';
import {clipRate} from '../shared/clip-timing';
import {Modal} from './dialog';
import {PrecisePlayback} from './precise-playback';
import {TimeClock} from './transport';
import {TimeInput} from './time-input';
import {TimeReadout} from './transport-view';
import {useComparisonOverlay} from './precise';

function CandidateTimeline({clock,start,end,seek}:{clock:TimeClock;start:number;end:number;seek:(us:number)=>void}){
 const value=useSyncExternalStore(clock.subscribe,clock.get);
 return <div className="candidate-timebar"><TimeInput label="预览 A 时间跳转" time={value} duration={end} disabled={false} seek={seek}/>
  <input aria-label="候选预览时间轴" type="range" min={start} max={Math.max(start,end-1)} step="1" value={Math.max(start,Math.min(end-1,value))} onChange={e=>seek(Number(e.target.value))}/>
  <div className="candidate-ticks">{Array.from({length:5},(_,i)=><span key={i}>{formatTime(start+(end-start)*i/4)}</span>)}</div>
 </div>;
}

export function CandidatePreview({state,run,initialId,act,onClose,commandError}:{state:ViewState;run:MatchRun;initialId:string;act:(c:Command)=>Promise<unknown>;onClose:()=>void;commandError:string}){
 const p=state.project!;
 const groups=useMemo(()=>candidateGroups(run),[run]);
 const [groupKey,setGroupKey]=useState(()=>groups.find(g=>[...g.preferred,...g.alternatives].some(c=>c.id===initialId))?.key??groups[0]?.key);
 const [candidateId,setCandidateId]=useState(initialId),[stable,setStable]=useState(false);
 const group=groups.find(g=>g.key===groupKey)??groups[0];
 const choices=useMemo(()=>group?run.candidates.filter(c=>c.aStartUs<group.end&&c.aEndUs>group.start):[],[run,group]);
 const candidate=run.candidates.find(c=>c.id===candidateId)??choices[0];
 const range=candidate&&candidateRange(candidate,stable?'stable':'full');
 const a=p.assets.find(a=>a.id===p.referenceAssetId)!,b=p.assets.find(a=>a.id===candidate?.sourceAssetId);
 const [clocks]=useState(()=>[new TimeClock(),new TimeClock()] as const),videos=useRef<(HTMLVideoElement|null)[]>([]);
 const engine=useRef<PrecisePlayback|null>(null),positions=useRef<[number[],number[]]>([[],[]]);
 const position=useRef(candidate?.aStartUs??0);
 const [ready,setReady]=useState(false),[playing,setPlaying]=useState(false),[error,setError]=useState('');
 const [overlay,setOverlay]=useState(false),[opacity,setOpacity]=useState(50);
 const busy=!!state.busy||matching(state.matchTask);
 useEffect(()=>{
  if(!candidate||!range||!b)return;
  let active=true;setReady(false);setError('');
  const start=range.aStartUs,end=range.aEndUs,rate=clipRate(range),offset=range.sourceInUs-rate*start;
  const load=async(id:string)=>{const reply=await window.SyncCut.frames(id);if(!reply.ok)throw Error(reply.message);return reply.value};
  void Promise.all([load(a.id),load(b.id)]).then(pts=>{
   if(!active||!videos.current[0]||!videos.current[1])return;
   positions.current=pts;
   const preview=new PrecisePlayback([videos.current[0],videos.current[1]],[a,b],pts,offset,{
    position:(us,bUs)=>{position.current=us;clocks[0].set(us);clocks[1].set(bUs)},playing:setPlaying,error:setError
   },{start,end});
   if(rate!==1)preview.setMapping(offset,rate);
   engine.current=preview;
   void preview.seek(0,position.current).then(ok=>{if(active)setReady(ok)});
  }).catch(e=>{if(active)setError(String(e))});
  return()=>{active=false;engine.current?.dispose();engine.current=null};
 },[a.id,b?.id,candidate?.id,range?.aStartUs,range?.aEndUs]);
 useEffect(()=>()=>clocks.forEach(c=>c.dispose()),[]);
 useComparisonOverlay(videos,overlay);
 if(!candidate||!range||!b||!group)return null;
 function selectGroup(key:string){
  const next=groups.find(g=>g.key===key);if(!next)return;
  engine.current?.pause();position.current=next.start;setStable(false);setGroupKey(key);setCandidateId(next.preferred[0].id);
 }
 function selectCandidate(id:string){engine.current?.pause();setCandidateId(id)}
 function seek(i:0|1,us:number){setError('');void engine.current?.seek(i,us)}
 const canStable=candidate.stableRange?candidate.stableRange.aEndUs>candidate.stableRange.aStartUs:true;
 const review=(range:'stable'|'full')=>void act({type:'reviewCandidate',runId:run.id,candidateId:candidate.id,decision:'accepted',range,expectedRevision:p.revision});
 return <Modal title="匹配预览" page onClose={onClose} footer={<><button onClick={onClose}>返回候选</button><span className="subtle">{candidate.reviewState==='accepted'?`已采用${candidate.adoptedRange==='stable'?'稳定段':'完整段'}`:candidate.reviewState==='rejected'?'已拒绝':'待审核'}</span><span className="precise-footer-spacer"/><button disabled={busy} onClick={()=>review('full')}>采用完整段</button><button className="primary" disabled={busy||!canStable} onClick={()=>review('stable')}>采用稳定段</button></>}>
  <div className="candidate-preview">
   <div className="candidate-selection"><label>审核片段<select aria-label="审核片段" value={group.key} onChange={e=>selectGroup(e.target.value)}>{groups.map((g,i)=><option key={g.key} value={g.key}>{i+1}. A {formatTime(g.start)} – {formatTime(g.end)}</option>)}</select></label>
    <label>匹配来源<select aria-label="匹配来源" value={candidate.id} onChange={e=>selectCandidate(e.target.value)}>{choices.map((c,i)=>{const asset=p.assets.find(a=>a.id===c.sourceAssetId);return <option key={c.id} value={c.id}>{i+1}. {asset?.note||asset?.name} · {formatTime(c.sourceInUs)} – {formatTime(c.sourceOutUs)}{c.reviewState==='accepted'?' · 已采用':''}</option>})}</select></label>
   </div>
   <div className="candidate-view-options"><strong>完整段 {formatTime(candidate.aEndUs-candidate.aStartUs)} · 稳定段 {formatTime(candidateRange(candidate,'stable').aEndUs-candidateRange(candidate,'stable').aStartUs)}{clipRate(candidate)!==1&&` · B ${clipRate(candidate).toFixed(3)}×`}</strong><span className="precise-footer-spacer"/>{overlay&&<label>B 叠加比例<input aria-label="预览叠加比例" type="range" min="0" max="100" value={opacity} onChange={e=>setOpacity(Number(e.target.value))}/></label>}<button aria-pressed={!overlay} onClick={()=>setOverlay(false)}>双画面对照</button><button aria-pressed={overlay} onClick={()=>setOverlay(true)}>对齐检查</button></div>
   <div className={overlay?'precise-pair aligned':'precise-pair'} style={{'--overlay-opacity':opacity/100} as React.CSSProperties}>{[a,b].map((asset,i)=><section key={i}><div className="precise-heading"><h3>{i===0?'A · 参考画面':'B · 匹配画面'}　{asset.note||asset.name}</h3><TimeReadout clock={clocks[i]}/></div><video className="precise-video" ref={el=>{videos.current[i]=el}} muted playsInline preload="auto"/></section>)}</div>
   <div className="candidate-track"><div className="candidate-track-heading"><strong>候选时间轴</strong><span className="subtle">稳定段 · 完整段边缘</span></div><div className="candidate-bands"><div style={{left:((candidateRange(candidate,'stable').aStartUs-candidate.aStartUs)/(candidate.aEndUs-candidate.aStartUs)*100)+'%',width:((candidateRange(candidate,'stable').aEndUs-candidateRange(candidate,'stable').aStartUs)/(candidate.aEndUs-candidate.aStartUs)*100)+'%'}}/></div><CandidateTimeline clock={clocks[0]} start={range.aStartUs} end={range.aEndUs} seek={us=>seek(0,us)}/></div>
   <div className="candidate-transport"><button className="primary" disabled={!ready} onClick={()=>void engine.current?.toggle(clocks[0].get())}>{playing?'同步暂停':'同步播放'}</button><button aria-label="预览 A 上一帧" disabled={!ready} onClick={()=>seek(0,adjacentFrame(positions.current[0],clocks[0].get(),-1))}>上一帧</button><button aria-label="预览 A 下一帧" disabled={!ready} onClick={()=>seek(0,adjacentFrame(positions.current[0],clocks[0].get(),1))}>下一帧</button><TimeReadout clock={clocks[0]}/><span className="precise-footer-spacer"/><span className="subtle">预览范围</span><button aria-pressed={!stable} onClick={()=>setStable(false)}>完整段</button><button aria-pressed={stable} disabled={!canStable} onClick={()=>setStable(true)}>稳定段</button></div>
   {(error||commandError)&&<p className="error-text" role="alert">{error||commandError}</p>}
  </div>
 </Modal>;
}
