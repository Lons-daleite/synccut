import {z} from 'zod';
import {compositionDuration,compositionSegments,exportAudioGain} from './composition';
import type {Project} from './model';
export const exportSettingsSchema=z.object({container:z.enum(['mp4','mkv']),codec:z.enum(['h264','h265']),quality:z.enum(['standard','high']),videoMode:z.enum(['auto','nvenc','cpu']).optional()});
export type ExportSettings=z.infer<typeof exportSettingsSchema>;
export interface ExportAudioTrack {id:string;name:string;muted:boolean;minGain:number;maxGain:number}
export interface ExportTask {id:string;projectId:string;projectName:string;revision:number;status:'preparing'|'running'|'cancelling'|'completed'|'failed'|'cancelled';progress:number;message:string;outputPath:string;logPath:string;snapshotHash:string;settings:ExportSettings;videoMode?:'copy'|'nvenc'|'cpu';encoder?:string;durationUs:number;audioClips:number;gains:{a:number;b:number};audioTracks:ExportAudioTrack[];error?:string;cacheCleaning?:boolean;cacheResult?:string}
export function exporting(task?:ExportTask|null){return !!task&&['preparing','running','cancelling'].includes(task.status)}

export function exportInputs(project:Project){
 const tracks=new Map(project.tracks.map(track=>[track.id,track]));
 const sources=new Map(project.assets.map(asset=>[asset.id,asset]));
 const reference=sources.get(project.referenceAssetId??'');
 const audio=project.clips.flatMap(clip=>{
  const track=tracks.get(clip.trackId),asset=sources.get(clip.sourceAssetId);
  const gain=track&&asset?exportAudioGain(track,clip,asset):0;
  return gain>0?[{clip,gain}]:[];
 });
 const durationUs=compositionDuration(project),segments=compositionSegments(project);
 const ids=new Set(reference?[reference.id]:[]);
 for(const {clip} of audio)ids.add(clip.sourceAssetId);
 for(const {clip} of segments)if(clip)ids.add(clip.sourceAssetId);
 const assets=[...ids].map(id=>sources.get(id)!);
 return {reference,assets,audio,durationUs,segments};
}

export function exportBlockReason(input:ReturnType<typeof exportInputs>){
 if(!input.reference)return '请先导入 A 参考视频。';
 if(!input.durationUs)return '时间线上没有可导出的片段。';
 const unavailable=input.assets.filter(asset=>asset.status!=='online');
 return unavailable.length?unavailable.map(asset=>`${asset.role==='music'?'导入音频 ':''}「${asset.name}」${asset.status==='offline'?'已离线':'内容已变化'}`).join('，')+'。请返回工作台重新关联。':null;
}

export function exportAudioTracks(project:Project):ExportAudioTrack[]{
 const order={A:0,B:1,music:2};
 const assets=new Map(project.assets.map(asset=>[asset.id,asset]));
 const tracks=new Map(project.tracks.filter(track=>track.kind==='audio').map(track=>[track.id,track]));
 const levels=new Map<string,{minGain:number;maxGain:number}>();
 for(const clip of project.clips){
  const track=tracks.get(clip.trackId),asset=assets.get(clip.sourceAssetId);
  if(!track||!asset||asset.audioStreamIndex===null)continue;
  const gain=exportAudioGain(track,clip,asset),level=levels.get(track.id);
  if(level){level.minGain=Math.min(level.minGain,gain);level.maxGain=Math.max(level.maxGain,gain)}
  else levels.set(track.id,{minGain:gain,maxGain:gain});
 }
 return [...tracks.values()].sort((left,right)=>order[left.role]-order[right.role]).flatMap(track=>{
  const level=levels.get(track.id);
  if(!level)return [];
  const name=track.role==='music'?'导入音频':`${track.name??track.role} 原音`;
  return [{id:track.id,name,muted:track.muted,...level}];
 });
}
