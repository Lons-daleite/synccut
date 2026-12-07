import React,{useEffect,useState} from 'react';
import type {DesktopApi} from '../shared/model';
import type {SettingsState,RuntimePaths,RuntimeKey,EnvironmentCheck,SettingsRequest} from '../shared/settings';
import {CacheSettings} from './cache-settings';

const labels:Record<RuntimeKey,string>={ffmpeg:'FFmpeg',ffprobe:'FFprobe',python:'Python'};
export function SettingsDialog({api,onClose,Modal}:{api:DesktopApi;onClose:()=>void;Modal:React.ComponentType<any>}){
 const [state,setState]=useState<SettingsState>(),[paths,setPaths]=useState<RuntimePaths>(),[checks,setChecks]=useState<EnvironmentCheck[]>([]),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
 const [volumes,setVolumes]=useState({a:'100',b:'100'});
 const [tab,setTab]=useState<'runtime'|'cache'>('runtime');
 async function request(value:SettingsRequest){setBusy(true);setError('');setMessage('');try{
  const reply=await api.settings(value);if(!reply.ok)throw Error(reply.message);
  if(reply.value.state){setState(reply.value.state);if(value.type==='read')setPaths(reply.value.state.saved)}
  if(value.type==='read'&&reply.value.state)setVolumes({a:String(Math.round(reply.value.state.volumeDefaults.a*100)),b:String(Math.round(reply.value.state.volumeDefaults.b*100))});
  if(reply.value.checks)setChecks(reply.value.checks);
  if(value.type==='pick'&&reply.value.picked){setPaths(p=>({...p!,[value.key]:reply.value.picked!}));setChecks([])}
  if(value.type==='save')setMessage(reply.value.state?.restartRequired?'已保存，下次启动时使用新环境。':'已保存，当前环境无需重启。');
  if(value.type==='saveVolumeDefaults')setMessage('默认音量已保存，新建项目时生效。');
 }catch(e:any){setError(e.message)}finally{setBusy(false)}}
 useEffect(()=>{void request({type:'read'})},[]);
 return <Modal title="设置" closeDisabled={busy} onClose={onClose} footer={tab==='runtime'?<><span className="subtle">{busy?'处理中…':message}</span><button disabled={busy} onClick={onClose}>关闭</button></>:undefined}>
  <div className="settings-tabs" aria-label="设置"><button aria-pressed={tab==='runtime'} disabled={busy} onClick={()=>setTab('runtime')}>运行环境</button><button aria-pressed={tab==='cache'} disabled={busy} onClick={()=>setTab('cache')}>缓存管理</button></div>
  {tab==='cache'?<CacheSettings api={api} busy={busy} setBusy={setBusy} onClose={onClose}/>:<>
  <h3>默认音量</h3><form className="default-volumes" onSubmit={e=>{e.preventDefault();void request({type:'saveVolumeDefaults',volumes:{a:Number(volumes.a)/100,b:Number(volumes.b)/100}})}}>{(['a','b'] as const).map(role=><label key={role}>{role.toUpperCase()} <input aria-label={`${role.toUpperCase()} 默认音量百分比`} type="number" required min="0" max="200" step="1" disabled={busy} value={volumes[role]} onChange={e=>setVolumes({...volumes,[role]:e.target.value})}/><span>%</span></label>)}<button className="primary" disabled={busy||!state}>保存默认音量</button></form><p className="subtle">用于新建项目，已有项目保持原来的音量。</p>
  <h3>运行环境</h3>{state?.warning&&<p className="error-text">{state.warning}</p>}
  {paths&&Object.entries(labels).map(([key,label])=><label className="runtime-row" key={key}><span>{label}</span><input aria-label={label+' 路径'} disabled={busy} value={paths[key as RuntimeKey]} onChange={e=>{setPaths({...paths,[key]:e.target.value});setChecks([])}}/><button disabled={busy} onClick={()=>void request({type:'pick',key:key as RuntimeKey})}>选择</button></label>)}
  <div className="settings-actions"><button disabled={busy||!paths} onClick={()=>void request({type:'check',paths:paths!})}>检测环境</button><button className="primary" disabled={busy||!paths} onClick={()=>void request({type:'save',paths:paths!})}>保存环境</button></div>
  {state?.restartRequired&&<p className="subtle">保存的路径与当前环境不同，重启后生效。</p>}
  <div className="runtime-results">{checks.map(c=><div key={c.name} className={c.ok?'':'error-text'}><strong>{c.ok?'✓':'×'} {c.name}</strong><small>{c.detail}</small></div>)}</div>
  </>}
  {error&&<p className="error-text" role="alert">{error}</p>}
 </Modal>;
}
