import React,{useState,useEffect,useMemo} from 'react';
import {TimecodeField,validTimeFields} from './time-input';
import {LazyDetails} from './dialog';
import {formatTime,type Command,type ViewState} from '../shared/model';
import {matching,matchPercent,defaultMatchSettings,type MatchSettings,type Candidate,type MatchRun,type MatchTask} from '../shared/match';
import {readMatchPreferences,writeMatchPreferences,type MatchPreferences} from './match-preferences';
import {candidateGroups,candidateRange,coveredDuration,sortCandidateGroups,type CandidateGroup,type ReviewSort} from '../shared/candidates';
import {unmatchedScope} from '../shared/match-scope';
export const reviewReason=(reason:string)=>({ambiguous_source_or_position:'多个来源或位置质量接近，请预览选择',region_geometry_verified:'局部特征与几何连续核验，待人工审核',coverage_retimed_verified:'按真实时间戳核验的变速片段',coverage_unit_speed_verified:'按覆盖率核验的连续 1× 片段',continuous_unit_speed_verified:'连续 1× 逐帧核验',non_unit_speed_or_discontinuous_mapping:'变速或映射不连续',low_information:'画面信息不足',source_boundary_exceeded:'超出素材边界',alternative_candidate:'备选位置',multiple_candidates:'存在多个匹配位置',engine_review:'引擎建议审核',engine_ambiguous:'位置不唯一',engine_unmatched:'未匹配'}[reason]??'需要人工审核');
const available=(g:CandidateGroup,run?:MatchRun)=>g.preferred.every(c=>{const stable=candidateRange(c,'stable');return c.eligibleForDraft&&!c.reviewReasons.includes('ambiguous_source_or_position')&&stable.aEndUs>stable.aStartUs&&(!c.stableRange||stable.aEndUs-stable.aStartUs>=(run?.settings?.minSegmentUs??0))});
const ambiguous=(g:CandidateGroup)=>g.preferred.some(c=>c.reviewReasons.includes('ambiguous_source_or_position'));
const adopted=(g:CandidateGroup)=>g.preferred.every(c=>c.reviewState==='accepted');
const short=(g:CandidateGroup,run?:MatchRun)=>g.end-g.start<(run?.settings?.minSegmentUs??0);
function Alternatives({items,children}:{items:Candidate[];children:(item:Candidate)=>React.ReactNode}){
 const [limit,setLimit]=useState(30);
 return <LazyDetails summary={<>备选位置（{items.length}）</>}>{()=><>{items.slice(0,limit).map(children)}{items.length>limit&&<button onClick={()=>setLimit(n=>n+30)}>显示更多备选（{items.length-limit}）</button>}</>}</LazyDetails>;
}

function MatchElapsed({task}:{task:MatchTask}){
 const elapsed=task.elapsedMs??0,active=matching(task);
 const [delta,setDelta]=useState(0);
 useEffect(()=>{
  setDelta(0);
  if(!active)return;
  const start=performance.now();
  const timer=setInterval(()=>setDelta(Math.floor(performance.now()-start)),100);
  return()=>clearInterval(timer);
 },[task.id,active,elapsed]);
 return <span className="match-elapsed">耗时 <time>{formatTime((elapsed+(active?delta:0))*1000)}</time></span>;
}

