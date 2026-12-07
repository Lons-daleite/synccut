import React,{useEffect,useMemo,useRef,useState} from 'react';
import {CompositionPreview} from './composition-preview';
import type {ModalProps} from './dialog';
import type {Command,ViewState} from '../shared/model';
import {exportAudioTracks,exportBlockReason,exportInputs,exporting,type ExportAudioTrack,type ExportSettings} from '../shared/export';

const defaults:ExportSettings={container:'mp4',codec:'h264',quality:'standard',videoMode:'auto'};
const pictureModes={auto:'自动：兼容时保留原视频流，否则优先 NVIDIA',nvenc:'NVIDIA NVENC 重新编码',cpu:'CPU 重新编码',copy:'保留原视频流'};

function audioLevel({minGain,maxGain}:ExportAudioTrack){
 function percent(gain:number){const rounded=Math.round(gain*100);return gain>0&&!rounded?'<1%':`${rounded}%`}
 return minGain===maxGain?percent(maxGain):`${percent(minGain)}–${percent(maxGain)}（按片段）`;
}

function AudioLevels({tracks}:{tracks:ExportAudioTrack[]}){
 return <section className="export-audio-levels" aria-label="导出音量"><h3>导出音量</h3>{tracks.length?
  <dl>{tracks.map(track=><div key={track.id}><dt>{track.name}</dt><dd className={track.muted?'muted':''}>{audioLevel(track)}{track.muted?' · 已静音':''}</dd></div>)}</dl>:
  <p>无音频片段，成片静音。</p>}
 </section>;
}

