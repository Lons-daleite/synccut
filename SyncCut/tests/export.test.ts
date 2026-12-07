import test from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs/promises';import path from 'node:path';
import {ExportService} from '../src/main/export-service';import {buildExportPlan,sample} from '../src/main/export-plan';import {execute} from '../src/main/media';import {parseProject} from '../src/main/storage';import {candidateGroups,compactAccepted} from '../src/shared/candidates';import {applyTimeline} from '../src/shared/timeline';
import {exportAudioTracks} from '../src/shared/export';
const bin='../runtime/ffmpeg',root=path.resolve('evidence/m4/export-'+Date.now());
async function fixture(){const info=JSON.parse(await fs.readFile('evidence/m2/desktop-latest.json','utf8'));return parseProject(await fs.readFile(info.checks.find((x:any)=>x.file).file,'utf8'))}
const settings={container:'mp4',codec:'h264',quality:'high'} as const;
function band(pcm:Buffer,seconds:number,hz:number){let real=0,imag=0;const start=Math.round(seconds*48000),count=8192;for(let i=0;i<count;i++){const v=pcm.readFloatLE((start+i)*8),angle=2*Math.PI*hz*i/48000;real+=v*Math.cos(angle);imag+=v*Math.sin(angle)}return 2*Math.hypot(real,imag)/count}
test('M4 sample plan, candidate grouping and track gain semantics',async()=>{
 const p=await fixture(),run=p.matchRuns[0],before=JSON.stringify(run),groups=candidateGroups(run);assert.ok(groups.length<run.candidates.length);assert.equal(JSON.stringify(run),before);
 const c=structuredClone(run.candidates.find(c=>c.eligibleForDraft)!);const next={...c,id:'next',aStartUs:c.aEndUs,aEndUs:c.aEndUs+1000000,sourceInUs:c.sourceOutUs,sourceOutUs:c.sourceOutUs+1000000};assert.equal(compactAccepted([c,next]).length,1);assert.equal(compactAccepted([c,{...next,sourceInUs:next.sourceInUs+10000}]).length,2);
 const changed=applyTimeline(p,{kind:'trackGain',trackId:'audio-a',gain:.5});assert.equal(changed.tracks.find(t=>t.id==='audio-a')!.gain,.5);assert.equal(p.tracks.find(t=>t.id==='audio-a')!.gain,1);
 const plan=buildExportPlan(changed,settings);assert.equal(plan.totalSamples,312000);assert.equal(plan.audio[0].gain,.5);assert.match(plan.filter,/normalize=0/);assert.equal(sample(33333),1600);
 const offset=structuredClone(changed);offset.assets.find(a=>a.id===offset.referenceAssetId)!.audioStartUs=1000000;const shifted=buildExportPlan(offset,settings);assert.equal(shifted.audio[0].sourceSample,-48000);assert.match(shifted.filter,/adelay=48000S/);
});
test('Export audio summary includes imported audio and shows effective gain for muted and mixed clips',async()=>{
 const p=await fixture(),a=p.tracks.find(t=>t.id==='audio-a')!,b=p.tracks.find(t=>t.id==='audio-b')!;
 const aClip=p.clips.find(c=>c.trackId===a.id)!,bClips=p.clips.filter(c=>c.trackId===b.id);
 a.gain=.41;a.muted=true;b.gain=1.8;
 bClips[0].muted=true;bClips[1].gain=.5;
 const asset={...p.assets.find(a=>a.id===p.referenceAssetId)!,id:'summary-music-asset',role:'music' as const,videoStreamIndex:null};
 const music={...aClip,id:'summary-music-clip',trackId:'audio-music',sourceAssetId:asset.id,linkGroupId:null,gain:.65};
 p.assets.push(asset);p.clips.push(music);
 p.tracks.splice(p.tracks.indexOf(b),0,{id:music.trackId,kind:'audio',role:'music',muted:false,locked:false,gain:1,clipIds:[music.id]});
 p.tracks.push({id:'empty-b-audio',kind:'audio',role:'B',muted:false,locked:false,gain:1,clipIds:[]});
 assert.deepEqual(exportAudioTracks(p),[
  {id:'audio-a',name:'A 原音',muted:true,minGain:0,maxGain:0},
  {id:'audio-b',name:'B 原音',muted:false,minGain:0,maxGain:1.8},
  {id:'audio-music',name:'导入音频',muted:false,minGain:.65,maxGain:.65},
 ]);
 p.tracks.pop();
 const plan=buildExportPlan(p,settings).audio;
 assert.equal(plan.some(c=>c.clipId===aClip.id||c.clipId===bClips[0].id),false);
 assert.equal(plan.find(c=>c.clipId===bClips[1].id)?.gain,.9);
 assert.equal(plan.find(c=>c.clipId===music.id)?.gain,.65);
});
test('M4 real FFmpeg export: A frames, three B audio sources, gain, gap, snapshot, cancellation and failure',{timeout:180000},async()=>{
 await fs.mkdir(root,{recursive:true});const p=await fixture();p.tracks.find(t=>t.id==='audio-a')!.gain=.5;p.tracks.find(t=>t.id==='audio-b')!.gain=.25;
 const service=new ExportService({root:path.join(root,'jobs'),ffmpeg:path.join(bin,'ffmpeg.exe'),ffprobe:path.join(bin,'ffprobe.exe')},()=>{}),output=path.join(root,'mixed.mp4');await service.start(p,output,settings);p.tracks.find(t=>t.id==='audio-a')!.gain=0;await service.settled();assert.equal(service.task!.status,'completed',service.task!.message);assert.equal(service.task!.gains.a,.5);assert.equal(service.task!.audioTracks.find(t=>t.id==='audio-a')?.maxGain,.5);
 const pcmFile=path.join(root,'mixed.f32');await execute(path.join(bin,'ffmpeg.exe'),['-v','error','-i',output,'-map','0:a:0','-c:a','pcm_f32le','-ar','48000','-ac','2','-f','f32le',pcmFile]);const pcm=await fs.readFile(pcmFile);
 const spectra=[.4,2.1,2.7,4.7].map(t=>({t,a220:band(pcm,t,220),b440:band(pcm,t,440),b660:band(pcm,t,660),b880:band(pcm,t,880)}));
 assert.ok(spectra[0].a220>.02&&spectra[0].b880>.01,JSON.stringify(spectra));assert.ok(spectra[0].a220>spectra[0].b880*1.5,JSON.stringify(spectra));assert.ok(spectra[1].b880<.001&&spectra[1].b440<.001&&spectra[1].b660<.001);assert.ok(spectra[2].b440>.01);assert.ok(spectra[3].b660>.01);
 const original=p.assets.find(a=>a.id===p.referenceAssetId)!;const rawA=path.join(root,'a.rgb'),rawOut=path.join(root,'out.rgb');for(const [file,dest] of [[original.path,rawA],[output,rawOut]])await execute(path.join(bin,'ffmpeg.exe'),['-v','error','-i',file,'-map','0:v:0','-vf','scale=32:18','-pix_fmt','rgb24','-f','rawvideo',dest]);const pixels=await fs.readFile(rawA),encoded=await fs.readFile(rawOut);assert.equal(encoded.length,pixels.length);let error=0;for(let i=0;i<pixels.length;i++)error+=Math.abs(pixels[i]-encoded[i]);const mae=error/pixels.length;assert.ok(mae<5,String(mae));
 const totalSamples=buildExportPlan(p,settings).totalSamples,decodedSamples=pcm.length/8;assert.ok(decodedSamples>=totalSamples&&decodedSamples-totalSamples<=1024);
 // Failure and cancellation must preserve the already-existing destination.
 const prior=path.join(root,'keep.mp4');await fs.writeFile(prior,'prior-output');const damaged=structuredClone(p);damaged.assets.find(a=>a.id===damaged.referenceAssetId)!.fingerprint.sha256='0'.repeat(64);await service.start(damaged,prior,settings,true);await service.settled();assert.equal(service.task!.status,'failed');assert.equal(await fs.readFile(prior,'utf8'),'prior-output');await assert.rejects(()=>service.start(p,original.path,settings,true),/源素材/);
 let cancelRequested=false,cancelPid:number|undefined;const cancel=new ExportService({root:path.join(root,'cancel-jobs'),ffmpeg:path.join(bin,'ffmpeg.exe'),ffprobe:path.join(bin,'ffprobe.exe')},t=>{if(t.status==='running'&&t.progress>0&&!cancelRequested){cancelRequested=true;cancelPid=(cancel as any).child?.pid;void cancel.cancel()}});await cancel.start(p,prior,settings,true);await cancel.settled();assert.equal(cancel.task!.status,'cancelled');assert.ok(cancelPid);assert.equal(await fs.readFile(prior,'utf8'),'prior-output');assert.equal((await fs.readdir(root)).filter(x=>x.includes('.partial.')).length,0);
 const silent=structuredClone(p);silent.tracks.filter(t=>t.kind==='audio').forEach(t=>t.muted=true);const silence=path.join(root,'silent.mkv');await service.start(silent,silence,{container:'mkv',codec:'h265',quality:'standard'});await service.settled();assert.equal(service.task!.status,'completed',service.task!.message);const silencePCM=path.join(root,'silent.f32');await execute(path.join(bin,'ffmpeg.exe'),['-v','error','-i',silence,'-map','0:a:0','-f','f32le',silencePCM]);const data=await fs.readFile(silencePCM);let max=0;for(let i=0;i<data.length;i+=4)max=Math.max(max,Math.abs(data.readFloatLE(i)));assert.equal(max,0);
 await fs.writeFile(path.join(root,'acceptance.json'),JSON.stringify({success:true,scope:'Real FFmpeg output, synthetic original media; no user footage accuracy claim',spectra,mae,videoFrames:encoded.length/(32*18*3),plannedSamples:totalSamples,decodedSamples,aacTailPaddingSamples:decodedSamples-totalSamples,snapshotPreserved:true,cancelPid,oldOutputPreserved:true,silentH265Mkv:true},null,2));await fs.writeFile('evidence/m4/export-latest.json',JSON.stringify({directory:root,success:true}));
});
