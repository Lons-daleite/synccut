import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {MediaService} from '../src/main/media';
import {ProjectService} from '../src/main/project-service';
import {candidateRange,candidateGroups} from '../src/shared/candidates';
import {unmatchedScope} from '../src/shared/match-scope';
import type {Candidate,MatchRun} from '../src/shared/match';

test('Stable and full adoption persist the selected range through drafts, reload and unmatched search',async()=>{
 const root=path.resolve('evidence/continuous-adoption/'+Date.now());
 const media=new MediaService({cacheDir:path.join(root,'media'),ffmpeg:'../runtime/ffmpeg/ffmpeg.exe',ffprobe:'../runtime/ffmpeg/ffprobe.exe'});
 const service=new ProjectService(media,path.join(root,'recovery'));
 try{
  await service.newProject('连续范围验证');
  await service.importFiles('A',[path.resolve('evidence/m0/fixtures/A_clean.mp4')],0);
  await service.importFiles('B',[path.resolve('evidence/m0/fixtures/sources/B03.mp4')],service.project!.revision);
  const p=service.project!,a=p.assets[0],b=p.assets[1];
  const c:Candidate={id:'continuous',matchRunId:'continuous-run',sourceAssetId:b.id,aStartUs:0,aEndUs:3000000,sourceInUs:3000000,sourceOutUs:6000000,stableRange:{aStartUs:1000000,aEndUs:3000000},mapping:[0,1000000,2000000].map(aUs=>({aUs,sourceUs:aUs+3000000})),reviewReasons:['coverage_unit_speed_verified'],rawScores:{},eligibleForDraft:true,reviewState:'pending'};
  const run:MatchRun={id:c.matchRunId,projectId:p.id,revision:p.revision,engine:{name:'fixture',sourceHash:'fixture'},inputFingerprints:{[a.id]:a.fingerprint.sha256,[b.id]:b.fingerprint.sha256},status:'completed',candidates:[c],gaps:[],rawCandidatesPath:'',createdAt:''};
  service.addMatchRun(run,p.id,p.revision);
  service.reviewCandidates(run.id,[c.id],'accepted',service.project!.revision,'stable');
  assert.equal(candidateRange(service.project!.matchRuns[0].candidates[0]).sourceInUs,4000000);
  assert.deepEqual(unmatchedScope(service.project!,run.id).ranges[0],{aStartUs:0,aEndUs:1000000});
  service.generateDraft(run.id,service.project!.revision);
  let clip=service.project!.clips.find(c=>c.trackId==='video-b')!;
  assert.deepEqual([clip.timelineStartUs,clip.sourceInUs,clip.durationUs],[1000000,4000000,2000000]);
  service.reviewCandidates(run.id,[c.id],'accepted',service.project!.revision,'full');
  service.generateDraft(run.id,service.project!.revision);
  clip=service.project!.clips.find(c=>c.trackId==='video-b')!;
  assert.deepEqual([clip.timelineStartUs,clip.sourceInUs,clip.durationUs],[0,3000000,3000000]);
  const file=path.join(root,'range.bidui');await service.save(file);await service.open(file);
  assert.equal(service.project!.matchRuns[0].candidates[0].adoptedRange,'full');
  assert.equal(service.project!.drafts.length,2);
  service.reviewCandidate(run.id,c.id,'accepted',service.project!.revision,'stable');
  assert.equal(candidateRange(service.project!.matchRuns[0].candidates[0]).aStartUs,1000000);
  // Full preview ranges overlap and sort differently from the stable ranges.
  const neighbour:Candidate={...c,id:'neighbour',aStartUs:500000,aEndUs:1500000,sourceInUs:500000,sourceOutUs:1500000,stableRange:{aStartUs:500000,aEndUs:1000000},mapping:[],reviewState:'pending'};
  service.project!.matchRuns[0].candidates.push(neighbour);
  service.reviewCandidates(run.id,[c.id,neighbour.id],'accepted',service.project!.revision,'stable');
  service.generateDraft(run.id,service.project!.revision);
  assert.deepEqual(service.project!.clips.filter(c=>c.trackId==='video-b').map(c=>[c.timelineStartUs,c.durationUs]),[[500000,500000],[1000000,2000000]]);
  service.reviewCandidates(run.id,[c.id],'accepted',service.project!.revision,'full');
  assert.equal(service.project!.matchRuns[0].candidates.find(c=>c.id===neighbour.id)!.reviewState,'pending');
  const legacy={...c,stableRange:undefined,adoptedRange:undefined};
  assert.equal(candidateRange(legacy,'stable').sourceInUs,3000000);
  const partial={...c,id:'partial',alternativeFor:c.id,aEndUs:1000000,sourceOutUs:4000000,stableRange:undefined,reviewReasons:['alternative_candidate']};
  const groups=candidateGroups({...run,candidates:[c,partial]});
  assert.equal(groups.length,1);assert.equal(groups[0].alternatives[0].aEndUs,1000000);
 }finally{service.dispose()}
});