export function ExportDialog({state,act,error,onClose,Modal}:{state:ViewState;act:(c:Command)=>Promise<unknown>;error:string;onClose:()=>void;Modal:React.ComponentType<ModalProps>}){
 const [settings,setSettings]=useState<ExportSettings>(state.exportTask?.settings??defaults);
 const [clearProjectCache,setClearProjectCache]=useState(false),[dismissed,setDismissed]=useState<string>(),[starting,setStarting]=useState(false);
 const taskResults=useRef<HTMLDivElement>(null);
 const project=state.project;
 const assetVersions=JSON.stringify(project?.assets.map(asset=>[asset.id,asset.path,asset.status]));
 // Progress updates re-send the project payload without changing the media graph.
 const previewProject=useMemo(()=>project,[project?.id,project?.revision,assetVersions]);
 const inputs=useMemo(()=>previewProject?exportInputs(previewProject):null,[previewProject]);
 const previewAudio=useMemo(()=>previewProject?exportAudioTracks(previewProject):[],[previewProject]);
 const currentTask=state.exportTask?.projectId===project?.id?state.exportTask:null;
 const task=currentTask&&currentTask.id!==dismissed?currentTask:null;
 const active=exporting(task),blocked=inputs?exportBlockReason(inputs):'请先导入 A 参考视频。';
 const background=state.backgroundExportTask;
 const shown=task?.settings??settings,locked=!!task||starting;
 const mode=task?.videoMode??shown.videoMode??'auto';
 const percentage=Math.floor((task?.progress??0)*100);
 const terminal=task?.status==='failed'||task?.status==='cancelled';
 const taskId=task?.id,finished=task?.status==='completed';
 useEffect(()=>{if(taskId)taskResults.current?.scrollIntoView({block:'nearest'})},[taskId,finished]);
 async function start(){
  if(blocked||background||state.busy||starting)return;
  setStarting(true);
  try{await act({type:'exportStart',settings,clearProjectCache})}finally{setStarting(false)}
 }
 function again(){if(task){setSettings(task.settings);setDismissed(task.id)}}

 return <Modal title="导出成片" onClose={onClose} closeDisabled={starting} footer={<>
  <button onClick={onClose} disabled={starting}>返回工作台</button>
  {active?<button disabled={task?.status==='cancelling'||task?.cacheCleaning} onClick={()=>void act({type:'exportCancel'})}>取消导出</button>:task?<>
   {task.status==='completed'&&<button onClick={()=>void act({type:'exportReveal'})}>打开输出目录</button>}
   <button className="primary" onClick={again}>再次导出</button>
  </>:<button className="primary" disabled={!!blocked||!!background||!!state.busy||starting} onClick={()=>void start()}>选择位置并导出</button>}
 </>}>
  <div className="export-dialog-content">
   {previewProject&&!blocked&&<div className="export-preview-area">
    {task&&previewProject.revision!==task.revision&&<p className="export-snapshot-note">当前预览使用工作台的画面。本次任务使用开始导出时的工程内容和音量。</p>}
    <CompositionPreview project={previewProject}/>
   </div>}
   <div className="export-settings">
    <label>格式<select aria-label="导出格式" value={shown.container} disabled={locked} onChange={e=>setSettings(s=>({...s,container:e.target.value as ExportSettings['container']}))}><option value="mp4">MP4</option><option value="mkv">MKV</option></select></label>
    <label>视频编码<select aria-label="视频编码" value={shown.codec} disabled={locked} onChange={e=>setSettings(s=>({...s,codec:e.target.value as ExportSettings['codec']}))}><option value="h264">H.264</option><option value="h265">H.265</option></select></label>
    <label>画质<select aria-label="导出画质" value={shown.quality} disabled={locked} onChange={e=>setSettings(s=>({...s,quality:e.target.value as ExportSettings['quality']}))}><option value="standard">标准</option><option value="high">高画质</option></select></label>
   </div>
   <label className="export-video-mode">画面处理<select aria-label="画面处理" disabled={locked} value={mode} onChange={e=>setSettings(s=>({...s,videoMode:e.target.value as ExportSettings['videoMode']}))}>
    {Object.entries(pictureModes).filter(([value])=>value!=='copy'||mode==='copy').map(([value,label])=><option value={value} key={value}>{label}</option>)}
   </select></label>
   {!task&&mode==='auto'&&<p className="subtle">保留原视频流时画质不变。需要转换编码时采用所选画质。</p>}
   {inputs?.reference&&<p className="export-picture-summary">画面 · 时间轴内容 · A 覆盖 B · {inputs.reference.width} × {inputs.reference.height}</p>}
   {(task||!!inputs?.durationUs)&&<AudioLevels tracks={task?.audioTracks??previewAudio}/>}
   {background&&<p className="export-inline-notice" role="status">「{background.projectName}」正在后台导出。</p>}
   {blocked&&<p className="export-inline-notice warning" role="alert">{task?'当前工程无法预览。':''}{blocked}</p>}
   {!task&&<label className="export-cache-option"><input type="checkbox" checked={clearProjectCache} disabled={starting} onChange={e=>setClearProjectCache(e.target.checked)}/>成片通过验证后，清理可删除的工程缓存 <small>保留其他工程仍在使用的缓存。导出后会显示整理结果。</small></label>}
   {task&&<div ref={taskResults} className="export-task-results"><section className={`export-progress ${task.status}`} aria-label="导出进度">
    <div className="export-progress-head" role="status"><strong>{task.message}</strong>{!terminal&&<span>{percentage}%</span>}</div>
    {!terminal&&<progress aria-label="导出进度百分比" value={task.progress} max={1}/>}
    {!terminal&&<p className="export-output-path" title={task.outputPath}>{task.outputPath}</p>}
    {task.status==='completed'&&<p>成片已通过验证。</p>}
    {task.status==='failed'&&<button onClick={()=>void act({type:'exportLog'})}>查看失败日志</button>}
   </section>
   {finished&&<section className="export-inline-notice" aria-label="缓存整理结果"><strong>缓存整理结果</strong><p>{task.cacheResult??'本次保留全部工程缓存。'}</p></section>}</div>}
   {error&&error!==blocked&&<p role="alert" className="error-text">{error}</p>}
  </div>
 </Modal>;
}
