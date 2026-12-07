import React,{useState} from 'react';
import {formatTime,type Project} from '../shared/model';
import {musicInsertion} from '../shared/composition';
import {Modal} from './dialog';
import {TimecodeField,validTimeFields} from './time-input';

type Props={
 current:number;duration:number;clips:Project['clips'];busy:boolean;error:string;
 pick:()=>Promise<{path:string;durationUs:number}|null>;insert:(path:string,startUs:number)=>Promise<boolean>;cancel:()=>void;
};

export function MusicImport({current,duration,clips,busy,error,pick,insert,cancel}:Props){
 const [file,setFile]=useState<{path:string;durationUs:number}|null>(null),[mode,setMode]=useState('head'),[time,setTime]=useState(Math.min(current,Math.max(0,duration-1000)));
 const [picking,setPicking]=useState(false),[pickError,setPickError]=useState('');
 const start=mode==='head'?current:time;
 const placement=file&&musicInsertion(clips,start,file.durationUs,duration);
 const conflicts=placement?.conflicts.map(clip=>({id:clip.id,start:Math.max(start,clip.timelineStartUs),end:Math.min(start+placement.durationUs,clip.timelineStartUs+clip.durationUs)})).sort((a,b)=>a.start-b.start)??[];
 const conflict=conflicts[0];
 const blocked=start>=duration||!!conflict;
 const warning=error||pickError||(start>=duration?'播放头已到项目末尾，请指定更早的时间。':conflict?`与已有音乐重叠 · ${conflicts.map(({start,end})=>`${formatTime(start)}–${formatTime(end)}`).join('、')}。请换一个插入位置。`:'');
 async function choose(){
  setPicking(true);setPickError('');
  try{const music=await pick();if(music)setFile(music)}catch(e){setPickError(String(e))}finally{setPicking(false)}
 }
 return <Modal title="导入 MP3 音乐" onClose={cancel} closeDisabled={busy||picking}>
  <form className="music-import" onSubmit={async e=>{e.preventDefault();if(file&&!blocked&&validTimeFields(e.currentTarget)&&await insert(file.path,start))cancel()}}>
   <div className="music-import-heading"><h3>音乐文件</h3><button type="button" disabled={picking||busy} onClick={()=>void choose()}>选择 MP3</button></div>
   <div className="music-file"><span aria-hidden="true">♪</span><div className="import-name"><strong title={file?.path}>{file?.path.split(/[\\/]/).at(-1)??'尚未选择 MP3 文件'}</strong>{file&&<time>{formatTime(file.durationUs)}</time>}</div></div>
   <div className="music-import-fields"><label>插入位置<select value={mode} onChange={e=>setMode(e.target.value)} disabled={busy}><option value="head">当前播放头</option><option value="time">指定时间</option></select></label>
   <label>时间点{mode==='head'?<output>{formatTime(current)}</output>:<TimecodeField label="项目插入位置" value={time} duration={duration-1} onChange={setTime} disabled={busy}/>}</label></div>
   <p className="subtle">目标轨道　音乐</p>
   {file&&placement&&placement.durationUs>0&&<div className="music-placement" aria-hidden="true">
    <div><time>{formatTime(start)}</time><time>{placement.trimmedUs>0?'A 结尾 '+formatTime(duration):formatTime(start+placement.durationUs)}</time></div>
    <div className="music-placement-bar"><span className="music-placement-fit" style={{width:`${100*placement.durationUs/file.durationUs}%`}}/>{conflicts.map(({id,start:from,end})=><span key={id} className="music-placement-conflict" style={{left:`${100*(from-start)/file.durationUs}%`,width:`${100*(end-from)/file.durationUs}%`}}/>)}</div>
   </div>}
   {warning&&<p className="export-inline-notice warning" role="alert">{warning}</p>}
   {placement&&!blocked&&<div className="export-inline-notice"><strong>本次放入 {formatTime(placement.durationUs)}</strong><p>{formatTime(start)}–{formatTime(start+placement.durationUs)}{placement.trimmedUs>0?` · 超过 A 结尾的 ${formatTime(placement.trimmedUs)} 会被截去。`:''}</p></div>}
   <footer><button type="button" onClick={cancel} disabled={busy||picking}>取消</button><button className="primary" disabled={!file||busy||picking||blocked}>插入音乐</button></footer>
  </form>
 </Modal>;
}
