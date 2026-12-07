import {z} from 'zod';
import {regionSearchSchema,type RegionSearch} from './regions';
import {matchRunSchema,matchSettingsSchema,type MatchTask,type MatchSettings} from './match';
import {editSchema,type TimelineEdit} from './timeline';
import {exportSettingsSchema,type ExportSettings,type ExportTask} from './export';
import {playbackRateSchema,sourceDuration} from './clip-timing';

const us=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const id=z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const fingerprint=z.object({size:us,mtimeMs:z.number().nonnegative(),quickHash:z.string().length(64),sha256:z.string().length(64)});
export const assetSchema=z.object({
 id,role:z.enum(['A','B','music']),path:z.string().min(1),relativePath:z.string().optional(),name:z.string(),note:z.string().max(2000),enabled:z.boolean(),
 fingerprint,durationUs:us,sourceStartUs:z.number().int(),videoStreamIndex:z.number().int().nonnegative().nullable(),audioStreamIndex:z.number().int().nonnegative().nullable(),
 fpsNum:z.number().int().positive(),fpsDen:z.number().int().positive(),width:z.number().int().positive(),height:z.number().int().positive(),
 sampleRate:z.number().int().positive().nullable(),audioStartUs:z.number().int().nullable(),rotation:z.number(),colorSpace:z.string().nullable(),
 frameCount:z.number().int().positive(),variableFrameRate:z.boolean(),ptsIndexRef:z.string(),thumbnailRef:z.string().nullable(),
 status:z.enum(['online','offline','changed'])
});
export const clipSchema=z.object({id,trackId:id,sourceAssetId:id,groupId:id.nullable(),candidateId:id.nullable().optional(),linkGroupId:id.nullable(),timelineStartUs:us,sourceInUs:us,durationUs:us,playbackRate:playbackRateSchema.optional(),gain:z.number().min(0).max(8),muted:z.boolean().optional(),note:z.string(),propertyBounds:z.object({minUs:us,maxUs:us}).refine(v=>v.maxUs>v.minUs).optional()});
export const trackSchema=z.object({id,kind:z.enum(['video','audio']),role:z.enum(['A','B','music']),muted:z.boolean(),locked:z.boolean(),gain:z.number().min(0).max(8),clipIds:z.array(id),name:z.string().max(60).optional(),pairId:id.optional()});
export const projectSchema=z.object({
 schemaVersion:z.literal(3),id,name:z.string().trim().min(1).max(120),referenceAssetId:id.nullable(),sourceAssetIds:z.array(id),
 assets:z.array(assetSchema),timelineRevision:us,revision:us,createdAt:z.string().datetime(),updatedAt:z.string().datetime(),
 tracks:z.array(trackSchema),clips:z.array(clipSchema),matchRuns:z.array(matchRunSchema).default([]),activeDraftId:id.nullable().default(null),drafts:z.array(z.object({id,name:z.string(),runId:id,clips:z.array(clipSchema),tracks:z.array(trackSchema).optional()})).default([])
}).superRefine((p,ctx)=>{
 const fail=(message:string)=>ctx.addIssue({code:'custom',message});
 const assets=new Map(p.assets.map(a=>[a.id,a]));
 if(assets.size!==p.assets.length)fail('素材 ID 重复');
 for(const asset of p.assets)if(asset.role==='music'?(asset.videoStreamIndex!==null||asset.audioStreamIndex===null):asset.videoStreamIndex===null)fail('素材流类型无效');
 if(p.tracks.some(t=>t.role==='music'&&(t.id!=='audio-music'||t.kind!=='audio'))||p.tracks.some(t=>t.id==='audio-music'&&t.role!=='music'))fail('音乐轨无效');
 const refs=p.assets.filter(a=>a.role==='A');
 if(p.referenceAssetId===null ? refs.length!==0 : refs.length!==1||refs[0].id!==p.referenceAssetId)fail('A 引用不一致');
 const sourceIds=p.assets.filter(a=>a.role==='B').map(a=>a.id);
 if(new Set(p.sourceAssetIds).size!==p.sourceAssetIds.length||sourceIds.length!==p.sourceAssetIds.length||sourceIds.some(x=>!p.sourceAssetIds.includes(x)))fail('B 引用不一致');
 if(new Set(p.clips.map(c=>c.id)).size!==p.clips.length)fail('片段 ID 重复');
 if(new Set(p.tracks.map(t=>t.id)).size!==p.tracks.length||!['video-a','audio-a','video-b','audio-b'].every(id=>p.tracks.some(t=>t.id===id&&t.kind===(id.startsWith('video')?'video':'audio')&&t.role===(id.endsWith('a')?'A':'B')))||p.tracks.filter(t=>t.role==='A').length!==2)fail('基础轨道不完整');
 const runIds=new Set(p.matchRuns.map(r=>r.id));if(runIds.size!==p.matchRuns.length)fail('匹配报告 ID 重复');
 for(const run of p.matchRuns){if(run.projectId!==p.id)fail('匹配报告项目引用无效');if(new Set(run.candidates.map(c=>c.id)).size!==run.candidates.length)fail('候选 ID 重复');for(const c of run.candidates)if(c.regionId&&!run.region?.regions.some(r=>r.id===c.regionId)||c.matchRunId!==run.id||assets.get(c.sourceAssetId)?.role!=='B')fail('候选来源引用无效')}
 if(new Set(p.drafts.map(d=>d.id)).size!==p.drafts.length||p.activeDraftId&&!p.drafts.some(d=>d.id===p.activeDraftId))fail('草稿版本引用无效');
 for(const d of p.drafts){if(!runIds.has(d.runId))fail('草稿报告引用无效');for(const c of d.clips)if(!(d.tracks??p.tracks).some(t=>t.id===c.trackId&&t.role==='B')||assets.get(c.sourceAssetId)?.role!=='B')fail('草稿片段引用无效')}
 const ref=p.referenceAssetId?assets.get(p.referenceAssetId):null;
 for(const clip of p.clips){const asset=assets.get(clip.sourceAssetId),track=p.tracks.find(t=>t.id===clip.trackId);
  if(!asset||!track||track.role!==asset.role||!track.clipIds.includes(clip.id))fail('片段来源或轨道引用无效');
  if(asset?.role==='music'&&(!ref||clip.timelineStartUs+clip.durationUs>ref.durationUs))fail('音乐片段超出参考视频');
  if(asset&&clip.sourceInUs+sourceDuration(clip)>asset.durationUs)fail('片段越过源媒体边界');

 }
 for(const track of p.tracks){
  if(new Set(track.clipIds).size!==track.clipIds.length||track.clipIds.some(cid=>!p.clips.some(c=>c.id===cid&&c.trackId===track.id)))fail('轨道片段引用无效');
 }

});
export type MediaAsset=z.infer<typeof assetSchema>;
export type Project=z.infer<typeof projectSchema>;
export type Clip=z.infer<typeof clipSchema>;
export interface RecoveryChoice {id:string;name:string;updatedAt:string;savedPath:string|null;revision:number}
export interface ViewState {project:Project|null;filePath:string|null;dirty:boolean;recoveryAt:string|null;recoveries:RecoveryChoice[];busy:string|null;notice:string|null;transientNoticeId?:number;matchTask?:MatchTask|null;exportTask?:ExportTask|null;backgroundExportTask?:Pick<ExportTask,'projectId'|'projectName'>|null;canUndo?:boolean;canRedo?:boolean}
export type Result<T>={ok:true;value:T}|{ok:false;message:string};
export type Command=
 |{type:'exportStart';settings:ExportSettings;clearProjectCache?:boolean}|{type:'exportCancel'}|{type:'exportReveal'}|{type:'exportLog'}
 |{type:'timeline';edit:TimelineEdit;expectedRevision:number}|{type:'undo'|'redo';expectedRevision:number}
 |{type:'reviewCandidates';runId:string;candidateIds:string[];decision:'accepted'|'rejected'|'pending';range?:'stable'|'full';expectedRevision:number}
 |{type:'regionStart';expectedRevision:number;region:RegionSearch;unmatchedOnly?:boolean;baseRunId?:string}
 |{type:'matchStart';expectedRevision:number;settings?:MatchSettings;unmatchedOnly?:boolean;baseRunId?:string}|{type:'matchCancel'}|{type:'matchResume'}|{type:'reviewCandidate';runId:string;candidateId:string;decision:'accepted'|'rejected'|'pending';range?:'stable'|'full';expectedRevision:number}|{type:'generateDraft';runId:string;expectedRevision:number}|{type:'switchDraft';draftId:string;expectedRevision:number}
 |{type:'importMusic';path:string;startUs:number;expectedRevision:number}
 |{type:'new';name:string}
 |{type:'open'}|{type:'save';as?:boolean}|{type:'import';role:'A'|'B';expectedRevision:number}
 |{type:'note';assetId:string;note:string;expectedRevision:number}
 |{type:'enabled';assetId:string;enabled:boolean;expectedRevision:number}
 |{type:'remove';assetId:string;expectedRevision:number}
 |{type:'relink';assetId:string;expectedRevision:number}
 |{type:'recover';id:string}|{type:'discardRecovery';id:string}|{type:'recheck'};