type Props={state:ViewState;run?:MatchRun;setRun:(id:string)=>void;act:(command:Command)=>Promise<unknown>;preview:(c:Candidate)=>void};
export const CandidateList=React.memo(function CandidateList({state,run,preview}:{state:ViewState;run?:MatchRun;preview:(c:Candidate)=>void}){
 const [limit,setLimit]=useState(40);useEffect(()=>setLimit(40),[run?.id]);const groups=useMemo(()=>candidateGroups(run).filter(g=>g.preferred.every(c=>c.eligibleForDraft)&&!short(g,run)||adopted(g)),[run]);const assets=useMemo(()=>new Map(state.project?.assets.map(a=>[a.id,a])),[state.project?.assets]);
 return <div className="candidate-list">{groups.slice(0,limit).map((g,i)=>{const c=g.preferred[0];return <button className={'candidate-item '+(adopted(g)?'accepted':c.reviewState)} key={g.key} onClick={()=>preview({...c,adoptedRange:'full'})}><strong>{String(i+1).padStart(2,'0')} · {assets.get(c.sourceAssetId)?.note||assets.get(c.sourceAssetId)?.name}</strong><time>{formatTime(g.start)} – {formatTime(g.end)}</time><small>{adopted(g)?'已采用':ambiguous(g)?'多个结果接近，需预览':'待审核'}{g.alternatives.length?` · ${g.alternatives.length} 个备选`:''}</small></button>})}{groups.length>limit&&<button onClick={()=>setLimit(n=>n+40)}>显示更多（{groups.length-limit}）</button>}{run&&!groups.length&&<div className="empty-list">暂无可采用片段，可在审核窗口查看原因</div>}{!run&&<div className="empty-list">匹配完成后显示候选片段</div>}</div>
});
export function MatchDialog({state,run,setRun,act,preview,onClose,Modal,error,regionEditor}:Props&{regionEditor?:React.ReactNode;onClose:()=>void;error:string;Modal:React.ComponentType<{title:string;children:React.ReactNode;footer?:React.ReactNode;onClose:()=>void}>}){
 const p=state.project!,task=state.matchTask,active=matching(task),busy=!!state.busy;
 const reference=p.assets.find(asset=>asset.id===p.referenceAssetId),sourceAssets=p.assets.filter(asset=>asset.role==='B');
 const sources=sourceAssets.filter(asset=>asset.enabled);
 const unavailable=sources.filter(asset=>asset.status!=='online');
 const canStart=reference?.status==='online'&&sources.length>0&&!unavailable.length;
 const [preferences,setPreferences]=useState(()=>readMatchPreferences(run?.settings));
 const {settings,unmatchedOnly}=preferences,selectionStrategy=settings.selectionStrategy??'wholePathRetimed';
 function updatePreferences(next:MatchPreferences){setPreferences(next);writeMatchPreferences(next)}
 function setSettings(update:(value:MatchSettings)=>MatchSettings){updatePreferences({...preferences,settings:update(settings)})}
 const pendingScope=useMemo(()=>unmatchedScope(p,run?.id),[p,run?.id]),pendingUs=pendingScope.ranges.reduce((n,r)=>n+r.aEndUs-r.aStartUs,0);
 const [filter,setFilter]=useState('ready'),[sort,setSort]=useState<ReviewSort>('time'),[page,setPage]=useState(0),[shortLimit,setShortLimit]=useState(30);useEffect(()=>setPage(0),[filter,sort,run?.id]);
 const allGroups=useMemo(()=>candidateGroups(run),[run]);
 const sorted=useMemo(()=>sortCandidateGroups(allGroups,sort,!!run?.region),[allGroups,sort,run?.region]);
 const totals=useMemo(()=>({matched:coveredDuration(allGroups.filter(g=>g.preferred.every(c=>c.eligibleForDraft)).map(g=>({aStartUs:g.start,aEndUs:g.end}))),gaps:coveredDuration(run?.gaps??[])}),[allGroups,run]);
 const shortGroups=sorted.filter(g=>short(g,run)&&!adopted(g)),groups=sorted.filter(g=>!short(g,run)||adopted(g)),ready=groups.filter(g=>available(g,run)&&!short(g,run)),shown=groups.filter(g=>filter==='all'||filter==='ready'&&available(g,run)||filter==='review'&&!available(g,run)||filter==='accepted'&&adopted(g));
 const reportCounts=useMemo(()=>new Map(p.matchRuns.map(r=>[r.id,candidateGroups(r).length])),[p.matchRuns]);
 const accepted=run?.candidates.filter(c=>c.reviewState==='accepted').length??0;
 const review=(items:Candidate[],decision:'accepted'|'pending'|'rejected',range:'stable'|'full'='stable')=>void act({type:'reviewCandidates',runId:run!.id,candidateIds:items.map(c=>c.id),decision,range,expectedRevision:p.revision});
 const controls=(items:Candidate[])=>{
  const c=items[0],used=items.every(c=>c.reviewState==='accepted'),usedStable=used&&items.every(c=>c.adoptedRange!=='full');
  const stable=candidateRange(c,'stable'),weak=!!c.stableRange&&(stable.aStartUs!==c.aStartUs||stable.aEndUs!==c.aEndUs);
  const stableValid=stable.aEndUs>stable.aStartUs;
  const interval=(start:number,end:number)=>formatTime(start)+' – '+formatTime(end);
  return <div className="candidate-actions">
   <button disabled={active} onClick={()=>preview({...c,adoptedRange:'full'})}>{weak?'预览完整段':'预览'}</button>
   <button className={usedStable?'active':''} disabled={active||busy||!stableValid} onClick={()=>review(items,usedStable||!weak&&used?'pending':'accepted')}>{weak?(usedStable?'已采用稳定段 ':'采用稳定段 ')+interval(stable.aStartUs,stable.aEndUs):used?'已采用':'采用'}</button>
   {weak&&<button disabled={active||busy} onClick={()=>review(items,'accepted','full')}>采用完整段 {interval(c.aStartUs,c.aEndUs)}</button>}
   <button disabled={active||busy} onClick={()=>review(items,items.every(c=>c.reviewState==='rejected')?'pending':'rejected')}>{items.every(c=>c.reviewState==='rejected')?'已拒绝':'拒绝'}</button>
  </div>;
 };
 return <Modal title={regionEditor?"区域匹配":"相似画面搜索"} onClose={onClose} footer={<><button onClick={onClose}>返回工作台</button>{run&&<button className="primary" disabled={active||busy||!accepted} onClick={async()=>{await act({type:'generateDraft',runId:run.id,expectedRevision:p.revision});}}>{run.region?'加入区域补充草稿':run.scope?'生成补充草稿':'生成新草稿'}（{accepted}）</button>}</>}>
  <div className={regionEditor?"region-match-layout":undefined}>{regionEditor??<><div className="match-config"><div><strong>整帧匹配 · 原素材直抽</strong><p>已勾选 {sources.length} 个搜索素材 · {sources.length-unavailable.length} 个可用{unavailable.length?` · ${unavailable.length} 个待处理`:''}</p></div><button className="primary" disabled={active||busy||!canStart||unmatchedOnly&&!pendingScope.ranges.length} onClick={e=>{if(validTimeFields(e.currentTarget.closest('.modal-body')))void act({type:'matchStart',expectedRevision:p.revision,settings:{...settings,selectionStrategy},unmatchedOnly,baseRunId:run?.id})}}>{p.matchRuns.length?'重新匹配':'开始匹配'}</button></div>
  {reference?.status!=='online'&&<p className="export-inline-notice warning">{reference?`参考视频「${reference.name}」需要重新关联。`:'请先导入 A 参考视频。'}</p>}
  {!sources.length&&<p className="export-inline-notice warning">请在工作台勾选至少一个 B 搜索素材。</p>}
  {!!sourceAssets.length&&<ul className="match-source-list" aria-label="搜索素材状态">{sourceAssets.map(asset=>{
   const needsRelink=asset.enabled&&asset.status!=='online';
   const status=!asset.enabled?'未勾选':asset.status==='offline'?'已离线':asset.status==='changed'?'内容已变化':'可用';
   return <li key={asset.id} className={`export-inline-notice${needsRelink?' warning':''}`}><span title={asset.name}>{asset.name}</span><small>{status}</small>{needsRelink&&<>
    <button disabled={active||busy} onClick={()=>void act({type:'relink',assetId:asset.id,expectedRevision:p.revision})}>重新关联</button><button disabled={active||busy} onClick={()=>void act({type:'enabled',assetId:asset.id,enabled:false,expectedRevision:p.revision})}>取消勾选</button>
   </>}</li>;
  })}</ul>}
  <div className="match-options"><label>选块策略 <select aria-label="选块策略" value={selectionStrategy} disabled={active||busy} onChange={e=>setSettings(s=>({...s,selectionStrategy:e.target.value as MatchSettings['selectionStrategy']}))}><option value="wholePathRetimed">整段匹配与变速</option><option value="original">原速匹配</option></select></label><label><input type="checkbox" checked={unmatchedOnly} disabled={active||busy} onChange={e=>updatePreferences({...preferences,unmatchedOnly:e.target.checked})}/>只匹配未匹配内容</label>{unmatchedOnly&&<span className="subtle">待匹配 {formatTime(pendingUs)} · {pendingScope.ranges.length} 个区间</span>}</div>
  <div className="match-thresholds"><label>单帧相似度（%）<input aria-label="单帧相似度" type="number" min="1" max="100" step="0.1" disabled={active||busy} value={settings.frameSimilarity} onChange={e=>setSettings(s=>({...s,frameSimilarity:Number(e.target.value)}))}/></label><label>片段匹配覆盖率（%）<input aria-label="片段匹配覆盖率" type="number" min="1" max="100" step="0.1" disabled={active||busy} value={settings.segmentCoverage} onChange={e=>setSettings(s=>({...s,segmentCoverage:Number(e.target.value)}))}/></label><label>短缺口上限<TimecodeField label="短缺口上限" duration={5000000} disabled={active||busy} value={settings.maxGapUs} onChange={maxGapUs=>setSettings(s=>({...s,maxGapUs}))}/></label><label>最短匹配片段<TimecodeField label="最短匹配片段" duration={60000000} disabled={active||busy} value={settings.minSegmentUs??defaultMatchSettings.minSegmentUs} onChange={minSegmentUs=>setSettings(s=>({...s,minSegmentUs}))}/></label></div><p className="subtle">相似度按缩小灰度画面的像素差计算。覆盖率按片段内匹配帧的比例计算；短缺口内可能包含未匹配画面，请预览审核。</p></>}
  <div className={regionEditor?"region-review":undefined}>{!regionEditor&&run?.settings&&<p className="subtle">当前报告：{run.frameInput==='source'?'原素材直抽 · ':run.proxyResolution?run.proxyResolution+'p · ':''}{run.settings.selectionStrategy==='wholePathRetimed'?'整段与变速 · ':'原速 · '}相似度 {run.settings.frameSimilarity}% · 覆盖率 {run.settings.segmentCoverage}% · 短缺口 {formatTime(run.settings.maxGapUs)} · 最短片段 {formatTime(run.settings.minSegmentUs??0)}</p>}
  {run?.cache&&<p className="subtle">本次复用：{run.region?<>{run.cache.featureHits} 组局部特征 · {run.cache.regionHits??0} 段区域搜索结果</>:<>{run.cache.frameHits} 个帧缓存 · {run.cache.featureHits} 个特征缓存{run.cache.analysisHit?' · 匹配搜索结果':''}</>}</p>}
  {run?.scope&&<p className="subtle">本报告仅包含本次未匹配范围；生成补充草稿时保留已有片段。</p>}
  {task&&task.projectId===p.id&&<div className="match-progress" role="status"><div><strong>{task.status==='completed'?'匹配完成':task.status==='failed'?'匹配失败':task.status==='cancelled'?'已取消':task.status==='cancelling'?'正在取消':'正在匹配'}</strong><span>总进度 {matchPercent(task)}% · 阶段 {task.completed} / {task.total}</span></div><progress aria-label="匹配总进度" max={100} value={matchPercent(task)}/><div className="match-progress-detail"><p>{task.message}</p><MatchElapsed task={task}/></div>{active?<button disabled={task.status==='cancelling'} onClick={()=>void act({type:'matchCancel'})}>取消匹配</button>:task.resumable&&<button disabled={busy} onClick={()=>void act({type:'matchResume'})}>从完整阶段继续</button>}</div>}
  {p.matchRuns.length>0&&<><div className="match-report-heading"><h3>候选审核</h3><select aria-label="匹配报告版本" value={run?.id??''} onChange={e=>setRun(e.target.value)}>{p.matchRuns.filter(r=>regionEditor?!!r.region:!r.region).map((r,i)=><option value={r.id} key={r.id}>报告 {i+1} · {reportCounts.get(r.id)} 组 · 原始 {r.candidates.length} 候选</option>)}</select></div>
  {run&&<div className="review-durations"><div>匹配片段总时长 <time>{formatTime(totals.matched)}</time></div><div>未匹配总时长 <time>{formatTime(totals.gaps)}</time></div></div>}
  <div className="review-filter"><select aria-label="候选筛选" value={filter} onChange={e=>setFilter(e.target.value)}><option value="ready">可采用（{ready.length}）</option><option value="review">需审核（{groups.length-ready.length}）</option><option value="accepted">已采用</option><option value="all">全部（{groups.length}）</option></select><select aria-label="候选排序" value={sort} onChange={e=>setSort(e.target.value as ReviewSort)}><option value="time">时间线顺序</option><option value="duration">时长从长到短</option><option value="quality">匹配度从高到低</option></select><button disabled={active||busy||!ready.length} onClick={()=>review(ready.flatMap(g=>g.preferred),'accepted')}>采用可用片段</button></div>
  <div className="match-candidates">{shown.slice(page*30,(page+1)*30).map((g,i)=>{const c=g.preferred[0];return <article key={g.key}><div className="review-candidate-top"><strong>{page*30+i+1}. {p.assets.find(a=>a.id===c.sourceAssetId)?.note||p.assets.find(a=>a.id===c.sourceAssetId)?.name}</strong>{controls(g.preferred)}</div><div className="review-candidate-meta"><p>A {formatTime(g.start)} – {formatTime(g.end)} · 源 {formatTime(c.sourceInUs)} – {formatTime(g.preferred.at(-1)!.sourceOutUs)}</p><time>片段总时长 {formatTime(g.end-g.start)}{c.playbackRate!==undefined&&` · B ${c.playbackRate.toFixed(3)}×`}</time></div>{!available(g,run)&&<small>{c.reviewReasons.map(reviewReason).join('、')}</small>}{!!g.alternatives.length&&<Alternatives items={g.alternatives}>{alt=><div className="alternative" key={alt.id}><strong>{p.assets.find(a=>a.id===alt.sourceAssetId)?.name}</strong><p>A {formatTime(alt.aStartUs)} – {formatTime(alt.aEndUs)} · 源 {formatTime(alt.sourceInUs)} – {formatTime(alt.sourceOutUs)}</p><time>片段总时长 {formatTime(alt.aEndUs-alt.aStartUs)}</time><small>{alt.reviewReasons.map(reviewReason).join('、')} · {alt.regionId?'几何内点比例':'像素误差'} {alt.regionId?((alt.rawScores.local_inlier_ratio??0)*100).toFixed(1)+'%':alt.rawScores.pixel_mae_mean?.toFixed(2)??'—'}</small>{controls([alt])}</div>}</Alternatives>}</article>})}</div>
  {shown.length>30&&<div className="review-pages"><button disabled={page===0} onClick={()=>setPage(n=>n-1)}>上一页</button><span>{page+1} / {Math.ceil(shown.length/30)}</span><button disabled={(page+1)*30>=shown.length} onClick={()=>setPage(n=>n+1)}>下一页</button></div>}
  {!!shortGroups.length&&<LazyDetails className="short-candidates" summary={<>短片段（{shortGroups.length}）· 未加入批量采用</>}>{()=><><p className="subtle">少于 {formatTime(run?.settings?.minSegmentUs??0)}，保留供人工审核。</p><div className="match-candidates">{shortGroups.slice(0,shortLimit).map(g=>{const c=g.preferred[0];return <article key={g.key}><div className="review-candidate-top"><strong>{p.assets.find(a=>a.id===c.sourceAssetId)?.note||p.assets.find(a=>a.id===c.sourceAssetId)?.name}</strong>{controls(g.preferred)}</div><div className="review-candidate-meta"><p>A {formatTime(g.start)} – {formatTime(g.end)} · 源 {formatTime(c.sourceInUs)} – {formatTime(g.preferred.at(-1)!.sourceOutUs)}</p><time>片段总时长 {formatTime(g.end-g.start)}</time></div>{!!g.alternatives.length&&<Alternatives items={g.alternatives}>{alt=><div className="alternative" key={alt.id}><p>{p.assets.find(a=>a.id===alt.sourceAssetId)?.name} · {formatTime(alt.sourceInUs)} – {formatTime(alt.sourceOutUs)}</p><time>片段总时长 {formatTime(alt.aEndUs-alt.aStartUs)}</time>{controls([alt])}</div>}</Alternatives>}</article>})}</div>{shortGroups.length>shortLimit&&<button onClick={()=>setShortLimit(n=>n+30)}>显示更多短片段（{shortGroups.length-shortLimit}）</button>}</>}</LazyDetails>}
  {run?.gaps.map((g,i)=><p className="candidate-gap review-gap" key={i}><span>无匹配：{formatTime(g.aStartUs)} – {formatTime(g.aEndUs)}</span><time>时长 {formatTime(g.aEndUs-g.aStartUs)}</time></p>)}</>}
  {error&&<p role="alert" className="error-text">{error}</p>}
 </div></div></Modal>
}


