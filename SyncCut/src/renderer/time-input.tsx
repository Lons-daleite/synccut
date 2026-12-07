import React,{useEffect,useRef,useState} from 'react';
import {formatTime} from '../shared/model';
import {formatTimeInput,parseTimeInput} from '../shared/time-input';

export function validTimeFields(container:HTMLElement|null){const invalid=container?.querySelector<HTMLInputElement>('input:invalid');if(!invalid)return true;invalid.focus();invalid.reportValidity();return false}

export function TimecodeField({value,duration,onChange,label,disabled=false}:{value:number;duration:number;onChange:(us:number)=>void;label:string;disabled?:boolean}){
 const [text,setText]=useState(()=>formatTimeInput(value)),[error,setError]=useState(false),editing=useRef(false),input=useRef<HTMLInputElement>(null);
 useEffect(()=>{if(!editing.current){setText(formatTimeInput(value));setError(false);input.current?.setCustomValidity('')}},[value]);
 return <input ref={input} className="timecode-field" aria-label={label} aria-invalid={error} value={text} disabled={disabled} spellCheck={false} title={'时:分:秒.毫秒，最大 '+formatTimeInput(duration)+'；支持中文冒号'} onFocus={e=>{editing.current=true;e.currentTarget.select()}} onChange={e=>{setText(e.target.value);const us=parseTimeInput(e.target.value,duration);setError(us===null);e.currentTarget.setCustomValidity(us===null?'请输入范围内的时:分:秒.毫秒':'');if(us!==null)onChange(us)}} onBlur={()=>{editing.current=false;const us=parseTimeInput(text,duration);if(us!==null)setText(formatTimeInput(value))}} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();e.currentTarget.blur()}else if(e.key==='Escape'){e.stopPropagation();setText(formatTimeInput(value));setError(false);e.currentTarget.setCustomValidity('');e.currentTarget.blur()}}}/>;
}
export function TimeInput({time,duration,disabled,seek,label="当前时间"}:{time:number;duration:number;disabled:boolean;seek:(us:number)=>void;label?:string}){
 const [text,setText]=useState(formatTimeInput(time)),[error,setError]=useState(false),editing=useRef(false),cancelled=useRef(false),changed=useRef(false);
 useEffect(()=>{if(!editing.current)setText(formatTimeInput(time))},[time]);
 function commit(){
  if(cancelled.current){cancelled.current=false;changed.current=false;return}
  if(!changed.current){setText(formatTimeInput(time));return}
  const us=parseTimeInput(text,duration);if(us===null){setError(true);return}
  changed.current=false;setError(false);setText(formatTimeInput(us));seek(us);
 }
 return <label className="time-entry"><input aria-label={label} aria-invalid={error} title={error?'请输入有效时间，范围为 00:00:00.000 至 '+formatTime(duration):'时:分:秒.毫秒；支持中文冒号；回车定位，Esc 取消'} value={text} disabled={disabled} spellCheck={false} onFocus={e=>{editing.current=true;changed.current=false;e.currentTarget.select()}} onChange={e=>{changed.current=true;setText(e.target.value);setError(false)}} onBlur={()=>{editing.current=false;commit()}} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();e.currentTarget.blur()}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();cancelled.current=true;setError(false);setText(formatTimeInput(time));e.currentTarget.blur()}}}/><span>/ {formatTime(duration)}</span></label>
}
