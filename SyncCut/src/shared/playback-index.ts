import type {Clip,Project} from './model';
// Timeline edits disallow overlaps within a track. Build once per project edit,
// then use a binary search instead of scanning every clip on each media tick.
export class PlaybackIndex {
 readonly assets;readonly tracks;readonly clips=new Map<string,Clip[]>();
 constructor(p:Project){this.assets=new Map(p.assets.map(a=>[a.id,a]));this.tracks=new Map(p.tracks.map(t=>[t.id,t]));for(const c of p.clips){const list=this.clips.get(c.trackId)??[];list.push(c);this.clips.set(c.trackId,list)}for(const list of this.clips.values())list.sort((a,b)=>a.timelineStartUs-b.timelineStartUs)}
 private upper(list:Clip[],t:number){let lo=0,hi=list.length;while(lo<hi){const mid=(lo+hi)>>>1;if(list[mid].timelineStartUs<=t)lo=mid+1;else hi=mid}return lo}
 at(track:string,t:number){const list=this.clips.get(track);if(!list)return;const c=list[this.upper(list,t)-1];return c&&t<c.timelineStartUs+c.durationUs?c:undefined}
 next(track:string,t:number){const list=this.clips.get(track);return list?.[this.upper(list,t)]}
}
