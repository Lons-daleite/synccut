import React,{useId,useRef} from 'react';
import type {Project} from '../shared/model';

export type Monitor={A:boolean;B:boolean;music:boolean};
export const allAudio:Monitor={A:true,B:true,music:true};
const sources=[['A','A 原音','A'],['B','B 音频','B'],['music','导入音频','导入音频']] as const;

type Props={value:Monitor;onChange:(value:Monitor)=>void;hasMusic:boolean;label?:string;disabled?:boolean};

export function AudioMonitor({value,onChange,hasMusic,label='试听音轨',disabled}:Props){
 const choices=sources.map(([id,name,short])=>({id,name,short,enabled:value[id],unavailable:id==='music'&&!hasMusic}));
 return <AudioChoices label={label} caption="试听" choices={choices} disabled={disabled} change={(ids,enabled)=>{
  const next={...value};for(const id of ids)next[id]=enabled;onChange(next);
 }}/>;
}

export function TrackAudioMenu({tracks,disabled,change}:{tracks:Project['tracks'];disabled:boolean;change:(ids:string[],enabled:boolean)=>void}){
 const choices=tracks.filter(track=>track.kind==='audio').map(track=>{
  const short=track.role==='music'?'导入音频':track.name??track.role;
  return {id:track.id,short,name:track.role==='music'?short:`${short} 原音`,enabled:!track.muted};
 });
 return <AudioChoices label="音轨" caption="音轨" choices={choices} disabled={disabled} change={change}/>;
}

type Choice<T extends string>={id:T;name:string;short:string;enabled:boolean;unavailable?:boolean};
function AudioChoices<T extends string>({label,caption,choices,disabled,change}:{label:string;caption:string;choices:Choice<T>[];disabled?:boolean;change:(ids:T[],enabled:boolean)=>void}){
 const id=useId();
 const panel=useRef<HTMLDivElement>(null);
 const available=choices.filter(choice=>!choice.unavailable),selected=available.filter(choice=>choice.enabled);
 const summary=!selected.length?'静音':selected.length===available.length?'全部':selected.length>3?`已开启 ${selected.length} 轨`:selected.map(choice=>choice.short).join(' + ');
 return <div className="monitor-control">
  <span aria-hidden="true">{caption}</span>
  <button type="button" aria-label={label} aria-describedby={id+'-selection'} aria-controls={id} popoverTarget={id} disabled={disabled||!available.length} onKeyDown={e=>{if(e.code==='Space'||e.key==='Escape'&&panel.current?.matches(':popover-open'))e.stopPropagation()}}>
   <span id={id+'-selection'}>{summary}</span><span className="project-chevron" aria-hidden="true"/>
  </button>
  <div id={id} ref={panel} className="monitor-popover" popover="auto" role="group" aria-label={label} onKeyDown={e=>{if(e.code==='Space'||e.key==='Escape')e.stopPropagation()}}>
   {choices.map(choice=><label key={choice.id}><input type="checkbox" disabled={disabled||choice.unavailable} checked={!choice.unavailable&&choice.enabled} onChange={e=>change([choice.id],e.target.checked)}/>{choice.name}</label>)}
   <div className="monitor-presets">
    <button type="button" disabled={disabled||selected.length===available.length} onClick={()=>change(available.filter(choice=>!choice.enabled).map(choice=>choice.id),true)}>全选</button>
    <button type="button" disabled={disabled||!selected.length} onClick={()=>change(selected.map(choice=>choice.id),false)}>全部静音</button>
   </div>
  </div>
 </div>;
}
