import {z} from 'zod';

export const minPlaybackRate=0.5,maxPlaybackRate=2;
export const playbackRateSchema=z.number().min(minPlaybackRate).max(maxPlaybackRate);
type Rate={playbackRate?:number};

export function clipRate(clip:Rate){return clip.playbackRate??1}

export function sourceDuration(clip:Rate&{durationUs:number}){
 return Math.round(clip.durationUs*clipRate(clip));
}

export function maxTimelineDuration(clip:Rate,sourceUs:number){
 const rate=clipRate(clip),whole=Math.floor(sourceUs/rate);
 return Math.round((whole+1)*rate)<=sourceUs?whole+1:whole;
}
