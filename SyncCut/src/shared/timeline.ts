import {z} from 'zod';
import {bClips,addBPair} from './tracks';
import {projectSchema,clipSchema,type Project,type Clip} from './model';
import {clipRate,maxTimelineDuration,playbackRateSchema,sourceDuration} from './clip-timing';
const time=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),delta=z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
export const editSchema=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('trackLock'),trackId:z.string(),locked:z.boolean()}),
 z.object({kind:z.literal('precisePair'),ranges:z.array(z.object({clipId:z.string(),sourceAssetId:z.string(),sourceInUs:time,durationUs:time,playbackRate:playbackRateSchema.optional()})).min(1).max(2)}),
 z.object({kind:z.literal('addTrackPair')}),
 z.object({kind:z.literal('removeTrackPair'),trackId:z.string()}),
 z.object({kind:z.literal('renameTrack'),trackId:z.string(),name:z.string().trim().min(1).max(60)}),
 z.object({kind:z.literal('moveToTrack'),clipId:z.string(),trackId:z.string()}),
 z.object({kind:z.literal('deleteMany'),clipIds:z.array(z.string()).min(1).max(10000)}),
 z.object({kind:z.literal('paste'),clips:z.array(z.lazy(()=>clipSchema)).min(1).max(10000),atUs:time}),
 z.object({kind:z.literal('move'),clipId:z.string(),deltaUs:delta}),
 z.object({kind:z.literal('moveMatchGroup'),clipId:z.string(),deltaUs:delta}),
 z.object({kind:z.literal('trim'),clipId:z.string(),edge:z.enum(['in','out']),deltaUs:delta}),
 z.object({kind:z.literal('range'),clipId:z.string(),timelineStartUs:time,sourceInUs:time,durationUs:time}),
 z.object({kind:z.literal('propertyRange'),clipId:z.string(),timelineStartUs:time,sourceInUs:time,durationUs:time,minUs:time,maxUs:time}),
 z.object({kind:z.literal('replaceSource'),clipId:z.string(),sourceAssetId:z.string(),timelineStartUs:time,sourceInUs:time,durationUs:time}),
 z.object({kind:z.literal('delete'),clipId:z.string()}),z.object({kind:z.literal('split'),clipId:z.string(),atUs:time}),
 z.object({kind:z.literal('unlink'),clipId:z.string()}),z.object({kind:z.literal('link'),clipId:z.string()}),
 z.object({kind:z.literal('gain'),clipId:z.string(),gain:z.number().min(0).max(8)}),
 z.object({kind:z.literal('clipMute'),clipId:z.string(),muted:z.boolean()}),
 z.object({kind:z.literal('trackMute'),trackId:z.string(),muted:z.boolean()}),
 z.object({kind:z.literal('trackMutes'),trackIds:z.array(z.string()).min(1),muted:z.boolean()}),
 z.object({kind:z.literal('trackGain'),trackId:z.string(),gain:z.number().min(0).max(8)}),
 z.object({kind:z.literal('align'),clipId:z.string(),direction:z.union([z.literal(-1),z.literal(1)]),sourcePositionUs:time})
]);
export type TimelineEdit=z.infer<typeof editSchema>;
export type TimelineSnapshot=Pick<Project,'clips'|'tracks'|'drafts'|'activeDraftId'>;
export function timelineSnapshot(p:Project):TimelineSnapshot{return structuredClone({clips:p.clips,tracks:p.tracks,drafts:p.drafts,activeDraftId:p.activeDraftId})}
export function linkedClips(p:Project,c:Clip){return c.linkGroupId?p.clips.filter(x=>x.linkGroupId===c.linkGroupId):[c]}
export function syncDraft(p:Project){const d=p.drafts.find(d=>d.id===p.activeDraftId);if(d){d.clips=structuredClone(bClips(p));d.tracks=structuredClone(p.tracks.filter(t=>t.role==='B'))};for(const t of p.tracks)t.clipIds=p.clips.filter(c=>c.trackId===t.id).map(c=>c.id)}
export function validateTimeline(p:Project,reports=true){
 if(!projectSchema.safeParse(reports?p:{...p,matchRuns:p.matchRuns.map(run=>({...run,candidates:[]}))}).success)throw Error('片段区间无效或超出源素材、项目范围。');
 for(const c of p.clips){const span=sourceDuration(c);if(c.durationUs<=0||span<=0)throw Error('片段不能短于零或为空。');if(!Number.isSafeInteger(c.timelineStartUs+c.durationUs)||!Number.isSafeInteger(c.sourceInUs+span))throw Error('时间区间无效。')}
 for(const t of p.tracks){const clips=p.clips.filter(c=>c.trackId===t.id).sort((a,b)=>a.timelineStartUs-b.timelineStartUs);for(let i=1;i<clips.length;i++)if(clips[i].timelineStartUs<clips[i-1].timelineStartUs+clips[i-1].durationUs)throw Error('片段与同轨道素材重叠，已保留原位置。')}
}
export function applyTimeline(p:Project,edit:TimelineEdit,options:{pts?:number[];id?:()=>string}={}):Project{
 const next={...p,...timelineSnapshot(p)},uid=options.id??(()=>crypto.randomUUID());
 if(edit.kind==='trackLock'){
  const track=next.tracks.find(t=>t.id===edit.trackId);
  if(!track)throw Error('轨道不存在');
  track.locked=edit.locked;
 }else if(edit.kind==='precisePair'){
  const touched=new Set<string>();
  for(const range of edit.ranges){
   const clip=next.clips.find(c=>c.id===range.clipId);
   if(!clip)throw Error('精调片段不存在');
   const source=next.assets.find(a=>a.id===range.sourceAssetId);
   const sourceDelta=range.sourceInUs-clip.sourceInUs,durationDelta=range.durationUs-clip.durationUs;
   for(const member of linkedClips(next,clip)){
    const track=next.tracks.find(t=>t.id===member.trackId)!;
    if(touched.has(member.id))throw Error('精调片段关联重复');
    if(track.locked)throw Error('轨道已锁定');
    if(!source||source.status!=='online'||source.role!==track.role)throw Error('精调来源无效或离线');
    if(track.kind==='audio'&&source.audioStreamIndex===null)throw Error('新来源没有音轨');
    touched.add(member.id);
    member.sourceAssetId=source.id;
    member.sourceInUs+=sourceDelta;
    member.durationUs+=durationDelta;
    if(range.playbackRate===1)delete member.playbackRate;
    else if(range.playbackRate!==undefined)member.playbackRate=range.playbackRate;
   }
  }
 }else if(edit.kind==='addTrackPair'){addBPair(next,uid)
 }else if(edit.kind==='removeTrackPair'){
  const t=next.tracks.find(t=>t.id===edit.trackId);if(!t||t.role!=='B'||!t.pairId)throw Error('基础轨道不能删除');
  const ids=next.tracks.filter(x=>x.pairId===t.pairId).map(x=>x.id);if(next.clips.some(c=>ids.includes(c.trackId)))throw Error('请先移除该轨道组的片段');next.tracks=next.tracks.filter(x=>!ids.includes(x.id));
 }else if(edit.kind==='renameTrack'){
  const t=next.tracks.find(t=>t.id===edit.trackId);if(!t||t.role!=='B')throw Error('只能命名 B 轨道');for(const x of next.tracks)if(x.id===t.id||t.pairId&&x.pairId===t.pairId)x.name=edit.name;
 }else if(edit.kind==='moveToTrack'){
  const c=next.clips.find(c=>c.id===edit.clipId),t=next.tracks.find(t=>t.id===edit.trackId),old=next.tracks.find(t=>t.id===c?.trackId);if(!c||!t||!old||t.role!=='B'||old.role!=='B'||t.kind!==old.kind)throw Error('请选择相同类型的 B 轨道');
  const members=linkedClips(next,c);for(const x of members){const from=next.tracks.find(t=>t.id===x.trackId)!;const dest=from.kind===t.kind?t:next.tracks.find(a=>a.role==='B'&&a.kind===from.kind&&(t.pairId?a.pairId===t.pairId:a.id==='audio-b'||a.id==='video-b'));if(!dest)throw Error('缺少对应音画轨道');x.trackId=dest.id}
 }else if(edit.kind==='deleteMany'){
  const chosen=new Set(edit.clipIds);
  for(const id of chosen){const clip=next.clips.find(c=>c.id===id);if(!clip)throw Error('选中的片段已不存在。');if(next.tracks.find(t=>t.id===clip.trackId)?.locked)throw Error('A 画面轨已锁定。')}
  next.clips=next.clips.filter(c=>!chosen.has(c.id));
  const counts=new Map<string,number>();for(const c of next.clips)if(c.linkGroupId)counts.set(c.linkGroupId,(counts.get(c.linkGroupId)??0)+1);
  for(const c of next.clips)if(c.linkGroupId&&counts.get(c.linkGroupId)===1)c.linkGroupId=null;
 }else if(edit.kind==='paste'){
  const base=Math.min(...edit.clips.map(c=>c.timelineStartUs)),groups=new Map<string,string>(),links=new Map<string,string>();
  for(const c of edit.clips){const track=next.tracks.find(t=>t.id===c.trackId);if(!track||track.locked)throw Error('不能粘贴到锁定轨道。');if(c.groupId&&!groups.has(c.groupId))groups.set(c.groupId,uid());if(c.linkGroupId&&!links.has(c.linkGroupId))links.set(c.linkGroupId,uid())}
  for(const c of edit.clips){const link=c.linkGroupId&&edit.clips.filter(x=>x.linkGroupId===c.linkGroupId).length>1?links.get(c.linkGroupId)!:null;next.clips.push({...c,id:uid(),groupId:c.groupId?groups.get(c.groupId)!:null,linkGroupId:link,timelineStartUs:edit.atUs+c.timelineStartUs-base})}
 }else if(edit.kind==='trackMute'||edit.kind==='trackMutes'||edit.kind==='trackGain'){
  const ids=edit.kind==='trackMutes'?edit.trackIds:[edit.trackId];
  for(const id of new Set(ids)){
   const track=next.tracks.find(t=>t.id===id);
   if(!track||track.kind!=='audio')throw Error('只能调整音频轨道。');
   if(edit.kind==='trackGain')track.gain=edit.gain;else track.muted=edit.muted;
  }
 }
 else{
  const c=next.clips.find(c=>c.id===edit.clipId);if(!c)throw Error('请先选中时间线片段。');
  const track=next.tracks.find(t=>t.id===c.trackId)!;if(track.locked)throw Error('A 画面轨已锁定。');
  let targets=linkedClips(next,c);if(targets.some(x=>next.tracks.find(t=>t.id===x.trackId)?.locked)&&!['unlink','gain','clipMute'].includes(edit.kind))throw Error('关联片段所在轨道已锁定。');
  if(edit.kind==='align'){
   if(track.role!=='B'||!c.groupId)throw Error('请选中 B 匹配片段。');targets=next.clips.filter(x=>x.groupId===c.groupId);
   const pts=options.pts;if(!pts?.length)throw Error('缺少源帧索引。');
   const position=Math.min(c.sourceInUs+sourceDuration(c)-1,Math.max(c.sourceInUs,edit.sourcePositionUs));
   let lo=0,hi=pts.length;while(lo<hi){const mid=(lo+hi)>>>1;if(pts[mid]<=position)lo=mid+1;else hi=mid}const index=Math.max(0,lo-1),adj=index+edit.direction;
   if(adj<0||adj>=pts.length)throw Error('已到源视频帧边界。');const shift=pts[adj]-pts[index];for(const x of targets)x.sourceInUs+=shift;
  }else if(edit.kind==='moveMatchGroup'){
   if(track.role!=='B'||!c.groupId)throw Error('请选中 B 匹配片段。');
   targets=next.clips.filter(x=>x.groupId===c.groupId);
   for(const x of targets)x.timelineStartUs+=edit.deltaUs;
  }else if(edit.kind==='move'){for(const x of targets)x.timelineStartUs+=edit.deltaUs}
  else if(edit.kind==='trim'){for(const x of targets){if(edit.edge==='in'){const span=sourceDuration(x);x.timelineStartUs+=edit.deltaUs;x.durationUs-=edit.deltaUs;x.sourceInUs+=span-sourceDuration(x)}else x.durationUs+=edit.deltaUs}}
  else if(edit.kind==='range'||edit.kind==='propertyRange'){
   if(edit.kind==='propertyRange'){
    const end=next.assets.find(a=>a.id===next.referenceAssetId)!.durationUs;
    if(edit.maxUs<=edit.minUs||edit.timelineStartUs<edit.minUs||edit.timelineStartUs+edit.durationUs>edit.maxUs)throw Error('项目入点和出点须位于设置的最小、最大范围内。');
    for(const x of targets)x.propertyBounds={minUs:edit.minUs,maxUs:edit.maxUs};
   }
   const dt=edit.timelineStartUs-c.timelineStartUs,ds=edit.sourceInUs-c.sourceInUs,dd=edit.durationUs-c.durationUs;for(const x of targets){x.timelineStartUs+=dt;x.sourceInUs+=ds;x.durationUs+=dd}
  }
  else if(edit.kind==='delete'){next.clips=next.clips.filter(x=>x.id!==c.id);if(c.linkGroupId){const remaining=next.clips.filter(x=>x.linkGroupId===c.linkGroupId);if(remaining.length===1)remaining[0].linkGroupId=null}}
  else if(edit.kind==='unlink'){for(const x of targets)x.linkGroupId=null}
  else if(edit.kind==='link'){
   if(!c.groupId)throw Error('此片段没有可关联的匹配组。');targets=next.clips.filter(x=>x.groupId===c.groupId);
   if(targets.length<2)throw Error('匹配组中没有另一音画片段。');
   if(targets.some(x=>x.sourceAssetId!==c.sourceAssetId||x.timelineStartUs!==c.timelineStartUs||x.sourceInUs!==c.sourceInUs||x.durationUs!==c.durationUs||clipRate(x)!==clipRate(c)))throw Error('音画区间或倍速已不同，请先调整一致再关联。');
   const link=uid();for(const x of targets)x.linkGroupId=link;
  }else if(edit.kind==='replaceSource'){
   const source=next.assets.find(a=>a.id===edit.sourceAssetId);
   if(track.role!=='B'||!c.groupId||source?.role!=='B'||source.status!=='online')throw Error('请选择已连接的 B 来源。');
   targets=next.clips.filter(x=>x.groupId===c.groupId);
   if(source.audioStreamIndex===null&&targets.some(x=>next.tracks.find(t=>t.id===x.trackId)?.kind==='audio'))throw Error('新来源没有音轨，无法替换当前音画组。');
   const dt=edit.timelineStartUs-c.timelineStartUs,ds=edit.sourceInUs-c.sourceInUs,dd=edit.durationUs-c.durationUs;
   for(const x of targets){x.sourceAssetId=source.id;x.timelineStartUs+=dt;x.sourceInUs+=ds;x.durationUs+=dd}
  }else if(edit.kind==='split'){
   // A split preserves matching pairs even after ordinary AV linking is removed.
   if(track.role==='B'&&c.groupId)targets=next.clips.filter(x=>x.groupId===c.groupId);
   if(targets.some(x=>edit.atUs<=x.timelineStartUs||edit.atUs>=x.timelineStartUs+x.durationUs))throw Error('拆分点须位于对应音画片段的共同区间内部。');
   const leftGroup=c.groupId?uid():null,rightGroup=c.groupId?uid():null,leftLink=c.linkGroupId?uid():null,rightLink=c.linkGroupId?uid():null;
   const right:Clip[]=[];for(const x of targets){const length=edit.atUs-x.timelineStartUs,tail={...x,id:uid(),groupId:rightGroup,linkGroupId:rightLink,timelineStartUs:edit.atUs,durationUs:x.durationUs-length};tail.sourceInUs+=sourceDuration(x)-sourceDuration(tail);right.push(tail);x.durationUs=length;x.groupId=leftGroup;x.linkGroupId=leftLink}next.clips.push(...right);
  }else if(edit.kind==='gain'||edit.kind==='clipMute'){if(track.kind!=='audio')throw Error('请选中音频片段。');if(edit.kind==='gain')c.gain=edit.gain;else c.muted=edit.muted}
 }
 validateTimeline({...next,tracks:next.tracks.map(t=>({...t,clipIds:next.clips.filter(c=>c.trackId===t.id).map(c=>c.id)}))},false);syncDraft(next);return next;
}
export function clipAt(p:Project,trackId:string,us:number){return p.clips.find(c=>c.trackId===trackId&&c.timelineStartUs<=us&&us<c.timelineStartUs+c.durationUs)}
export function sourceTime(c:Clip,us:number){return c.sourceInUs+Math.round((us-c.timelineStartUs)*clipRate(c))}

