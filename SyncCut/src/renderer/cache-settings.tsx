import React,{useEffect,useRef,useState} from 'react';
import type {DesktopApi} from '../shared/model';
import {cacheKinds,type CacheKind,type CacheOverview,type CachePreview,type CacheProgress,type CacheResult,type CacheSelection,type SettingsRequest} from '../shared/settings';

const labels:Record<CacheKind,string>={thumbnails:'时间线缩略图',media:'媒体索引和封面',matching:'共享匹配中间缓存',artifacts:'已完成匹配任务的中间产物',shared:'共用缓存',inputs:'匹配暂存视频',temp:'临时文件'};
const descriptions:Record<CacheKind,string>={thumbnails:'时间线抽样帧',media:'逐帧时间戳、媒体信息、封面图',matching:'抽帧、特征、区域匹配和搜索结果',artifacts:'任务内的抽帧、候选中间文件和阶段产物',shared:'多个工程共同引用的可重建缓存',inputs:'已核对原素材的暂存副本',temp:'已完成任务的可重建临时文件'};
const mainKinds=cacheKinds.filter(kind=>kind!=='inputs'&&kind!=='temp');
const extraKinds=cacheKinds.filter(kind=>kind==='inputs'||kind==='temp');
const formatCount=(count:number)=>count.toLocaleString('zh-CN');
function shortPath(path?:string){
 if(!path||path.length<46)return path??'—';
 const parts=path.split(/[\\/]/);
 return parts.length>3?[parts[0],'…',...parts.slice(-2)].join('\\'):path;
}
function bytes(value:number){
 if(value>=1073741824)return (value/1073741824).toFixed(2)+' GiB';
 if(value>=1048576)return (value/1048576).toFixed(1)+' MiB';
 if(value>=1024)return (value/1024).toFixed(1)+' KiB';
 return value+' B';
}
function toggle<T>(list:T[],value:T){return list.includes(value)?list.filter(item=>item!==value):[...list,value]}
function SelectAll({label,available,selected,onChange}:{label:string;available:number;selected:number;onChange:(checked:boolean)=>void}){
 return <input type="checkbox" aria-label={label} ref={node=>{if(node)node.indeterminate=selected>0&&selected<available}}
  checked={available>0&&selected===available} disabled={!available} onChange={event=>onChange(event.target.checked)}/>;
}