export interface DesktopApi {
 readUpdate():Promise<Result<import('./view-update').ViewUpdate>>;
 commandUpdate(command:Command):Promise<Result<import('./view-update').ViewUpdate>>;
 settings(request:import('./settings').SettingsRequest):Promise<Result<import('./settings').SettingsReply>>;
 subscribeCacheProgress(fn:(progress:import('./settings').CacheProgress)=>void):()=>void;
 state():Promise<Result<ViewState>>;command(command:Command):Promise<Result<ViewState>>;
 pickMusic():Promise<Result<{path:string;durationUs:number}|null>>;
 frames(assetId:string):Promise<Result<number[]>>;
 subscribe(fn:(state:ViewState)=>void):()=>void;
 subscribeUpdate(fn:(state:import('./view-update').ViewUpdate)=>void):()=>void;
 flushOnClose(fn:()=>Promise<unknown>):()=>void;
}
export const commandSchema=z.discriminatedUnion('type',[
 z.object({type:z.literal('exportStart'),settings:exportSettingsSchema,clearProjectCache:z.boolean().optional()}),z.object({type:z.literal('exportCancel')}),z.object({type:z.literal('exportReveal')}),z.object({type:z.literal('exportLog')}),
 z.object({type:z.literal('reviewCandidates'),runId:id,candidateIds:z.array(id).min(1).max(10000),decision:z.enum(['accepted','rejected','pending']),range:z.enum(['stable','full']).optional(),expectedRevision:us}),
 z.object({type:z.literal('timeline'),edit:editSchema,expectedRevision:us}),z.object({type:z.literal('undo'),expectedRevision:us}),z.object({type:z.literal('redo'),expectedRevision:us}),
 z.object({type:z.literal('regionStart'),expectedRevision:us,region:regionSearchSchema,unmatchedOnly:z.boolean().optional(),baseRunId:id.optional()}),
 z.object({type:z.literal('matchStart'),expectedRevision:us,settings:matchSettingsSchema.optional(),unmatchedOnly:z.boolean().optional(),baseRunId:id.optional()}),z.object({type:z.literal('matchCancel')}),z.object({type:z.literal('matchResume')}),
 z.object({type:z.literal('reviewCandidate'),runId:id,candidateId:id,decision:z.enum(['accepted','rejected','pending']),range:z.enum(['stable','full']).optional(),expectedRevision:us}),z.object({type:z.literal('generateDraft'),runId:id,expectedRevision:us}),z.object({type:z.literal('switchDraft'),draftId:id,expectedRevision:us}),
 z.object({type:z.literal('new'),name:z.string().trim().min(1).max(120)}),z.object({type:z.literal('open')}),z.object({type:z.literal('save'),as:z.boolean().optional()}),
 z.object({type:z.literal('importMusic'),path:z.string().min(1),startUs:us,expectedRevision:us}),
 z.object({type:z.literal('import'),role:z.enum(['A','B']),expectedRevision:us}),
 z.object({type:z.literal('note'),assetId:id,note:z.string().max(2000),expectedRevision:us}),
 z.object({type:z.literal('enabled'),assetId:id,enabled:z.boolean(),expectedRevision:us}),
 z.object({type:z.literal('remove'),assetId:id,expectedRevision:us}),z.object({type:z.literal('relink'),assetId:id,expectedRevision:us}),
 z.object({type:z.literal('recover'),id}),z.object({type:z.literal('discardRecovery'),id}),z.object({type:z.literal('recheck')})
]);
export function createProject(name:string,volumes:{a:number;b:number}={a:1,b:1}):Project {
 const now=new Date().toISOString();
 return projectSchema.parse({schemaVersion:3,id:crypto.randomUUID(),name,referenceAssetId:null,sourceAssetIds:[],assets:[],timelineRevision:0,revision:0,createdAt:now,updatedAt:now,
 tracks:[{id:'video-a',kind:'video',role:'A',locked:false},{id:'video-b',kind:'video',role:'B',locked:false},{id:'audio-a',kind:'audio',role:'A',locked:false},{id:'audio-b',kind:'audio',role:'B',locked:false}].map(t=>({...t,muted:false,gain:t.kind==='audio'?(t.role==='A'?volumes.a:volumes.b):1,clipIds:[]})),clips:[]});
}
export function formatTime(timeUs:number){const ms=Math.max(0,Math.round(timeUs/1000));return [Math.floor(ms/3600000),Math.floor(ms/60000)%60,Math.floor(ms/1000)%60].map(v=>String(v).padStart(2,'0')).join(':')+'.'+(ms%1000).toString().padStart(3,'0')}
export function adjacentFrame(pts:number[],positionUs:number,direction:-1|1):number {
 if(!pts.length)return 0;
 let lo=0,hi=pts.length;
 while(lo<hi){const mid=(lo+hi)>>>1;if(pts[mid]<=positionUs)lo=mid+1;else hi=mid;}
 return direction===1?pts[Math.min(lo,pts.length-1)]:pts[Math.max(0,(lo>0&&pts[lo-1]===positionUs?lo-2:lo-1))];
}