export function gestureDelta(p:Project,c:Clip,kind:'move'|'in'|'out',deltaUs:number){
 const members=linkedClips(p,c),ids=new Set(members.map(x=>x.id));
 const referenceEnd=p.assets.find(a=>a.id===p.referenceAssetId)?.durationUs??Number.MAX_SAFE_INTEGER;
 let min=-Number.MAX_SAFE_INTEGER,max=Number.MAX_SAFE_INTEGER;
 for(const x of members){
  const asset=p.assets.find(a=>a.id===x.sourceAssetId)!;
  const others=p.clips.filter(a=>a.trackId===x.trackId&&!ids.has(a.id));
  const previous=others.filter(a=>a.timelineStartUs+a.durationUs<=x.timelineStartUs).reduce((v,a)=>Math.max(v,a.timelineStartUs+a.durationUs),0);
  const next=others.filter(a=>a.timelineStartUs>=x.timelineStartUs+x.durationUs).reduce((v,a)=>Math.min(v,a.timelineStartUs),asset.role==='music'?referenceEnd:Number.MAX_SAFE_INTEGER);
  if(kind==='move'){min=Math.max(min,previous-x.timelineStartUs);max=Math.min(max,next-x.timelineStartUs-x.durationUs)}
  if(kind==='in'){min=Math.max(min,previous-x.timelineStartUs,x.durationUs-maxTimelineDuration(x,x.sourceInUs+sourceDuration(x)));max=Math.min(max,x.durationUs-1)}
  if(kind==='out'){min=Math.max(min,1-x.durationUs);max=Math.min(max,next-x.timelineStartUs-x.durationUs,maxTimelineDuration(x,asset.durationUs-x.sourceInUs)-x.durationUs)}
 }
 return Math.round(Math.max(min,Math.min(max,deltaUs)));
}