type Stage='review'|'confirm'|'running'|'done'|'notice';
export function CacheSettings({api,busy,setBusy,onClose}:{api:DesktopApi;busy:boolean;setBusy:(value:boolean)=>void;onClose:()=>void}){
 const [overview,setOverview]=useState<CacheOverview>();
 const [estimate,setEstimate]=useState<{key:string;preview?:CachePreview}>();
 const [review,setReview]=useState<CachePreview>();
 const [progress,setProgress]=useState<CacheProgress>();
 const [result,setResult]=useState<CacheResult>();
 const [stage,setStage]=useState<Stage>();
 const [status,setStatus]=useState(''),[error,setError]=useState('');
 const [mode,setMode]=useState<'project'|'type'>('project');
 const [projects,setProjects]=useState<string[]>([]),[kinds,setKinds]=useState<CacheKind[]>([]);
 const dialog=useRef<HTMLDialogElement>(null),working=useRef(false);
 const projectRows=overview?.projects??[];
 const selectedProjects=projects.filter(id=>projectRows.some(project=>project.id===id));
 const exportedProjects=projectRows.filter(project=>project.status==='已导出');
 const selected=mode==='project'?selectedProjects:kinds;
 const selection:CacheSelection=mode==='project'?{projects:selectedProjects,kinds:[...cacheKinds]}:{kinds};
 const key=JSON.stringify(selection);
 const currentEstimate=estimate?.key===key?estimate?.preview:undefined;
 const loading=!overview?.updatedAt;
 const count=selected.length;
 const unit=mode==='project'?'个工程':'类缓存';
 const names=new Map(overview?.projects.map(project=>[project.id,project.name]));
 const scope=count+' '+unit+' · '+(mode==='project'?selectedProjects.map(id=>names.get(id)):kinds.map(kind=>labels[kind])).join('、');
 const [workingScope,setWorkingScope]=useState('');
 const title=stage==='review'?'清理明细':stage==='confirm'?'确认清理缓存':stage==='done'?'清理完成':stage==='notice'?'清理结果':'正在清理缓存';

 async function request(value:SettingsRequest){
  const response=await api.settings(value);
  if(!response.ok)throw Error(response.message);
  return response.value;
 }
 useEffect(()=>{
  let active=true;
  const apply=(data:CacheOverview|undefined)=>{if(active&&data)setOverview(prev=>prev?.updatedAt&&prev.updatedAt===data.updatedAt?prev:data)};
  let timer:ReturnType<typeof setTimeout>;
  async function refresh(){
   try{apply((await request({type:'cacheRefresh'})).cache)}
   catch(cause){if(active)setError(String(cause instanceof Error?cause.message:cause))}
   finally{if(active)timer=setTimeout(refresh,1200)}
  }
  void request({type:'cacheRead'}).then(data=>apply(data.cache)).catch(()=>{}).finally(()=>{if(active)void refresh()});
  const unsubscribe=api.subscribeCacheProgress(setProgress);
  return()=>{active=false;clearTimeout(timer);unsubscribe()};
 },[api]);
 useEffect(()=>{
  let active=true;
  if(count&&overview?.updatedAt){
   const requested=JSON.parse(key) as CacheSelection;
   void request({type:'cacheEstimate',selection:requested}).then(value=>{
    if(active)setEstimate({key,preview:value.preview});
   }).catch(()=>{if(active)setEstimate(undefined)});
  }
  return()=>{active=false};
 },[key,count,overview?.updatedAt]);
 useEffect(()=>{
  if(stage&&!dialog.current?.open)dialog.current?.showModal();
  if(!stage&&dialog.current?.open)dialog.current.close();
 },[stage]);

 function closeStage(){
  if(working.current)return;
  setStage(undefined);
 }
 async function preview(){
  if(working.current||!count)return;
  working.current=true;setBusy(true);setError('');setStatus('');
  try{
   const value=await request({type:'cachePreview',selection});
   setReview(value.preview);setStage('review');
  }catch(cause){setError(cause instanceof Error?cause.message:String(cause))}
  finally{working.current=false;setBusy(false)}
 }
 async function clear(){
  if(working.current||!count)return;
  working.current=true;setBusy(true);setError('');setStatus('');setProgress(undefined);setResult(undefined);
  setWorkingScope(scope);setStage('running');
  try{
   const value=await request({type:'cacheClear',selection});
   if(value.cleaned){
    setResult(value.cleaned);setProjects([]);setKinds([]);setStage('done');
   }else{
    setStatus(value.message??'没有符合条件的缓存。');setStage('notice');
   }
   const refreshed=await request({type:'cacheRefresh',force:true});
   if(refreshed.cache)setOverview(refreshed.cache);
  }catch(cause){
   const message=cause instanceof Error?cause.message:String(cause);
   setStatus(message);
   setStage(previous=>previous==='done'?'done':'notice');
  }finally{working.current=false;setBusy(false)}
 }
 async function location(type:'cacheMove'|'cacheReveal'){
  if(working.current)return;
  working.current=true;setBusy(true);setError('');setStatus('');
  try{
   const value=await request({type});
   if(value.cache){setOverview(value.cache);setProjects([]);setKinds([]);setEstimate(undefined)}
   if(value.message)setStatus(value.message);
  }catch(cause){setError(cause instanceof Error?cause.message:String(cause))}
  finally{working.current=false;setBusy(false)}
 }
 const selectedFiles=currentEstimate?.files??0;
 const disabled=busy||loading||!selectedFiles;
 const processed=progress?.processed??0,total=progress?.total??0;
 const percent=stage==='done'?100:total?Math.floor(processed*100/total):undefined;
 const rows=(list:readonly CacheKind[])=>list.map(kind=><tr key={kind}>
  <td><input type="checkbox" aria-label={'选择'+labels[kind]} checked={kinds.includes(kind)}
   onChange={()=>setKinds(toggle(kinds,kind))}/></td>
  <td><strong>{labels[kind]}</strong><small>{descriptions[kind]}</small></td>
  <td>{loading?'统计中':bytes(overview.types?.find(row=>row.kind===kind)?.bytes??0)}</td>
 </tr>);
 const reviewSum=mode==='project'
  ?(overview?.projects.filter(project=>selectedProjects.includes(project.id)).reduce((sum,project)=>sum+(project.estimate?.bytes??0),0)??0)
  :(review?.rows.reduce((sum,row)=>sum+row.bytes,0)??0);
 const difference=reviewSum-(review?.bytes??0);
 return <section className="cache-management" aria-label="缓存管理">
  <div className="cache-band">
   <div className="cache-usage"><small>缓存占用</small><strong>{loading?'统计中':bytes(overview.bytes)}</strong>
    <small>{loading?'正在后台统计':'最近统计 '+new Date(overview.updatedAt!).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}</small></div>
   <div className="cache-path"><small>缓存位置</small><strong className="cache-location" title={overview?.path}>{shortPath(overview?.path)}</strong></div>
   <button disabled={busy||!overview} onClick={()=>void location('cacheMove')}>修改缓存位置</button>
   <button disabled={busy||!overview} onClick={()=>void location('cacheReveal')}>打开目录</button>
  </div>
  <div className="cache-modes" aria-label="清理方式">
   <button aria-pressed={mode==='project'} onClick={()=>setMode('project')}>按工程清理</button>
   <button aria-pressed={mode==='type'} onClick={()=>setMode('type')}>按类型清理</button>
  </div>
  {mode==='project'?<>
   <button className="cache-exported" disabled={!exportedProjects.length}
    onClick={()=>setProjects(exportedProjects.map(project=>project.id))}>只选已导出工程</button>
   <div className="cache-table"><table aria-label="按工程清理"><thead><tr>
    <th><SelectAll label="选择全部工程" available={projectRows.length} selected={selectedProjects.length}
     onChange={checked=>setProjects(checked?projectRows.map(p=>p.id):[])}/></th><th>工程</th><th>导出状态</th><th>单独清理预计释放</th>
   </tr></thead><tbody>{projectRows.map(p=><tr key={p.id}>
    <td><input type="checkbox" aria-label={'选择 '+p.name} checked={selectedProjects.includes(p.id)}
     onChange={()=>setProjects(toggle(projects,p.id))}/></td><td>{p.name}</td><td>{p.status}</td>
    <td>{loading?'统计中':bytes(p.estimate?.bytes??0)}</td>
   </tr>)}</tbody></table>
   {!projectRows.length&&<p className="subtle cache-empty">{loading?'正在读取工程':'暂无工程缓存。'}</p>}</div>
   <p className="cache-hint">未导出的工程也可勾选。共用缓存按所选工程合并计算。</p>
  </>:<>
   <div className="cache-table"><table aria-label="按类型清理"><thead><tr>
    <th><SelectAll label="选择全部主要缓存类型" available={mainKinds.length} selected={mainKinds.filter(kind=>kinds.includes(kind)).length}
     onChange={checked=>setKinds([...kinds.filter(kind=>extraKinds.some(extra=>extra===kind)),...(checked?mainKinds:[])])}/></th>
    <th>缓存类型</th><th>预计可释放</th>
   </tr></thead><tbody>{rows(mainKinds)}</tbody></table></div>
   <details className="cache-extras"><summary>其他可清理项</summary><div className="cache-table"><table aria-label="其他可清理项"><tbody>{rows(extraKinds)}</tbody></table></div></details>
   <p className="cache-hint">同一文件命中多个选项时，合计只计一次。</p>
  </>}
  {status&&!stage&&<p className="cache-hint" role="status">{status}</p>}
  {error&&<p className="error-text" role="alert">{error}</p>}
  <div className="cache-footer">
   <span aria-live="polite">已选 {count} {unit} <strong>预计释放 {loading||count>0&&!currentEstimate?'· 统计中':bytes(currentEstimate?.bytes??0)}</strong></span>
   <button disabled={busy} onClick={onClose}>关闭</button>
   <button disabled={disabled} onClick={()=>void preview()}>查看清理明细</button>
   <button className="primary" disabled={disabled} onClick={()=>void clear()}>直接清理</button>
  </div>
  <dialog ref={dialog} className={'cache-dialog '+(stage==='running'||stage==='done'?'cache-dialog-progress':'')}
   aria-labelledby="cache-dialog-title" onKeyDown={event=>event.stopPropagation()}
   onCancel={event=>{event.preventDefault();closeStage()}}>
   {stage&&<>
    <header><h2 id="cache-dialog-title">{title}</h2>
     {(stage==='review'||stage==='confirm')&&<button aria-label="关闭清理明细" onClick={closeStage}>×</button>}</header>
    {(stage==='review'||stage==='confirm')&&review&&<>
     <div className="cache-dialog-body">
      <div className="cache-summary"><span>已选 {count} {unit}</span><span>预计释放 <strong>{bytes(review.bytes)}</strong></span></div>
      <div className="cache-detail-table"><table><thead><tr><th>{mode==='type'?'缓存类型':'工程'}</th><th>预计可释放</th></tr></thead>
       <tbody>{mode==='type'?review.rows.map(row=><tr key={row.kind}><td>{labels[row.kind]}</td><td>{bytes(row.bytes)}</td></tr>):
        overview?.projects.filter(p=>selectedProjects.includes(p.id)).map(p=><tr key={p.id}><td>{p.name}</td><td>{bytes(p.estimate?.bytes??0)}</td></tr>)}</tbody></table></div>
      {difference!==0&&<p className="cache-hint">{difference>0?'重叠 '+bytes(difference)+'，释放量合计已去重。':'合计包含符合清理条件的共用缓存 '+bytes(-difference)+'。'}</p>}
      {!!review.references?.length&&<details className="cache-extras" open><summary>共用缓存的工程引用</summary>
       <div className="cache-detail-table cache-references"><table><thead><tr><th>共用缓存</th><th>引用工程</th><th>本次处理</th></tr></thead>
        <tbody>{review.references.map((item,index)=><tr key={index}><td title={item.name}>{item.name}</td>
         <td>{item.projects.map(id=>names.get(id)??id).join('、')}</td><td title={item.reason}>{item.reason?'保留 · '+item.reason:'清理 '+bytes(item.bytes??0)}</td></tr>)}</tbody></table></div></details>}
      {review.retained>0&&<p className="cache-hint">{review.retained} 项有引用、归属待核实或需要保留。</p>}
      <p className="cache-safety">工程文件、源素材、成片和匹配报告均保留。</p>
     </div>
     <footer><button onClick={closeStage}>{stage==='review'?'返回':'取消'}</button>
      <button className="primary" disabled={!review.files} onClick={()=>stage==='review'?setStage('confirm'):void clear()}>{stage==='review'?'前往清理':'确认清理'}</button></footer>
    </>}
    {(stage==='running'||stage==='done')&&<>
     <div className="cache-dialog-body cache-progress-body">
      <div><small>清理范围</small><strong className="cache-scope">{workingScope}</strong></div>
      <div className="cache-meter">
       <div><b>清理进度</b><strong>{percent===undefined?'正在核对':percent+'%'}</strong></div>
       <progress aria-label="清理进度" max={100} value={percent}/>
       <small>{total?'已处理 '+formatCount(processed)+' / '+formatCount(total)+' 个文件':'正在核对本次所选缓存'}</small>
      </div>
      {result&&<><div className="cache-result"><span>已释放空间</span><strong>{bytes(result.bytes)}</strong></div>
       {!!result.failed&&<p className="error-text">成功清理 {result.files} 个文件，{result.failed} 个文件未能清理。</p>}</>}
      {status&&<p role="status">{status}</p>}
     </div>
     {stage==='done'&&<footer><button className="primary" disabled={busy} onClick={closeStage}>关闭</button></footer>}
    </>}
    {stage==='notice'&&<><div className="cache-dialog-body" role="status">{status}</div><footer><button className="primary" disabled={busy} onClick={closeStage}>关闭</button></footer></>}
   </>}
  </dialog>
 </section>;
}

