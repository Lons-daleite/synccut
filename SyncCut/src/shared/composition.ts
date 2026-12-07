import type {Project,Clip,MediaAsset} from './model';

export function exportAudioGain(track:Project['tracks'][number],clip:Clip,asset:MediaAsset){
 return track.kind==='audio'&&!track.muted&&!clip.muted&&asset.audioStreamIndex!==null?track.gain*clip.gain:0;
}

export function outputClips(project:Project){
 const tracks=new Map(project.tracks.map(track=>[track.id,track]));
 const assets=new Map(project.assets.map(asset=>[asset.id,asset]));
 return project.clips.filter(clip=>{
  const track=tracks.get(clip.trackId)!,asset=assets.get(clip.sourceAssetId)!;
  return track.kind==='video'||exportAudioGain(track,clip,asset)>0;
 });
}

export function compositionDuration(project:Project){
 return outputClips(project).reduce((end,clip)=>Math.max(end,clip.timelineStartUs+clip.durationUs),0);
}

export function musicInsertion(clips:Project['clips'],startUs:number,sourceDurationUs:number,referenceDurationUs:number){
 const durationUs=Math.min(sourceDurationUs,Math.max(0,referenceDurationUs-startUs));
 const conflicts=durationUs>0?clips.filter(clip=>clip.trackId==='audio-music'&&clip.timelineStartUs<startUs+durationUs&&startUs<clip.timelineStartUs+clip.durationUs):[];
 return {durationUs,trimmedUs:sourceDurationUs-durationUs,conflicts};
}

export function compositionVideo(project:Project,us:number):Clip|undefined{
 const tracks=project.tracks.filter(track=>track.kind==='video')
  .sort((a,b)=>Number(b.role==='A')-Number(a.role==='A'));
 for(const track of tracks){
  const clip=project.clips.find(clip=>clip.trackId===track.id&&clip.timelineStartUs<=us&&us<clip.timelineStartUs+clip.durationUs);
  if(clip)return clip;
 }
}

export function compositionSegments(project:Project){
 const duration=compositionDuration(project);
 const videoTracks=new Set(project.tracks.filter(track=>track.kind==='video').map(track=>track.id));
 const boundaries=project.clips.filter(clip=>videoTracks.has(clip.trackId))
  .flatMap(clip=>[clip.timelineStartUs,clip.timelineStartUs+clip.durationUs]);
 const edges=[...new Set([0,duration,...boundaries])].sort((a,b)=>a-b);
 const result:{start:number;end:number;clip:Clip|undefined}[]=[];
 for(let i=0;i<edges.length-1;i++){
  const start=edges[i],end=edges[i+1],clip=compositionVideo(project,start),previous=result.at(-1);
  if(end<=start)continue;
  // Hidden B cuts must preserve a continuous A stream-copy opportunity.
  if(previous&&previous.clip?.id===clip?.id)previous.end=end;
  else result.push({start,end,clip});
 }
 return result;
}
