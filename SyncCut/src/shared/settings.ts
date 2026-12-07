import {z} from 'zod';
export const runtimeSchema=z.object({ffmpeg:z.string().min(1),ffprobe:z.string().min(1),python:z.string().min(1)});
export type RuntimePaths=z.infer<typeof runtimeSchema>;
export type RuntimeKey=keyof RuntimePaths;
export interface EnvironmentCheck {name:string;ok:boolean;detail:string}
export interface CacheUsage {indexBytes:number;thumbnailBytes:number;matchingBytes?:number;path:string}
export const cacheKinds=['thumbnails','media','matching','artifacts','shared','inputs','temp'] as const;
export type CacheKind=typeof cacheKinds[number];
export const cacheSelectionSchema=z.object({kinds:z.array(z.enum(cacheKinds)).min(1).max(cacheKinds.length),projects:z.array(z.string().regex(/^[a-z0-9_-]{1,100}$/i)).min(1).max(1000).optional()});
export type CacheSelection=z.infer<typeof cacheSelectionSchema>;
export interface CacheProject {id:string;name:string;status:'已导出'|'导出后有修改'|'成片不在原位置'|'未导出'|'原素材离线';estimate?:{bytes:number;files:number}}
export interface CacheOverview {path:string;bytes:number;projects:CacheProject[];updatedAt?:string;types?:CachePreview['rows']}
export interface CacheReference {name:string;projects:string[];reason?:string;bytes?:number}
export interface CachePreview {bytes:number;files:number;retained:number;rows:{kind:CacheKind;files:number;bytes:number}[];references?:CacheReference[]}
export interface CacheResult {files:number;bytes:number;failed:number}
export interface CacheProgress {processed:number;total:number}
export const volumeDefaultsSchema=z.object({a:z.number().min(0).max(2),b:z.number().min(0).max(2)});
export type VolumeDefaults=z.infer<typeof volumeDefaultsSchema>;
export interface SettingsState {active:RuntimePaths;saved:RuntimePaths;restartRequired:boolean;warning:string|null;cache:CacheUsage;volumeDefaults:VolumeDefaults}
export const settingsRequestSchema=z.discriminatedUnion('type',[
 z.object({type:z.literal('read')}),z.object({type:z.literal('pick'),key:z.enum(['ffmpeg','ffprobe','python'])}),
 z.object({type:z.literal('check'),paths:runtimeSchema}),z.object({type:z.literal('save'),paths:runtimeSchema}),
 z.object({type:z.literal('saveVolumeDefaults'),volumes:volumeDefaultsSchema}),
 z.object({type:z.literal('cacheRead')}),z.object({type:z.literal('cacheReveal')}),z.object({type:z.literal('cacheMove')}),
 z.object({type:z.literal('cacheRefresh'),force:z.boolean().optional()}),
 z.object({type:z.literal('cacheEstimate'),selection:cacheSelectionSchema}),
 z.object({type:z.literal('cachePreview'),selection:cacheSelectionSchema}),
 z.object({type:z.literal('cacheClear'),selection:cacheSelectionSchema})
]);
export type SettingsRequest=z.infer<typeof settingsRequestSchema>;
export interface SettingsReply {state?:SettingsState;checks?:EnvironmentCheck[];picked?:string|null;cache?:CacheOverview;preview?:CachePreview;cleaned?:CacheResult;message?:string}
