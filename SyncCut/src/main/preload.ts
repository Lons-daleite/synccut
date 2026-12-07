import {contextBridge,ipcRenderer} from 'electron';
import {mergeViewUpdate,type ViewUpdate} from '../shared/view-update';
import type {Command,ViewState} from '../shared/model';
import type {CacheProgress} from '../shared/settings';
contextBridge.exposeInMainWorld('SyncCut',Object.freeze({
 settings:(request:unknown)=>ipcRenderer.invoke('yh:settings',request),
 subscribeCacheProgress:(fn:(progress:CacheProgress)=>void)=>{
  const listener=(_event:unknown,progress:CacheProgress)=>fn(progress);
  ipcRenderer.on('yh:cacheProgress',listener);
  return ()=>ipcRenderer.removeListener('yh:cacheProgress',listener);
 },
 state:()=>ipcRenderer.invoke('yh:state'),
 readUpdate:()=>ipcRenderer.invoke('yh:update'),
 commandUpdate:(command:Command)=>ipcRenderer.invoke('yh:command',command,true),
 command:(command:Command)=>ipcRenderer.invoke('yh:command',command),
 pickMusic:()=>ipcRenderer.invoke('yh:pickMusic'),
 frames:(assetId:string)=>ipcRenderer.invoke('yh:frames',assetId),
 flushOnClose:(fn:()=>Promise<unknown>)=>{const listener=(_e:unknown,token:string)=>{void Promise.resolve(fn()).then(()=>ipcRenderer.send('yh:flushed',token))};ipcRenderer.on('yh:flush',listener);return()=>ipcRenderer.removeListener('yh:flush',listener)},
 subscribe:(fn:(state:ViewState)=>void)=>{
  let previous:ViewState|undefined,version=-1,sequence=0,active=true;
  const listener=async(_e:unknown,update:ViewUpdate)=>{
   let value=previous&&mergeViewUpdate(previous,version,update);
   let current=update;
   if(!value){const full=await ipcRenderer.invoke('yh:update');if(!full.ok)return;current=full.value;value={...current.state,project:current.project} as ViewState}
   if(!active||current.sequence<=sequence)return;
   sequence=current.sequence;version=current.reportVersion;previous=value;fn(value!);
  };
  ipcRenderer.on('yh:stateChanged',listener);
  return()=>{active=false;ipcRenderer.removeListener('yh:stateChanged',listener)};
 },
 subscribeUpdate:(fn:(state:ViewUpdate)=>void)=>{const listener=(_e:unknown,s:ViewUpdate)=>fn(s);ipcRenderer.on('yh:stateChanged',listener);return()=>ipcRenderer.removeListener('yh:stateChanged',listener)}
}));
