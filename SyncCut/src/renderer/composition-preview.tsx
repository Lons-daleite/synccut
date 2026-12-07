import React,{useEffect,useRef,useState} from 'react';
import {compositionDuration,compositionSegments} from '../shared/composition';
import {formatTime,type Project} from '../shared/model';
import {sourceTime} from '../shared/timeline';
import {PlaybackService} from './playback';

export function CompositionPreview({project}:{project:Project}){
 const a=useRef<HTMLVideoElement>(null),b=useRef<HTMLVideoElement>(null),engine=useRef<PlaybackService|null>(null);
 const [time,setTime]=useState(0),[playing,setPlaying]=useState(false),[error,setError]=useState('');
 const duration=compositionDuration(project);
 useEffect(()=>{
  const tracks=project.tracks.filter(t=>t.kind==='audio'||t.id==='video-a'||t.id==='video-b');
  const clips=[...project.clips.filter(c=>project.tracks.find(t=>t.id===c.trackId)?.kind==='audio'),...compositionSegments(project).flatMap((s,i)=>s.clip?[{...s.clip,id:'preview-'+i,trackId:'video-a',timelineStartUs:s.start,sourceInUs:sourceTime(s.clip,s.start),durationUs:s.end-s.start}]:[])];
  const preview=new PlaybackService(a.current!,b.current!,{...project,tracks,clips},{time:setTime,status:value=>setPlaying(value!=='paused'),b:()=>{},error:setError,peak:()=>{}});engine.current=preview;void preview.seek(0);
  return()=>{preview.dispose();engine.current=null};
 },[project]);
 return <div className="composition-preview"><div className="composition-screen"><video ref={a} playsInline muted/><video ref={b} hidden playsInline muted/></div><div className="composition-controls"><button disabled={!duration} onClick={()=>{const player=engine.current;if(!player)return;if(player.canPause)player.pause();else{setError('');if(time>=duration-1)void player.seek(0);void player.playTogether()}}}>{playing?'暂停预览':'播放预览'}</button><input aria-label="成片预览时间轴" type="range" min={0} max={Math.max(0,duration-1)} step={1} value={Math.min(time,Math.max(0,duration-1))} disabled={!duration} onChange={e=>{setError('');void engine.current?.seek(Number(e.target.value))}}/><time>{formatTime(time)} / {formatTime(duration)}</time></div>{error&&<p role="alert">预览失败。{error.replace(/^Error:\s*/, '')}</p>}</div>;
}
