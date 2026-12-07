import test from 'node:test';
import assert from 'node:assert/strict';
import {buildFrameIndex,timestampUs,type IndexExecute} from '../src/main/frame-index';

const config={ffprobe:'probe',ffmpeg:'ffmpeg',fastProbe:'index-probe'};
const video={index:0,codec_name:'av1',time_base:'1/15360',nb_frames:'2'};
const cpu=['media_type=video|best_effort_timestamp_time=0.000000|duration_time=0.033333','media_type=video|best_effort_timestamp_time=0.033333|duration_time=0.033333'];
const packets=['stream_index=0|pts=0|duration=512','stream_index=0|pts=512|duration=512'];
const gpu=['[Parsed_showinfo_0] config in time_base: 1/15360, frame_rate: 30/1','[Parsed_showinfo_0] n:0 pts:0 pts_time:0 duration:512 duration_time:0.0333333 fmt:cuda','[Parsed_showinfo_0] n:1 pts:512 pts_time:0.0333333 duration:512 duration_time:0.0333333 fmt:cuda'];
function runner(options:{packets?:string[];gpu?:string[];failGpu?:boolean;failFast?:boolean;cpu?:string[]}={}){
 const calls:{file:string;args:string[]}[]=[];
 const execute:IndexExecute=async(file,args,_max,callbacks)=>{
  calls.push({file,args});
  if(args.includes('-show_packets'))for(const line of options.packets??packets)callbacks?.onLine?.(line);
  else if(args.includes('-hwaccel')){
   if(options.failGpu)throw Error('CUDA unavailable');
   for(const line of options.gpu??gpu)callbacks?.onStderrLine?.(line);
  }else{
   if(file==='index-probe'&&options.failFast){callbacks?.onLine?.(cpu[0]);throw Error('fast decoder failed')}
   for(const line of options.cpu??cpu)callbacks?.onLine?.(line);
  }return '';
 };
 return {execute,calls,run:()=>buildFrameIndex(config,'source',video,33333,execute,()=>{},()=>{})};
}
test('H264 uses metadata decoder; other codecs retain the original CPU options',async()=>{
 const r=runner();let index=await buildFrameIndex(config,'source',{...video,codec_name:'h264'},33333,r.execute,()=>{},()=>{});
 assert.equal(index.route,'h264-metadata');assert.deepEqual(index.pts,[0,33333]);assert.ok(r.calls[0].args.includes('-skip_pred'));
 const h=runner();index=await buildFrameIndex(config,'source',{...video,codec_name:'hevc'},33333,h.execute,()=>{},()=>{});
 assert.equal(index.route,'cpu');assert.equal(h.calls[0].file,'probe');assert.ok(!h.calls[0].args.includes('-skip_pred'));
});
test('missing or failing fast decoder falls back without retaining partial frames',async()=>{
 for(const available of [false,true]){
  const r=runner({failFast:true}),index=await buildFrameIndex({...config,fastProbe:available?'index-probe':null},'source',{...video,codec_name:'h264'},33333,r.execute,()=>{},()=>{});
  assert.equal(index.route,'cpu');assert.deepEqual(index.pts,[0,33333]);assert.equal(r.calls.at(-1)!.file,'probe');
 }
});
test('AV1 NVDEC requires all frame PTS, CUDA format, count and final duration to agree with packets',async()=>{
 const r=runner(),index=await r.run();assert.equal(index.route,'av1-nvdec');assert.deepEqual(index.pts,[0,33333]);assert.equal(r.calls.length,2);
 for(const variant of [gpu.slice(0,2),[gpu[0],gpu[1],gpu[2].replace('pts:512','pts:1024')],gpu.map(x=>x.replace('fmt:cuda','fmt:nv12')),gpu.map(x=>x.replace('duration:512','duration:256')),[]]){
  const bad=runner({gpu:variant}),fallback=await bad.run();assert.equal(fallback.route,'cpu');assert.deepEqual(fallback.pts,[0,33333]);assert.ok(fallback.fallbackReason);
 }
});
test('GPU unavailability discards GPU work and repeats a full CPU scan',async()=>{
 const r=runner({failGpu:true}),index=await r.run();assert.equal(index.route,'cpu');assert.match(index.fallbackReason!,/CUDA unavailable/);assert.deepEqual(index.pts,[0,33333]);
});
test('ambiguous packet PTS bypasses GPU, and missing decoded timestamps still reject import',async()=>{
 for(const p of [['stream_index=0|duration=512',packets[1]],[packets[0],packets[0]]]){
  const r=runner({packets:p});assert.equal((await r.run()).route,'cpu');assert.ok(!r.calls.some(c=>c.args.includes('-hwaccel')));
 }
 const r=runner({packets:['stream_index=0|duration=512'],cpu:['media_type=video|duration_time=0.033333']});
 await assert.rejects(r.run(),/缺失时间戳/);
});
test('CPU rejects duplicate or reversed timestamps instead of normalizing them away',async()=>{
 for(const lines of [[cpu[0],cpu[0]],[cpu[1],cpu[0]]]){
  const r=runner({cpu:lines});await assert.rejects(buildFrameIndex({...config,fastProbe:null},'source',{...video,codec_name:'h264'},33333,r.execute,()=>{},()=>{}),/重复或倒退/);
 }
});
test('integer timestamp rescaling preserves negative origins and rounds exactly',()=>{
 assert.equal(timestampUs('-90000','1/90000'),-1000000);assert.equal(timestampUs('512','1/15360'),33333);
 assert.equal(timestampUs('-1','1/2000000'),0);assert.equal(timestampUs('1','1/2000000'),1);
 assert.throws(()=>timestampUs('NOPTS','1/90000'),/缺失时间戳/);
});
