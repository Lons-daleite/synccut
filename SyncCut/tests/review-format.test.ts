import test from 'node:test';
import assert from 'node:assert/strict';
import {coveredDuration,sortCandidateGroups,type CandidateGroup} from '../src/shared/candidates';

test('Review totals count overlapping report ranges once',()=>{
 assert.equal(coveredDuration([
  {aStartUs:900,aEndUs:1200},{aStartUs:50,aEndUs:600},
  {aStartUs:500,aEndUs:800},{aStartUs:250,aEndUs:400}
 ]),1050);
 assert.equal(coveredDuration([]),0);
});

function group(key:string,start:number,end:number,mae:number|null,inlier:number|null):CandidateGroup{
 const candidate={
  id:key,matchRunId:'review',sourceAssetId:'source',aStartUs:start,aEndUs:end,sourceInUs:start,sourceOutUs:end,
  eligibleForDraft:true,reviewState:'pending' as const,mapping:[],reviewReasons:[],
  rawScores:{pixel_mae_mean:mae,local_inlier_ratio:inlier}
 };
 return {key,start,end,preferred:[candidate],alternatives:[]};
}

test('Review sorting uses duration or the report quality metric with timeline tie breaks',()=>{
 const groups=[group('later',300,500,4,.9),group('early',100,300,4,.7),
  group('long',400,800,10,1),group('best-frame',200,300,2,.2),group('missing',0,50,null,null)];
 const keys=(sort:'time'|'duration'|'quality',region=false)=>sortCandidateGroups(groups,sort,region).map(g=>g.key);
 assert.deepEqual(keys('time'),['missing','early','best-frame','later','long']);
 assert.deepEqual(keys('duration'),['long','early','later','best-frame','missing']);
 assert.deepEqual(keys('quality'),['best-frame','early','later','long','missing']);
 assert.deepEqual(keys('quality',true),['long','later','early','best-frame','missing']);
 assert.equal(groups[0].key,'later');
});
