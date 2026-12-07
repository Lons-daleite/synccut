import type {MediaAsset} from '../shared/model';
import type {MediaConfig} from './media';

type BackgroundConfig = Omit<MediaConfig,'layout'> & {layout?: {root:string;dataRoot:string}};
export type MediaJob =
 | {kind:'extract';file:string;args:string[]}
 | {kind:'waveform'|'reindex';config:BackgroundConfig;asset:MediaAsset};
export type MediaMessage = {id:number;job:MediaJob}|{shutdown:true};
export type MediaReply = {ready:true}|{id:number;value?:string;error?:string};
export type RunMediaJob = (job:MediaJob)=>Promise<string|undefined>;
