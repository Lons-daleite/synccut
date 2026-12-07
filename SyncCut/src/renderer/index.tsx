import {thumbnailCache} from './thumbnail-cache';
import {mergeViewUpdate,type ViewUpdate} from '../shared/view-update';
import {candidateRange} from '../shared/candidates';
import {MusicImport} from './music-import';
import React,{useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {Modal,DialogHost,DialogController,type ModalProps} from './dialog';
import {adjacentFrame,formatTime,type Command,type DesktopApi,type MediaAsset,type ViewState} from '../shared/model';
import './style.css';
import {matching,type Candidate} from '../shared/match';
import {RegionEditor} from './regions';
import {MatchDialog,CandidateList} from './matching';
import {SettingsDialog} from './settings';
import {VolumeSlider} from './volume';
import {Timeline,ClipProperties} from './timeline';
import {PreciseEditor} from './precise';
import {CandidatePreview} from './candidate-preview';
import {PlaybackService,type PlaybackStatus} from './playback';
import {TrackAudioMenu,allAudio} from './audio-monitor';
import {TimeClock} from './transport';
import {TimeReadout} from './transport-view';
import {ExportDialog} from './exporting';
import {clipAt,sourceTime,type TimelineEdit} from '../shared/timeline';
import type {Clip} from '../shared/model';
declare global {interface Window {SyncCut:DesktopApi}}
const api=window.SyncCut;
const empty:ViewState={project:null,filePath:null,dirty:false,recoveryAt:null,recoveries:[],busy:null,notice:null};
function Icon({name}:{name:string}){const paths:Record<string,React.ReactNode>={
 layers:<><path d="m3 7 9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5"/></>,folder:<path d="M3 6h7l2 3h9v11H3z"/>,import:<><path d="M12 3v13m-4-4 4 4 4-4M4 15v6h16v-6"/></>,save:<><path d="M4 3h14l3 3v15H3V3zM7 3v6h10V3M7 21v-8h10v8"/></>,play:<path d="m8 4 12 8-12 8z"/>,pause:<><path d="M8 4v16M16 4v16"/></>,chevron:<path d="m8 5 7 7-7 7"/>,back:<path d="m15 5-7 7 7 7"/>,video:<><rect x="3" y="5" width="14" height="14" rx="2"/><path d="m17 9 4-3v12l-4-3"/></>,sound:<><path d="M3 9h4l5-5v16l-5-5H3zM16 8c3 2 3 6 0 8M19 5c6 4 6 10 0 14"/></>,muted:<><path d="M3 9h4l5-5v16l-5-5H3zM16 9l5 6M21 9l-5 6"/></>,link:<><path d="m9 15 6-6M8 13l-2 2a3 3 0 0 0 4 4l3-3M11 8l3-3a3 3 0 0 1 4 4l-2 2"/></>,trash:<><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/></>,undo:<><path d="M8 3 3 8l5 5M3 8h12a6 6 0 0 1 0 12"/></>,split:<><path d="M12 2v20M3 7h5v10H3M21 7h-5v10h5"/></>,plus:<path d="M12 4v16M4 12h16"/>,check:<path d="m4 12 5 5L20 6"/>,search:<><circle cx="10" cy="10" r="6"/><path d="m15 15 6 6"/></>,close:<path d="m5 5 14 14M5 19 19 5"/>,lock:<><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V6a4 4 0 0 1 8 0v4"/></>};return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]??paths.layers}</svg>}
function Button({children,icon,...props}:React.ButtonHTMLAttributes<HTMLButtonElement>&{icon?:string}){return <button {...props}>{icon&&<Icon name={icon}/>} {children}</button>}
function RegionPage(props:ModalProps){return <Modal {...props} page/>}
function Note({asset,disabled,commit}:{asset:MediaAsset;disabled:boolean;commit:(note:string)=>void}){const [text,setText]=useState(asset.note),focused=useRef(false);useEffect(()=>setText(asset.note),[asset.id]);useEffect(()=>{if(!focused.current)setText(asset.note)},[asset.note]);return <input aria-label={`${asset.name} 备注`} value={text} maxLength={2000} disabled={disabled} placeholder="添加备注" onFocus={()=>{focused.current=true}} onBlur={()=>{focused.current=false}} onChange={e=>{setText(e.target.value);commit(e.target.value)}}/>}
function Preview({asset,role,clock,videoRef,fullscreen,onFullscreen,toggle,playing}:{asset?:MediaAsset;role:'A'|'B';clock:TimeClock;videoRef:React.RefObject<HTMLVideoElement|null>;fullscreen:boolean;onFullscreen:(role:'A'|'B',element:HTMLElement)=>void;toggle:()=>void;playing:boolean}){
 const [error,setError]=useState(false);useEffect(()=>{setError(false)},[asset?.id,asset?.path]);
 return <section className="player" data-preview-role={role}><div className="player-head"><span className="source">{role}</span><strong>{role==='A'?'参考视频':asset?.name??'素材预览'}</strong><TimeReadout clock={clock}/><button className="preview-fullscreen" disabled={!asset} aria-label={`${role} ${fullscreen?'退出全屏':'全屏预览'}`} onClick={e=>onFullscreen(role,e.currentTarget.closest('.player')!)}>{fullscreen?'退出全屏':'全屏'}</button></div>
  <div className="picture"><video ref={videoRef} src={role==='A'&&asset?.status==='online'?`yh-media://asset/${asset.id}`:undefined} preload="auto" muted playsInline onError={()=>setError(true)}/>{asset?.status!=='online'&&<div className="empty-preview"><Icon name="video"/><span>{asset?'素材离线':role==='A'?'导入 A 参考视频':'选择 B 素材'}</span></div>}{error&&<span className="preview-error">当前编码不能直接预览；请使用可解码素材</span>}</div>
  <div className="fullscreen-controls"><button onClick={toggle}>{playing?'暂停':'播放'}</button><TimeReadout clock={clock}/><button onClick={()=>void document.exitFullscreen()}>退出全屏</button></div><div className="player-foot"><span title={asset?.path}>{asset?.name??'尚未导入'}</span><span>{asset?`${asset.width}×${asset.height} · ${(asset.fpsNum/asset.fpsDen).toFixed(2)} fps${asset.variableFrameRate?' · VFR':''}`:'—'}</span></div>
 </section>
}
function WorkspaceNotice({dialogs,message,id,blocked,hasReference}:{dialogs:DialogController;message:string|null;id?:number;blocked:boolean;hasReference:boolean}){
 const covered=useSyncExternalStore(dialogs.subscribe,dialogs.get)!==null;
 const [expired,setExpired]=useState<number>();
 useEffect(()=>{
  if(id===undefined||covered||blocked||id===expired)return;
  const timer=window.setTimeout(()=>setExpired(id),3000);
  return ()=>window.clearTimeout(timer);
 },[id,covered,blocked,expired]);
 if(blocked)return null;
 if(message&&(id===undefined||(!covered&&id!==expired)))return <div className="status-message" role="status">{message}</div>;
 return !hasReference&&<div className="status-message subdued">新建项目后导入一个 A 和多个 B。</div>;
}
function App(){
 const [dialogs]=useState(()=>new DialogController());const setModal=dialogs.set;
 const [state,setState]=useState<ViewState>(empty),[pending,setPending]=useState(false),[error,setError]=useState(''),[name,setName]=useState('新建项目'),[menu,setMenu]=useState(false),[selected,setSelected]=useState<string|null>(null),[tab,setTab]=useState('素材');
 const [clipIds,setClipIds]=useState<string[]>([]),clipboard=useRef<Clip[]>([]),[hasClipboard,setHasClipboard]=useState(false);
 const [clipId,setClipId]=useState<string|null>(null),[sync,setSync]=useState(true),[playbackB,setPlaybackB]=useState<string|null>(null),[gap,setGap]=useState(false),[bPts,setBPts]=useState<number[]>([]);
 const playback=useRef<PlaybackService|null>(null);const [bTrack,setBTrack]=useState('video-b');
 const [fullscreen,setFullscreen]=useState<'A'|'B'|null>(null);
 function fullscreenPreview(role:'A'|'B',element:HTMLElement){void (document.fullscreenElement?document.exitFullscreen():element.requestFullscreen()).catch(e=>setError(String(e)))}
 useEffect(()=>{const changed=()=>{const role=(document.fullscreenElement as HTMLElement|null)?.dataset.previewRole as 'A'|'B'|undefined;setFullscreen(role??null);void playback.current?.setFullscreen(role??null).catch(e=>setError(String(e)))};document.addEventListener('fullscreenchange',changed);return()=>document.removeEventListener('fullscreenchange',changed)},[]);
 const [playMode,setPlayMode]=useState<'a'|'b'|'sync'>('sync');
 const activeMode=useRef(playMode);
 const [leftWidth,setLeftWidth]=useState(206),[rightWidth,setRightWidth]=useState(222),[leftHidden,setLeftHidden]=useState(false),[rightHidden,setRightHidden]=useState(false);
 const [runId,setRunId]=useState<string|null>(null),[candidateId,setCandidateId]=useState<string|null>(null),bTarget=useRef<number|null>(null);
 const [previewId,setPreviewId]=useState<string|null>(null);
 useEffect(()=>setPreviewId(null),[state.project?.id]);
 const [clocks]=useState(()=>({a:new TimeClock(),b:new TimeClock()}));
 const playheadAtDialog=useRef(0);
 function openAtPlayhead(dialog:'music'|'precise'){playback.current?.pause();playheadAtDialog.current=clocks.a.get();setError('');setModal(dialog)}
 const [playbackStatus,setPlaybackStatus]=useState<PlaybackStatus>('paused'),[pts,setPts]=useState<number[]>([]);
 const playing=playbackStatus!=='paused';
 const aVideo=useRef<HTMLVideoElement>(null),bVideo=useRef<HTMLVideoElement>(null);
 useEffect(()=>{
  const video=aVideo.current;
  const refresh=()=>thumbnailCache.setForegroundBlocked(playbackStatus==='preparing'||pending||!pts.length||!video||video.readyState<2||video.seeking);
  refresh();video?.addEventListener('loadeddata',refresh);video?.addEventListener('seeking',refresh);video?.addEventListener('seeked',refresh);
  return()=>{video?.removeEventListener('loadeddata',refresh);video?.removeEventListener('seeking',refresh);video?.removeEventListener('seeked',refresh)};
 },[playbackStatus,pending,pts]);

 const [previewRatio,setPreviewRatio]=useState(50),[timelineHeight,setTimelineHeight]=useState<number|null>(null);
 const previewGrid=useRef<HTMLDivElement>(null),workspace=useRef<HTMLElement>(null);
 const resizeSession=useRef<{axis:'width'|'height';box:DOMRect;value:number;raf:number}|null>(null);
 function paintResize(){const session=resizeSession.current,host=workspace.current;if(!session||!host)return;session.raf=0;if(session.axis==='width'){host.style.setProperty('--preview-left',`${session.value}fr`);host.style.setProperty('--preview-right',`${100-session.value}fr`)}else host.style.setProperty('--timeline-height',`${session.value}px`)}
 function resizePreview(e:React.PointerEvent<HTMLDivElement>){const d=resizeSession.current;if(!d)return;const box=d.box;if(d.axis==='width'){const minimum=Math.min(45,280/box.width*100);d.value=Math.max(minimum,Math.min(100-minimum,(e.clientX-box.left)/box.width*100))}else d.value=Math.max(220,Math.min(box.height-350,box.bottom-e.clientY-22));if(!d.raf)d.raf=requestAnimationFrame(paintResize)}
 function finishResize(){const d=resizeSession.current;if(!d)return;cancelAnimationFrame(d.raf);paintResize();resizeSession.current=null;if(d.axis==='width')setPreviewRatio(d.value);else setTimelineHeight(d.value);if(workspace.current){delete workspace.current.dataset.resizing;workspace.current.dispatchEvent(new Event('timeline-layout-settled'))}}
 function resizeHandle(axis:'width'|'height'){return {onPointerDown:(e:React.PointerEvent<HTMLDivElement>)=>{if(e.button!==0)return;const box=(axis==='width'?previewGrid.current:workspace.current)?.getBoundingClientRect();if(!box)return;e.preventDefault();resizeSession.current={axis,box,value:axis==='width'?previewRatio:workspace.current!.querySelector('.timeline')!.getBoundingClientRect().height,raf:0};workspace.current!.dataset.resizing='true';e.currentTarget.setPointerCapture(e.pointerId)},onPointerMove:(e:React.PointerEvent<HTMLDivElement>)=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resizePreview(e)},onPointerUp:finishResize,onPointerCancel:finishResize,onLostPointerCapture:finishResize,onDoubleClick:()=>axis==='width'?setPreviewRatio(50):setTimelineHeight(null)}}
 useEffect(()=>()=>{if(resizeSession.current)cancelAnimationFrame(resizeSession.current.raf)},[]);
 const liveState=useRef<ViewState>(empty),operationQueue=useRef<Promise<unknown>>(Promise.resolve()),pendingCount=useRef(0);
 const pendingTimelineCount=useRef(0),timelineCommitPending=useRef(false);
 const deferredTimelineSeek=useRef<{projectId:string;us:number}|null>(null);
 const viewSequence=useRef(0),reportVersion=useRef(-1);
 function updateView(update:ViewUpdate){
  if(update.sequence<=viewSequence.current)return;
  const value=mergeViewUpdate(liveState.current,reportVersion.current,update);
  if(!value){void api.readUpdate().then(r=>{if(r.ok)updateView(r.value)});return}
  viewSequence.current=update.sequence;reportVersion.current=update.reportVersion;liveState.current=value;setState(value);
 }
 useEffect(()=>api.flushOnClose(()=>operationQueue.current),[]);
 const p=state.project,a=p?.assets.find(x=>x.id===p.referenceAssetId),sources=p?.assets.filter(x=>x.role==='B')??[],selectedAsset=p?.assets.find(x=>x.id===selected),b=p?.assets.find(x=>x.id===playbackB)??(selectedAsset?.role==='B'?selectedAsset:sources[0]),properties=selectedAsset??a;
 useEffect(()=>{
  const update=()=>{
   const current=liveState.current.project,clip=current?.clips.find(c=>c.id===clipId),time=clocks.a.get();
   const sourceUs=clip?sourceTime(clip,Math.max(clip.timelineStartUs,Math.min(clip.timelineStartUs+clip.durationUs-1,time))):time;
   thumbnailCache.setFocus(clip?.sourceAssetId??current?.referenceAssetId??'',sourceUs);
  };
  update();return clocks.a.subscribe(update);
 },[p?.id,p?.timelineRevision,clipId]);
 const selectedClip=p?.clips.find(c=>c.id===clipId);
 useEffect(()=>{if(selectedClip)setSelected(selectedClip.sourceAssetId)},[selectedClip?.id,selectedClip?.sourceAssetId]);
 const taskActive=matching(state.matchTask),busy=pending||!!state.busy||taskActive;
 const seekBusy=!!state.busy||taskActive||(pending&&pendingTimelineCount.current!==pendingCount.current);
 const currentRun=p?.matchRuns.find(r=>r.id===runId)??p?.matchRuns.at(-1),candidate=currentRun?.candidates.find(c=>c.id===candidateId);
 useEffect(()=>{setRunId(null);setCandidateId(null)},[p?.id]);
 useEffect(()=>{setRunId(p?.matchRuns.at(-1)?.id??null)},[p?.matchRuns.length]);
 function previewCandidate(input:Candidate){playback.current?.pause();setRunId(input.matchRunId);setCandidateId(input.id);setPreviewId(input.id)}
 function selectAsset(id:string){setClipId(null);setCandidateId(null);setSelected(id);if(p?.assets.find(x=>x.id===id)?.role==='B'){setSync(false);playback.current?.setSync(false);void playback.current?.inspect(id,0)}}
 function selectClip(c:Clip,additive=false){const t=p?.tracks.find(t=>t.id===c.trackId);if(t?.role==='B'){const v=t.kind==='video'?t:p?.tracks.find(v=>v.kind==='video'&&(t.pairId?v.pairId===t.pairId:v.id==='video-b'));if(v){setBTrack(v.id);playback.current?.setBTrack(v.id)}}const ids=additive?(clipIds.includes(c.id)?clipIds.filter(id=>id!==c.id):[...clipIds,c.id]):[c.id];setClipIds(ids);setClipId(ids.includes(c.id)?c.id:ids.at(-1)??null);setSelected(c.sourceAssetId);setCandidateId(c.candidateId??null);const run=p?.matchRuns.find(r=>r.candidates.some(x=>x.id===c.candidateId));if(run)setRunId(run.id)}
 function selectMany(ids:string[]){setClipIds(ids);const c=liveState.current.project?.clips.find(c=>c.id===ids.at(-1));setClipId(c?.id??null);if(c){setSelected(c.sourceAssetId);const track=p?.tracks.find(t=>t.id===c.trackId);if(track?.kind==='video'&&track.role==='B'){setBTrack(track.id);playback.current?.setBTrack(track.id)}}}
 function copyClips(){if(!p)return;const chosen=p.clips.filter(c=>clipIds.includes(c.id)&&!p.tracks.find(t=>t.id===c.trackId)?.locked);if(chosen.length){clipboard.current=structuredClone(chosen);setHasClipboard(true)}}
 async function pasteClips(){if(!p||!clipboard.current.length)return;const before=new Set(p.clips.map(c=>c.id));if(await editTimeline({kind:'paste',clips:clipboard.current,atUs:clocks.a.get()})){selectMany((liveState.current.project?.clips??[]).filter(c=>!before.has(c.id)).map(c=>c.id))}}
 function deleteClips(){if(!p)return;const ids=clipIds.filter(id=>!p.tracks.find(t=>t.id===p.clips.find(c=>c.id===id)?.trackId)?.locked);if(ids.length)void editTimeline({kind:'deleteMany',clipIds:ids})}
 useEffect(()=>{const ids=new Set(p?.clips.map(c=>c.id));setClipIds(current=>current.every(id=>ids.has(id))?current:current.filter(id=>ids.has(id)))},[p?.clips]);
 useEffect(()=>{setClipIds([]);clipboard.current=[];setHasClipboard(false)},[p?.id]);
 async function editTimeline(edit:TimelineEdit){if(!['trackGain','trackMute','trackMutes','gain','clipMute'].includes(edit.kind))playback.current?.pause();const result=await act({type:'timeline',edit,expectedRevision:p!.revision});if(result&&edit.kind==='replaceSource')setSelected(edit.sourceAssetId);return !!result}
 function audioControl(role:'A'|'B'){
  const pairId=p?.tracks.find(t=>t.id===bTrack)?.pairId;
  const track=role==='A'?p?.tracks.find(t=>t.id==='audio-a'):p?.tracks.find(t=>t.kind==='audio'&&t.role==='B'&&(pairId?t.pairId===pairId:t.id==='audio-b'));
  const label=`${track?.name??role} 音轨静音`;
  return <div className="compact-audio"><Button className="icon-button" icon={track?.muted?'muted':'sound'} aria-label={label} title={`${track?.muted?'取消静音':'静音'} ${track?.name??role}`} aria-pressed={!!track?.muted} disabled={!track||busy} onClick={()=>track&&void editTimeline({kind:'trackMute',trackId:track.id,muted:!track.muted})}/><VolumeSlider key={`${p?.id}-${track?.id}`} role={role} gain={track?.gain??1} disabled={!track||busy} preview={gain=>track&&playback.current?.previewTrackGain(track.id,gain)} commit={gain=>track?editTimeline({kind:'trackGain',trackId:track.id,gain}):Promise.resolve(false)}/></div>;
 }

 const canStepB=!busy&&pts.length>0&&!!p?.clips.some(c=>c.groupId&&c.trackId===bTrack);
 function stepB(direction:-1|1){
  const current=liveState.current.project,target=current&&(selectedClip&&current.clips.find(c=>c.id===selectedClip.id&&current.tracks.find(t=>t.id===c.trackId)?.role==='B')||clipAt(current,bTrack,clocks.a.get()));
  if(!canStepB)return;if(!target){setError('当前位置没有 B 匹配片段，请先选中要移动的 B 片段。');return}
  const adjacent=adjacentFrame(pts,target.timelineStartUs,direction),deltaUs=adjacent-target.timelineStartUs;
  if(!deltaUs){setError('已到项目帧边界。');return}
  void editTimeline({kind:'moveMatchGroup',clipId:target.id,deltaUs});
 }
 useEffect(()=>{setClipId(null);setPlaybackB(null);setGap(false)},[p?.id]);
 useEffect(()=>{if(!aVideo.current||!bVideo.current||!p?.referenceAssetId)return;const engine=new PlaybackService(aVideo.current,bVideo.current,p,{time:clocks.a.set,status:setPlaybackStatus,b:(id,us)=>{setPlaybackB(id);clocks.b.set(us);setGap(id===null)},error:setError,peak:()=>{}});playback.current=engine;engine.setSync(sync);return()=>{engine.dispose();playback.current=null}},[p?.id,a?.id]);
 const firstSourceId=sources[0]?.id??null;
 const previousFirstSourceId=useRef<string|null>(null);
 useEffect(()=>{
  if(pending||pendingCount.current)return;
  const target=deferredTimelineSeek.current;
  deferredTimelineSeek.current=null;timelineCommitPending.current=false;
  const engine=playback.current;
  if(!p||!engine){previousFirstSourceId.current=null;return}
  engine.configure(p,target?.projectId===p.id?timelineFrame(target.us):undefined);
  // Auto-preview can only resolve the new source after configure updates the index.
  if(firstSourceId===previousFirstSourceId.current)return;
  previousFirstSourceId.current=firstSourceId;
  if(firstSourceId&&!p.clips.some(c=>c.trackId==='video-b')){
   setSync(false);
   engine.setSync(false);
   void engine.inspect(firstSourceId,0);
  }
 },[p,pending,firstSourceId]);
 useEffect(()=>{let active=true;if(selectedClip)void api.frames(selectedClip.sourceAssetId).then(r=>{if(active){if(r.ok)setBPts(r.value);else setError(r.message)}});return()=>{active=false}},[selectedClip?.sourceAssetId]);
 function panelResize(side:'left'|'right'){return {onPointerDown:(e:React.PointerEvent<HTMLDivElement>)=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId)},onPointerMove:(e:React.PointerEvent<HTMLDivElement>)=>{if(!e.currentTarget.hasPointerCapture(e.pointerId))return;const box=e.currentTarget.parentElement!.getBoundingClientRect();if(side==='left')setLeftWidth(Math.max(170,Math.min(360,e.clientX-box.left)));else setRightWidth(Math.max(190,Math.min(380,box.right-e.clientX)))},onPointerUp:(e:React.PointerEvent<HTMLDivElement>)=>{if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId)},onDoubleClick:()=>side==='left'?setLeftWidth(206):setRightWidth(222)}}

 useEffect(()=>{let active=true;void api.readUpdate().then(r=>{if(!active)return;if(r.ok){updateView(r.value);if(r.value.state.recoveries.length)setModal('recover')}else setError(r.message)});const unsubscribe=api.subscribeUpdate(updateView);return()=>{active=false;unsubscribe()}},[]);
 useEffect(()=>{clocks.a.set(0);clocks.b.set(0);setSelected(null)},[p?.id]);
 useEffect(()=>{clocks.a.set(0);setPts([]);const id=a?.id;let active=true;if(id&&a.status==='online')void api.frames(id).then(r=>{if(active){if(r.ok)setPts(r.value);else setError(r.message)}});return()=>{active=false}},[a?.id,a?.path,a?.status]);

 async function act(command:Command){
  const heavy=!['note','enabled'].includes(command.type);
  const timelineEdit=['timeline','undo','redo'].includes(command.type);
  if(heavy){pendingCount.current++;if(timelineEdit){pendingTimelineCount.current++;timelineCommitPending.current=true}setPending(true)}setError('');if(command.type!=='note')setMenu(false);
  const work=async()=>{try{
   // Queue local form edits before save/open/close. Resolve the expected revision only
   // after preceding commands have completed; the main process still checks it.
   const request='expectedRevision' in command?{...command,expectedRevision:liveState.current.project?.revision??command.expectedRevision}:command;
   const r=await api.commandUpdate(request);if(r.ok){updateView(r.value);return liveState.current}else setError(r.message);
  }catch(e){setError(String(e))}finally{if(heavy){pendingCount.current--;if(timelineEdit)pendingTimelineCount.current--;setPending(pendingCount.current>0)}}};
  const operation=operationQueue.current.then(work);operationQueue.current=operation;return operation;
 }
 function updateAsset(asset:MediaAsset,note:string){void act({type:'note',assetId:asset.id,note,expectedRevision:p!.revision})}
 useEffect(()=>{const handler=(e:KeyboardEvent)=>{
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();if(p&&!busy)void act({type:'save',as:e.shiftKey})}
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='o'){e.preventDefault();if(!busy)void act({type:'open'})}
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='n'){e.preventDefault();if(!busy)setModal('new')}
 };document.addEventListener('keydown',handler);return()=>document.removeEventListener('keydown',handler)},[p,busy]);
 function frameIndex(us:number){let lo=0,hi=pts.length;while(lo<hi){const mid=(lo+hi)>>>1;if(pts[mid]<=us)lo=mid+1;else hi=mid}return Math.max(0,lo-1)}
 function stepA(direction:-1|1){setSync(true);playback.current?.setSync(true,false);void seek(adjacentFrame(pts,clocks.a.get(),direction))}
 function timelineFrame(us:number){const c=p&&clipAt(p,'video-a',us);if(c)return c.timelineStartUs+pts[frameIndex(c.sourceInUs+us-c.timelineStartUs)]-c.sourceInUs;return Math.max(0,Math.round(us))}
 function deferSeek(us:number){
  if(pendingCount.current||timelineCommitPending.current){
   if(p&&pendingCount.current===pendingTimelineCount.current){
    // Keep only the newest pointer target, then decode against the committed
    // timeline. Updating the clock now keeps dragging responsive during IPC.
    deferredTimelineSeek.current={projectId:p.id,us};clocks.a.set(timelineFrame(us));
   }
   return true;
  }
  deferredTimelineSeek.current=null;return false;
 }
 async function seek(us:number){if(!a||!pts.length||deferSeek(us))return;await playback.current?.seek(timelineFrame(us))}
 function scrub(us:number){if(!a||!pts.length||deferSeek(us))return;playback.current?.scrub(timelineFrame(us))}
 function finishScrub(us:number){if(!a||!pts.length||deferSeek(us))return;void playback.current?.finishScrub(timelineFrame(us))}
 const canStart=(mode:'a'|'b'|'sync')=>!busy&&(mode==='b'?b:a)?.status==='online';
 async function togglePlay(mode:'a'|'b'|'sync'=activeMode.current){
  const engine=playback.current;
  if(!engine)return;
  if(engine.canPause&&activeMode.current===mode){engine.pause();return}
  if(!canStart(mode))return;
  setError('');
  activeMode.current=mode;setPlayMode(mode);setSync(mode==='sync');
  if(mode==='sync')await engine.playTogether();
  else if(mode==='a')await engine.playA();
  else await engine.playB();
 }
 useEffect(()=>{const handler=(e:KeyboardEvent)=>{const el=e.target as HTMLElement;if(el.closest('input,textarea,select,[contenteditable=true]')||dialogs.get())return;if(e.code==='Space'){e.preventDefault();if(!e.repeat)void togglePlay();return}if(busy)return;if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();playback.current?.pause();void act({type:e.shiftKey?'redo':'undo',expectedRevision:p!.revision})}else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='c'){e.preventDefault();copyClips()}else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v'){e.preventDefault();void pasteClips()}else if(e.key==='Delete'&&clipIds.length){e.preventDefault();deleteClips()}else if((e.key==='Home'||e.key==='End')&&el.closest('.playhead')){e.preventDefault();void seek(e.key==='Home'?0:pts.at(-1)??0)}else if(e.key==='ArrowLeft'||e.key==='ArrowRight'){if(el.closest('[role=separator]'))return;e.preventDefault();void seek(adjacentFrame(pts,clocks.a.get(),e.key==='ArrowLeft'?-1:1))}};document.addEventListener('keydown',handler);return()=>document.removeEventListener('keydown',handler)},[p,selectedClip,clipIds,dialogs,busy,playing,playMode,pts]);

 const assetRows=(assets:MediaAsset[],role:'A'|'B')=><div className="import-list">{assets.length?assets.map(asset=><div className="import-row" key={asset.id}><span className="source">{role}</span><div className="import-name"><strong title={asset.path}>{asset.name}</strong><small>{formatTime(asset.durationUs)} · {asset.status==='online'?'已连接':asset.status==='changed'?'文件已变化':'离线'}</small></div><Note asset={asset} disabled={busy} commit={note=>updateAsset(asset,note)}/>{role==='B'&&<Button className="icon-button" aria-label={`移除 ${asset.name}`} icon="close" disabled={busy} onClick={()=>void act({type:'remove',assetId:asset.id,expectedRevision:p!.revision})}/>}</div>):<p className="subtle empty-line">{role==='A'?'请选择一个参考视频':'可一次添加多个源视频'}</p>}</div>;
 return <div className="app" data-busy={busy}><header className="topbar"><div className="brand"><span className="brandmark"><Icon name="layers"/></span><div className="brand-copy"><div className="brand-name"><strong>同频剪</strong><span lang="en">SyncCut</span></div><span className="brand-slogan">让两个视频，落在同一条时间线上。</span></div></div>
  <div className="project-menu"><Button className="project-trigger" aria-expanded={menu} disabled={busy} onClick={()=>setMenu(!menu)}><i className={state.dirty?'status-dot dirty':'status-dot'}/><span>{p?.name??'未打开项目'}{p?` · ${a?1:0} 个 A / ${sources.length} 个 B`:''}</span><span className="project-chevron" aria-hidden="true"/></Button>{menu&&<div className="menu" role="menu"><Button onClick={()=>{setMenu(false);setModal('new')}}>新建项目 <kbd>Ctrl+N</kbd></Button><Button onClick={()=>void act({type:'open'})}>打开项目 <kbd>Ctrl+O</kbd></Button><Button disabled={!a} onClick={()=>void act({type:'save',as:true})}>另存为… <kbd>Ctrl+Shift+S</kbd></Button><Button onClick={()=>{setMenu(false);playback.current?.pause();setModal('settings')}}>设置</Button><Button onClick={()=>{setMenu(false);setModal('recover')}}>恢复副本 <span>{state.recoveries.length}</span></Button></div>}</div>
  <div className="header-actions"><Button disabled={busy} onClick={()=>setModal('new')} icon="plus">新建</Button><Button disabled={busy} onClick={()=>void act({type:'open'})} icon="folder">打开</Button><Button disabled={busy||!a} onClick={()=>void act({type:'save'})} icon="save">保存</Button><Button title="另存为工程（Ctrl+Shift+S）" disabled={busy||!a} onClick={()=>void act({type:'save',as:true})}>另存为…</Button><Button disabled={busy} onClick={()=>setModal(p?'import':'new')} icon="import">导入素材</Button><Button disabled={busy||!a} onClick={()=>openAtPlayhead('music')}>导入音乐</Button><Button className="primary" disabled={!a} onClick={()=>{playback.current?.pause();setError('');setModal('export')}}>导出</Button></div>
 </header><main className="workspace" ref={workspace} style={{'--preview-left':`${previewRatio}fr`,'--preview-right':`${100-previewRatio}fr`,'--timeline-height':timelineHeight?`${timelineHeight}px`:undefined} as React.CSSProperties}><div className="edit-top" style={{gridTemplateColumns:`${leftHidden?0:leftWidth}px 20px minmax(0,1fr) 20px ${rightHidden?0:rightWidth}px`}}><aside className="asset-panel" hidden={leftHidden}><div className="panel-title"><strong>B 素材集合</strong><span>{sources.length} 个</span></div>
  <div className="source-list">{sources.length?sources.map((asset,i)=><div className={`source-item ${b?.id===asset.id?'selected':''}`} key={asset.id}><input type="checkbox" aria-label={`搜索 ${asset.name} ${i+1}`} checked={asset.enabled} disabled={busy} onChange={e=>void act({type:'enabled',assetId:asset.id,enabled:e.target.checked,expectedRevision:p!.revision})}/><button className="asset-name" title={asset.path} onClick={()=>selectAsset(asset.id)}><b>B{String(i+1).padStart(2,'0')}</b><span>{asset.note||asset.name}</span>{asset.status!=='online'&&<em>{asset.status==='offline'?'离线':'变化'}</em>}</button></div>):<div className="empty-list">添加 B 素材，建立搜索集合</div>}</div>
  <div className="source-actions"><Button icon="plus" disabled={busy||!p||!a} onClick={()=>void act({type:'import',role:'B',expectedRevision:p!.revision})}>添加素材</Button><Button disabled={!a||!sources.some(s=>s.enabled)} onClick={()=>setModal('match')}>{taskActive?'匹配进度':'匹配集合'}</Button><Button disabled={!a||!sources.some(s=>s.enabled)} onClick={()=>{playback.current?.pause();setModal('region')}}>区域匹配</Button></div><hr/>
  <div className="panel-title"><strong>待剪辑片段</strong></div><Button disabled={!currentRun} onClick={()=>setModal(currentRun?.region?'region':'match')}>审核候选</Button><CandidateList state={state} run={currentRun} preview={previewCandidate}/>

 </aside><div className="panel-edge left"><div className="panel-resize" hidden={leftHidden} role="separator" aria-label="调整左侧面板宽度" aria-orientation="vertical" tabIndex={0} {...panelResize('left')} onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setLeftWidth(w=>Math.max(170,Math.min(360,w+(e.key==='ArrowRight'?10:-10))))}}}/><Button className="panel-collapse" icon={leftHidden?"chevron":"back"} aria-label={leftHidden?"显示素材":"隐藏素材"} aria-expanded={!leftHidden} title={leftHidden?"展开素材面板":"收起素材面板"} onClick={()=>setLeftHidden(v=>!v)}/></div><section className="preview-center"><div className="players" ref={previewGrid} style={{gridTemplateColumns:'minmax(0, var(--preview-left)) 8px minmax(0, var(--preview-right))'}}><div><Preview role="A" asset={a} clock={clocks.a} videoRef={aVideo} fullscreen={fullscreen==='A'} onFullscreen={fullscreenPreview} toggle={()=>void togglePlay()} playing={playing}/><div className="frame-controls"><span>A 播放位置</span><Button className="icon-button" aria-label="A 上一帧" icon="back" disabled={busy||!pts.length||a?.status!=='online'} onClick={()=>stepA(-1)}/><Button className="icon-button" aria-label="A 下一帧" icon="chevron" disabled={busy||!pts.length||a?.status!=='online'} onClick={()=>stepA(1)}/><TimeReadout clock={clocks.a}/></div></div>
 <div className="preview-divider" role="separator" aria-label="调整 A B 预览宽度" aria-orientation="vertical" aria-valuenow={Math.round(previewRatio)} tabIndex={0} {...resizeHandle('width')} onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setPreviewRatio(n=>Math.max(40,Math.min(60,n+(e.key==='ArrowRight'?2:-2))))}}}/><div><Preview role="B" asset={b} clock={clocks.b} videoRef={bVideo} fullscreen={fullscreen==='B'} onFullscreen={fullscreenPreview} toggle={()=>void togglePlay()} playing={playing}/>{gap&&sync&&<div className="gap-label">无匹配</div>}<div className="frame-controls b-frame-controls" tabIndex={0} aria-label="B 片段位置控制区" onKeyDown={e=>{if((e.key==='ArrowLeft'||e.key==='ArrowRight')&&!(e.target as HTMLElement).closest('select,input')){e.preventDefault();e.stopPropagation();stepB(e.key==='ArrowLeft'?-1:1)}}}><span>B 片段位置</span><Button className="icon-button" icon="back" aria-label="B 上一帧" title="B 音画片段向左移动一帧" disabled={!canStepB} onClick={()=>stepB(-1)}/><Button className="icon-button" icon="chevron" aria-label="B 下一帧" title="B 音画片段向右移动一帧" disabled={!canStepB} onClick={()=>stepB(1)}/>{p&&<select className="track-preview-picker" aria-label="B 预览轨道" value={p.tracks.some(t=>t.id===bTrack)?bTrack:'video-b'} onChange={e=>{setBTrack(e.target.value);playback.current?.setBTrack(e.target.value)}}>{p.tracks.filter(t=>t.role==='B'&&t.kind==='video').map((t,i)=><option key={t.id} value={t.id}>{t.name??'B'+(i+1)}</option>)}</select>}</div></div></div>
 <div className="transport playback-buttons" data-playback-status={playbackStatus}>
 <div className="side-playback"><Button className={playing&&playMode==='a'?'active':''} icon={playing&&playMode==='a'?'pause':'play'} onClick={()=>void togglePlay('a')} disabled={!(playing&&playMode==='a')&&!canStart('a')}>{playing&&playMode==='a'?'暂停 A':'播放 A'}</Button>{audioControl('A')}</div>
 <Button className={playing&&playMode==='sync'?'active':''} icon={playing&&playMode==='sync'?'pause':'play'} aria-pressed={playing&&playMode==='sync'} onClick={()=>void togglePlay('sync')} disabled={!(playing&&playMode==='sync')&&!canStart('sync')}>{playing&&playMode==='sync'?'同步暂停':'同步播放'}</Button>
 <div className="side-playback"><Button className={playing&&playMode==='b'?'active':''} icon={playing&&playMode==='b'?'pause':'play'} onClick={()=>void togglePlay('b')} disabled={!(playing&&playMode==='b')&&!canStart('b')}>{playing&&playMode==='b'?'暂停 B':'播放 B'}</Button>{audioControl('B')}</div>
 </div>

 {error&&<div className="status-message error" role="alert"><span>{error}</span><Button className="icon-button" icon="close" aria-label="关闭错误提示" onClick={()=>setError('')}/></div>}
 <WorkspaceNotice dialogs={dialogs} message={state.notice} id={state.transientNoticeId} blocked={!!error} hasReference={!!a}/>
 </section><div className="panel-edge right"><div className="panel-resize" hidden={rightHidden} role="separator" aria-label="调整右侧面板宽度" aria-orientation="vertical" tabIndex={0} {...panelResize('right')} onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setRightWidth(w=>Math.max(190,Math.min(380,w+(e.key==='ArrowLeft'?10:-10))))}}}/><Button className="panel-collapse" icon={rightHidden?"back":"chevron"} aria-label={rightHidden?"显示属性":"隐藏属性"} aria-expanded={!rightHidden} title={rightHidden?"展开属性面板":"收起属性面板"} onClick={()=>setRightHidden(v=>!v)}/></div><aside className="properties" hidden={rightHidden}>{selectedClip&&p&&<ClipProperties clip={selectedClip} p={p} edit={editTimeline} busy={busy}/>}<div className="eyebrow">{candidate?'候选来源':tab==='素材'?'素材属性':'片段属性'}</div>{candidate&&<div className="candidate-gap">A {formatTime(candidate.aStartUs)} – {formatTime(candidate.aEndUs)}<br/>源 {formatTime(candidate.sourceInUs)} – {formatTime(candidate.sourceOutUs)}</div>}{properties?<><h3>{properties.role==='A'?'A · 参考视频':properties.role==='music'?'音乐 · '+properties.name:`B · ${properties.name}`}</h3><div className={`connection ${properties.status!=='online'?'warn':''}`}>{properties.status==='online'?'素材已连接':properties.status==='changed'?'文件内容已变化':'素材离线'}</div><label>文件位置</label><div className="path-field" title={properties.path}>{properties.path}</div><div className="two-fields"><div><label>时长</label><output>{formatTime(properties.durationUs)}</output></div><div>{properties.role!=='music'&&<><label>帧率</label><output>{(properties.fpsNum/properties.fpsDen).toFixed(3)}{properties.variableFrameRate?' VFR':''}</output></>}</div></div><label>备注</label><Note asset={properties} disabled={busy} commit={note=>updateAsset(properties,note)}/><div className="property-line"><span>音频</span><strong>{properties.audioStreamIndex===null?'无音轨':`${properties.sampleRate} Hz`}</strong></div>{properties.role!=='music'&&<div className="property-line"><span>画面</span><strong>{properties.width} × {properties.height}</strong></div>}<div className="property-actions"><Button icon="link" disabled={busy} onClick={()=>void act({type:'relink',assetId:properties.id,expectedRevision:p!.revision})}>重新关联</Button><Button disabled={busy} onClick={()=>void act({type:'recheck'})}>检查素材</Button>{properties.role==='B'&&<Button icon="trash" disabled={busy} onClick={()=>void act({type:'remove',assetId:properties.id,expectedRevision:p!.revision})}>从集合移除</Button>}</div></>:<div className="empty-list">导入素材后查看属性</div>}</aside></div>
 <div className="preview-height-divider" role="separator" aria-label="调整预览区域高度" aria-orientation="horizontal" tabIndex={0} {...resizeHandle('height')} onKeyDown={e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();setTimelineHeight(n=>Math.max(220,Math.min((workspace.current?.clientHeight??800)-350,(n??318)+(e.key==='ArrowUp'?20:-20))))}}}/><Timeline seekReady={pts.length>0} seekBusy={seekBusy} monitorControl={<TrackAudioMenu tracks={p?.tracks??[]} change={(ids,enabled)=>void editTimeline({kind:'trackMutes',trackIds:ids,muted:!enabled})} disabled={!a||busy}/>} state={state} selected={clipId} selectedIds={clipIds} selectMany={selectMany} copy={copyClips} paste={()=>void pasteClips()} hasClipboard={hasClipboard} select={selectClip} clock={clocks.a} seek={us=>void seek(us)} scrub={scrub} finishScrub={finishScrub} edit={editTimeline} undo={redo=>{playback.current?.pause();void act({type:redo?'redo':'undo',expectedRevision:p!.revision})}} switchDraft={id=>{playback.current?.pause();void act({type:'switchDraft',draftId:id,expectedRevision:p!.revision})}} busy={busy} precise={()=>openAtPlayhead('precise')}/></main>
 <DialogHost controller={dialogs}>{modal=><>
 {modal==='export'&&<ExportDialog key={p?.id} state={state} act={act} error={error} onClose={()=>setModal(null)} Modal={Modal}/>}
 {modal==='music'&&p&&a&&<MusicImport current={playheadAtDialog.current} duration={a.durationUs} clips={p.clips} busy={busy} error={error} pick={async()=>{const r=await api.pickMusic();if(!r.ok)throw Error(r.message);return r.value}} insert={async(path,startUs)=>!!await act({type:'importMusic',path,startUs,expectedRevision:p.revision})} cancel={()=>setModal(null)}/>}
 {modal==='precise'&&p&&selectedClip&&<Modal title="精确调整" page onClose={()=>setModal(null)}><PreciseEditor projectTime={playheadAtDialog.current} monitor={allAudio} bTrack={bTrack} clip={selectedClip} p={p} aPts={pts} bPts={bPts} loadFrames={async id=>{const r=await api.frames(id);if(!r.ok)throw Error(r.message);return r.value}} apply={editTimeline} cancel={()=>setModal(null)}/>{error&&<p className="error-text">{error}</p>}</Modal>}
 {modal==='region'&&p&&a&&<MatchDialog state={state} run={currentRun?.region?currentRun:undefined} setRun={setRunId} act={act} preview={previewCandidate} onClose={()=>setModal(null)} Modal={RegionPage} error={error} regionEditor={<RegionEditor state={state} act={act} initialTime={selectedClip?.timelineStartUs??Math.min(clocks.a.get(),Math.max(0,a.durationUs-1000000))} initialEnd={selectedClip?selectedClip.timelineStartUs+selectedClip.durationUs:undefined} report={currentRun?.region} baseRunId={currentRun?.id}/>}/>}
 {modal==='match'&&p&&<MatchDialog state={state} run={currentRun?.region?p.matchRuns.filter(r=>!r.region).at(-1):currentRun} setRun={setRunId} act={act} preview={previewCandidate} onClose={()=>setModal(null)} Modal={Modal} error={error}/>}
 {modal==='new'&&<Modal title="新建项目" closeDisabled={busy} onClose={()=>setModal(null)} footer={<><Button disabled={busy} onClick={()=>setModal(null)}>取消</Button><Button className="primary" disabled={busy||!name.trim()} onClick={async()=>{const next=await act({type:'new',name:name.trim()});if(next?.project&&next.project.id!==p?.id)setModal('import')}}>创建项目</Button></>}><label className="form-label">项目名称<input aria-label="项目名称" value={name} maxLength={120} onChange={e=>setName(e.target.value)}/></label><div className="kv"><span>素材结构</span><b>A 参考视频 1 个 · B 素材集合 N 个</b></div><p className="subtle">导入 A 后，保存时选择项目文件的位置。</p></Modal>}
 {modal==='import'&&<Modal title="导入 A 与 B 素材集合" closeDisabled={busy} onClose={()=>setModal(null)} footer={<><span className="subtle">{state.busy??`${a?1:0} 个 A · ${sources.length} 个 B`}</span><Button className="primary" disabled={busy} onClick={()=>setModal(null)}>完成</Button></>}><div className="section-heading"><h3>A · 参考视频</h3><Button disabled={busy||!!a} icon="plus" onClick={()=>void act({type:'import',role:'A',expectedRevision:p!.revision})}>{a?'已导入 A':'选择 A 视频'}</Button></div>{assetRows(a?[a]:[],'A')}<div className="section-heading"><h3>B · 搜索素材集合</h3><Button disabled={busy||!a} icon="plus" onClick={()=>void act({type:'import',role:'B',expectedRevision:p!.revision})}>添加多个视频</Button></div>{assetRows(sources,'B')}{(error||state.notice)&&<p className={error?'error-text':'subtle'} role={error?'alert':undefined}>{error||state.notice}</p>}</Modal>}
 {modal==='settings'&&<SettingsDialog api={api} Modal={Modal} onClose={()=>setModal(null)}/>}
 {modal==='recover'&&<Modal title="项目恢复" closeDisabled={busy} onClose={()=>setModal(null)} footer={<Button disabled={busy} onClick={()=>setModal(null)}>关闭</Button>}>{state.recoveries.length?state.recoveries.map(record=><div className="recovery-row" key={record.id}><div><strong>{record.name}</strong><small>{new Date(record.updatedAt).toLocaleString('zh-CN')}</small><small>{record.savedPath??'尚未保存的草稿'}</small></div><Button className="primary" disabled={busy} onClick={async()=>{const next=await act({type:'recover',id:record.id});if(next?.project?.id===record.id)setModal(null)}}>恢复</Button><Button disabled={busy} onClick={()=>void act({type:'discardRecovery',id:record.id})}>删除副本</Button></div>):<p className="subtle">没有待恢复的项目。</p>}{error&&<p className="error-text">{error}</p>}</Modal>}
 </>}</DialogHost>
 {previewId&&p&&currentRun&&<CandidatePreview state={state} run={currentRun} initialId={previewId} act={act} commandError={error} onClose={()=>setPreviewId(null)}/>}
 </div>
}
createRoot(document.getElementById('root')!).render(<App/>);



