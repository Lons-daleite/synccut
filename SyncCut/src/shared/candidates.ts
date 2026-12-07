import type {Candidate,MatchRun} from './match';
import {clipRate,sourceDuration} from './clip-timing';
export type CandidateGroup={key:string;start:number;end:number;preferred:Candidate[];alternatives:Candidate[]};
export function candidateRange(c:Candidate,range:'stable'|'full'=c.reviewState==='accepted'?(c.adoptedRange??'full'):'full'):Candidate{
 if(range!=='stable'||!c.stableRange)return c;
 const {aStartUs,aEndUs}=c.stableRange;
 const span=sourceDuration({durationUs:aEndUs-aStartUs,playbackRate:c.playbackRate});
 const sourceInUs=Math.min(candidateSourceTime(c,aStartUs),c.sourceOutUs-span);
 return {...c,aStartUs,aEndUs,sourceInUs,sourceOutUs:sourceInUs+span,mapping:c.mapping.filter(m=>m.aUs>=aStartUs&&m.aUs<aEndUs)};
}
export function candidateSourceTime(c:Candidate,aUs:number){return c.sourceInUs+Math.round((aUs-c.aStartUs)*clipRate(c))}
export function candidateTimingValid(c:Candidate,sourceDurationUs=Infinity){
 const span=sourceDuration({durationUs:c.aEndUs-c.aStartUs,playbackRate:c.playbackRate});
 return span>0&&c.sourceInUs+span<=sourceDurationUs&&c.sourceOutUs<=sourceDurationUs&&
  Math.abs(c.sourceOutUs-c.sourceInUs-span)<=(clipRate(c)===1?0:1);
}
// Keep the full report. This is an auditable presentation of its alternatives.
export function candidateGroups(run?:MatchRun):CandidateGroup[]{
 if(!run)return [];
 const intervals=new Map<string,Candidate[]>(),partials=new Map<string,Candidate[]>();
 for(const c of run.candidates)if(c.alternativeFor){const list=partials.get(c.alternativeFor)??[];list.push(c);partials.set(c.alternativeFor,list)}
 for(const c of run.candidates){if(c.alternativeFor&&c.reviewState!=='accepted')continue;const key=`${c.regionId??"full"}:${c.aStartUs}:${c.aEndUs}`;const list=intervals.get(key)??[];list.push(c);intervals.set(key,list)}
 const groups=[...intervals.entries()].map(([key,list])=>{
  const preferred=list.find(c=>c.reviewState==='accepted')??list.find(c=>c.eligibleForDraft&&!c.reviewReasons.includes('alternative_candidate'))??list.filter(c=>c.eligibleForDraft).sort((a,b)=>(a.rawScores.pixel_mae_mean??Infinity)-(b.rawScores.pixel_mae_mean??Infinity))[0]??list[0];
  return {key,start:preferred.aStartUs,end:preferred.aEndUs,preferred:[preferred],alternatives:[...list.filter(c=>c!==preferred),...(partials.get(preferred.id)??[])]};
 }).sort((a,b)=>a.start-b.start);
 const merged:CandidateGroup[]=[];
 for(const g of groups){const previous=merged.at(-1),a=previous?.preferred.at(-1),b=g.preferred[0];
  if(previous&&a&&!a.stableRange&&!b.stableRange&&a.eligibleForDraft&&b.eligibleForDraft&&a.reviewState===b.reviewState&&a.sourceAssetId===b.sourceAssetId&&a.regionId===b.regionId&&a.reviewReasons.includes('ambiguous_source_or_position')===b.reviewReasons.includes('ambiguous_source_or_position')&&Math.abs(previous.end-g.start)<=1&&Math.abs(a.sourceOutUs-b.sourceInUs)<=1){previous.end=g.end;previous.preferred.push(...g.preferred);previous.alternatives.push(...g.alternatives)}else merged.push({...g,preferred:[...g.preferred],alternatives:[...g.alternatives]});
 }return merged;
}
export function coveredDuration(ranges:Iterable<{aStartUs:number;aEndUs:number}>){
 const sorted=[...ranges].sort((a,b)=>a.aStartUs-b.aStartUs);
 let end=0,total=0;
 for(const range of sorted){
  total+=Math.max(0,range.aEndUs-Math.max(end,range.aStartUs));
  end=Math.max(end,range.aEndUs);
 }
 return total;
}
export type ReviewSort='time'|'duration'|'quality';
export function sortCandidateGroups(groups:CandidateGroup[],sort:ReviewSort,region:boolean){
 const score=(group:CandidateGroup)=>{
  let weighted=0,duration=0;
  for(const c of group.preferred){
   const value=region?c.rawScores.local_inlier_ratio:c.rawScores.pixel_mae_mean;
   if(value==null)continue;
   const length=c.aEndUs-c.aStartUs;
   weighted+=length*value;duration+=length;
  }
  return duration?(region?-weighted:weighted)/duration:Infinity;
 };
 const scores=sort==='quality'?new Map(groups.map(g=>[g,score(g)])):null;
 return [...groups].sort((a,b)=>{
  const order=scores?scores.get(a)!-scores.get(b)!:sort==='duration'?(b.end-b.start)-(a.end-a.start):0;
  return order||a.start-b.start||a.end-b.end;
 });
}
export function compactAccepted(candidates:Candidate[]):Candidate[][]{
 const groups:Candidate[][]=[];
 for(const c of candidates){const last=groups.at(-1),prev=last?.at(-1);if(prev&&clipRate(prev)===1&&clipRate(c)===1&&prev.sourceAssetId===c.sourceAssetId&&prev.regionId===c.regionId&&Math.abs(prev.aEndUs-c.aStartUs)<=1&&Math.abs(prev.sourceOutUs-c.sourceInUs)<=1)last!.push(c);else groups.push([c])}return groups;
}