// Legal trim edges in the selected clip's project coordinates. Include linked
// audio neighbours as well as video neighbours before offering one-click trim.
export function propertyTrimLimits(p:Project,c:Clip,range:Pick<Clip,'timelineStartUs'|'sourceInUs'|'durationUs'>=c){
 const members=linkedClips(p,c),ids=new Set(members.map(c=>c.id)),reference=p.assets.find(a=>a.id===p.referenceAssetId)!,dt=range.timelineStartUs-c.timelineStartUs,ds=range.sourceInUs-c.sourceInUs,dd=range.durationUs-c.durationUs;
 let minUs=0,maxUs=Number.MAX_SAFE_INTEGER;
 for(const original of members){const x={...original,timelineStartUs:original.timelineStartUs+dt,sourceInUs:original.sourceInUs+ds,durationUs:original.durationUs+dd},asset=p.assets.find(a=>a.id===x.sourceAssetId)!,end=x.timelineStartUs+x.durationUs,startDelta=x.timelineStartUs-range.timelineStartUs,endDelta=end-(range.timelineStartUs+range.durationUs),others=p.clips.filter(a=>a.trackId===x.trackId&&!ids.has(a.id));
  const previous=others.filter(a=>a.timelineStartUs+a.durationUs<=x.timelineStartUs).reduce((end,a)=>Math.max(end,a.timelineStartUs+a.durationUs),0),next=others.filter(a=>a.timelineStartUs>=end).reduce((start,a)=>Math.min(start,a.timelineStartUs),asset.role==='music'?reference.durationUs:Number.MAX_SAFE_INTEGER);
  minUs=Math.max(minUs,previous-startDelta,range.timelineStartUs+x.durationUs-maxTimelineDuration(x,x.sourceInUs+sourceDuration(x)));
  maxUs=Math.min(maxUs,next-endDelta,range.timelineStartUs+range.durationUs+maxTimelineDuration(x,asset.durationUs-x.sourceInUs)-x.durationUs);
 }
 return {minUs,maxUs};
}
