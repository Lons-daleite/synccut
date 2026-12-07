import React,{useEffect,useRef,useState} from 'react';

export function VolumeSlider({role,gain,disabled,preview,commit}:{role:'A'|'B';gain:number;disabled:boolean;preview:(gain:number|null)=>void;commit:(gain:number)=>Promise<boolean>}){
 const [value,setValue]=useState(gain),[text,setText]=useState(String(Math.round(gain*100))),drag=useRef(false),typing=useRef(false),latest=useRef(gain),saved=useRef(gain);
 saved.current=gain;
 useEffect(()=>()=>preview(null),[]);
 useEffect(()=>{if(!drag.current&&!typing.current){latest.current=gain;setValue(gain);setText(String(Math.round(gain*100)))}},[gain]);
 async function apply(){const next=latest.current;if(next!==saved.current&&!await commit(next)){latest.current=saved.current;setValue(saved.current);setText(String(Math.round(saved.current*100)))}preview(null)}
 function finish(cancel=false){if(!drag.current)return;drag.current=false;if(cancel){latest.current=saved.current;setValue(saved.current);preview(null)}else void apply()}
 function finishNumber(input:HTMLInputElement){if(!typing.current)return;typing.current=false;if(text.trim()&&input.validity.valid){latest.current=Number(text)/100;setValue(latest.current);setText(String(Math.round(latest.current*100)));void apply()}else{latest.current=saved.current;setValue(saved.current);setText(String(Math.round(saved.current*100)));preview(null)}}
 return <><input type="range" aria-label={`${role} 音量`} aria-valuetext={`${Math.round(value*100)}%`} title={`${role} 音量 ${Math.round(value*100)}%`} min="0" max="2" step="0.01" value={value} disabled={disabled}
  onPointerDown={e=>{if(e.button!==0)return;drag.current=true;e.currentTarget.setPointerCapture(e.pointerId)}}
  onChange={e=>{const next=Number(e.target.value);latest.current=next;setValue(next);setText(String(Math.round(next*100)));preview(next);if(!drag.current)void apply()}}
  onPointerUp={()=>finish()} onPointerCancel={()=>finish(true)} onLostPointerCapture={()=>finish()} onBlur={()=>finish()}/><label className="volume-number"><input type="number" aria-label={`${role} 音量百分比`} min="0" max="200" step="1" required value={text} disabled={disabled} onFocus={()=>{typing.current=true}} onChange={e=>{setText(e.target.value);if(e.target.value.trim()&&e.target.validity.valid){latest.current=Number(e.target.value)/100;setValue(latest.current);preview(latest.current)}}} onBlur={e=>finishNumber(e.currentTarget)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();finishNumber(e.currentTarget);e.currentTarget.blur()}else if(e.key==='Escape'){e.stopPropagation();typing.current=false;latest.current=saved.current;setValue(saved.current);setText(String(Math.round(saved.current*100)));preview(null);e.currentTarget.blur()}}}/><span>%</span></label></>;
}
