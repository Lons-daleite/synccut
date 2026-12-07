import {candidateRange} from './candidates';
import type {Project} from './model';
import type {MatchScope} from './match';

export function scopeInRange(scope:MatchScope,start:number,end:number):MatchScope{
 return {...scope,ranges:scope.ranges.map(r=>({aStartUs:Math.max(start,r.aStartUs),aEndUs:Math.min(end,r.aEndUs)})).filter(r=>r.aEndUs>r.aStartUs)};
}

export function unmatchedScope(p:Project,reportId?:string):MatchScope{
 const a=p.assets.find(a=>a.id===p.referenceAssetId);if(!a)throw Error('请先导入 A。');
 const base=p.activeDraftId?undefined:p.matchRuns.find(r=>r.id===reportId)??p.matchRuns.at(-1);
 const selected=base?.candidates.filter(c=>c.reviewState==='accepted').map(c=>candidateRange(c))??[];
 const clips=p.clips.filter(c=>p.tracks.some(t=>t.id===c.trackId&&t.role==='B'&&t.kind==='video'));
 const covered=p.activeDraftId?clips.map(c=>({aStartUs:c.timelineStartUs,aEndUs:c.timelineStartUs+c.durationUs})):selected.map(c=>({aStartUs:c.aStartUs,aEndUs:c.aEndUs}));
 const merged:typeof covered=[];
 for(const r of covered.sort((a,b)=>a.aStartUs-b.aStartUs)){const last=merged.at(-1);if(last&&r.aStartUs<=last.aEndUs)last.aEndUs=Math.max(last.aEndUs,r.aEndUs);else merged.push({...r})}
 const ranges:typeof covered=[];let end=0;for(const r of merged){if(r.aStartUs>end)ranges.push({aStartUs:end,aEndUs:r.aStartUs});end=Math.max(end,r.aEndUs)}if(end<a.durationUs)ranges.push({aStartUs:end,aEndUs:a.durationUs});
 const retainedAssets=new Set(p.activeDraftId?p.clips.filter(c=>p.tracks.some(t=>t.id===c.trackId&&t.role==='B')).map(c=>c.sourceAssetId):selected.map(c=>c.sourceAssetId));
 return {mode:'unmatched',ranges,baseDraftId:p.activeDraftId,baseTimelineRevision:p.timelineRevision,baseRunId:base?.id??null,retainedCandidateIds:selected.map(c=>c.id),retainedFingerprints:Object.fromEntries(p.assets.filter(a=>retainedAssets.has(a.id)).map(a=>[a.id,a.fingerprint.sha256]))};
}
