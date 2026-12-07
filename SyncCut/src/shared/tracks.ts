import type {Project,Clip} from './model';
export const bTracks=(p:Project)=>p.tracks.filter(t=>t.role==='B');
export const bClips=(p:Project)=>p.clips.filter(c=>p.tracks.some(t=>t.id===c.trackId&&t.role==='B'));
export function addBPair(p:Project,uid:()=>string){
 const n=p.tracks.filter(t=>t.role==='B'&&t.kind==='video').length+1,pairId=uid();
 const tracks=(['video','audio'] as const).map(kind=>({id:kind+'-'+pairId,kind,role:'B' as const,pairId,name:'B'+n,muted:kind==='audio',locked:false,gain:1,clipIds:[] as string[]}));
 p.tracks.push(...tracks);return tracks;
}
export function freeBPair(p:Project,clips:Clip[],start:number,end:number,uid:()=>string){
 const pair=p.tracks.filter(t=>t.role==='B'&&t.kind==='video').map(v=>[v,p.tracks.find(a=>a.role==='B'&&a.kind==='audio'&&(v.pairId?a.pairId===v.pairId:a.id==='audio-b'))!]).find(pair=>pair[1]&&!pair.some(t=>clips.some(c=>c.trackId===t.id&&c.timelineStartUs<end&&start<c.timelineStartUs+c.durationUs)));
 return pair??addBPair(p,uid);
}
