import type {Project} from '../shared/model';
import {exportBlockReason,exportInputs,type ExportSettings} from '../shared/export';
import {sourceTime,validateTimeline} from '../shared/timeline';
import {clipRate} from '../shared/clip-timing';
export const sampleRate=48000;
export const sample=(us:number)=>Math.round(us*sampleRate/1000000);
export function buildExportPlan(p:Project,settings:ExportSettings,copyVideo=false){
 validateTimeline(p);
 const input=exportInputs(p),blocked=exportBlockReason(input);
 if(blocked)throw Error(blocked);
 const {reference:a,assets,audio:clips,segments,durationUs}=input;
 if(!a)throw Error('请先导入 A。');
 const sources=new Map(assets.map(asset=>[asset.id,asset]));
 const copyEligible=segments.length===1&&segments[0].clip?.sourceAssetId===a.id&&segments[0].clip.sourceInUs===0&&clipRate(segments[0].clip)===1&&durationUs===a.durationUs;copyVideo=copyVideo&&copyEligible;
 const totalSamples=sample(durationUs),graph:string[]=[];
 if(!copyVideo){
  const width=Math.ceil(a.width/2)*2,height=Math.ceil(a.height/2)*2,rate=a.fpsNum+'/'+a.fpsDen;
  const frameAt=(us:number)=>us===durationUs?Math.max(1,Math.round(us*a.fpsNum/(1000000*a.fpsDen))):Math.round(us*a.fpsNum/(1000000*a.fpsDen));
  const renderSegments=segments.filter(segment=>frameAt(segment.end)>frameAt(segment.start));
  for(const asset of assets){const uses=renderSegments.map((s,i)=>({s,i})).filter(x=>x.s.clip?.sourceAssetId===asset.id);if(uses.length)graph.push(`[${assets.indexOf(asset)}:${asset.videoStreamIndex}]${uses.length>1?'split='+uses.length:'null'}${uses.map(x=>'[picture'+x.i+']').join('')}`)}
  renderSegments.forEach((s,i)=>{const frames=frameAt(s.end)-frameAt(s.start),duration=frames*a.fpsDen/a.fpsNum;
   if(s.clip){
    const start=sourceTime(s.clip,s.start)/1e6,playbackRate=clipRate(s.clip);
    const scale=`scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
    // Keep the frame already on screen at a fractional source in-point.
    const picture=playbackRate===1
     ?`trim=start=${start}:duration=${duration},setpts=PTS-STARTPTS,${scale},fps=${rate}`
     :`trim=end=${sourceTime(s.clip,s.end)/1e6},settb=AVTB,setpts=(PTS-${start}/TB)/${playbackRate},fps=fps=${rate}:start_time=0:round=up,${scale}`;
    graph.push(`[picture${i}]setpts=PTS-STARTPTS,${picture},tpad=stop_mode=clone:stop_duration=${duration},trim=end_frame=${frames},setpts=N/(${rate}*TB),format=yuv420p[scene${i}]`);
   }
   else graph.push(`color=c=black:s=${width}x${height}:r=${rate}:d=${duration},setsar=1[scene${i}]`);
  });
  graph.push(renderSegments.map((_,i)=>'[scene'+i+']').join('')+`concat=n=${renderSegments.length}:v=1:a=0[vout]`);
 }
 graph.push(`anullsrc=r=${sampleRate}:cl=stereo,atrim=end_sample=${totalSamples}[silence]`);
 const audio=clips.map(({clip:c,gain},i)=>{const asset=sources.get(c.sourceAssetId)!;
  const startSample=sample(c.timelineStartUs),endSample=sample(c.timelineStartUs+c.durationUs),sourceSample=sample(c.sourceInUs+asset.sourceStartUs-(asset.audioStartUs??asset.sourceStartUs));
  return {clipId:c.id,sourceAssetId:c.sourceAssetId,startSample,endSample,sourceSample,samples:endSample-startSample,rate:clipRate(c),gain,label:`mix${i}`,input:`branch${i}`};
 });
 for(let i=0;i<assets.length;i++){
  const branches=audio.filter(c=>c.sourceAssetId===assets[i].id);if(!branches.length)continue;
  const prefix=`[${i}:${assets[i].audioStreamIndex}]aresample=${sampleRate}:async=0,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS`;
  graph.push(branches.length===1?`${prefix}[${branches[0].input}]`:`${prefix},asplit=${branches.length}${branches.map(b=>`[${b.input}]`).join('')}`);
 }
 for(const c of audio){
  const missing=Math.max(0,-c.sourceSample),leading=Math.round(missing/c.rate),read=Math.max(0,Math.round(c.samples*c.rate)-missing),start=Math.max(0,c.sourceSample);
  if(!read){graph.push(`[${c.input}]anullsink`);graph.push(`anullsrc=r=${sampleRate}:cl=stereo,atrim=end_sample=${c.samples},adelay=${c.startSample}S:all=1[${c.label}]`);continue}
  const tempo=c.rate===1?'':`atempo=${c.rate},`;
  graph.push(`[${c.input}]atrim=start_sample=${start}:end_sample=${start+read},asetpts=PTS-STARTPTS,${tempo}volume=${c.gain},adelay=${leading}S:all=1,apad=whole_len=${c.samples},atrim=end_sample=${c.samples},adelay=${c.startSample}S:all=1[${c.label}]`);
 }
 graph.push(`[silence]${audio.map(c=>`[${c.label}]`).join('')}amix=inputs=${audio.length+1}:duration=longest:dropout_transition=0:normalize=0,atrim=end_sample=${totalSamples},asetpts=PTS-STARTPTS[aout]`);
 return {assets,a,audio,durationUs,copyEligible,totalSamples,sampleRate,filter:graph.join(';\n'),settings};
}
