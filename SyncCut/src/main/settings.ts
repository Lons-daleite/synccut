import path from 'node:path';
import * as fs from 'node:fs/promises';
import {runtimeSchema,volumeDefaultsSchema,type VolumeDefaults,type RuntimePaths,type EnvironmentCheck,type SettingsState} from '../shared/settings';
import {execute,MediaService} from './media';
import {atomicJson} from './storage';
import {appEnvironment} from './user-data';

export class SettingsService {
 active!:RuntimePaths;saved!:RuntimePaths;warning:string|null=null;
 volumeDefaults:VolumeDefaults={a:1,b:1};
 private get preferencesFile(){return path.join(path.dirname(this.file),'preferences.json')}
 constructor(readonly file:string,readonly defaults:RuntimePaths){}
 async initialize(env:NodeJS.ProcessEnv=process.env){
  this.saved={...this.defaults};
  try{this.saved=runtimeSchema.parse(JSON.parse(await fs.readFile(this.file,'utf8')))}catch(e:any){if(e.code!=='ENOENT')this.warning='运行环境配置读取失败，当前使用默认路径；请在设置中重新检查。'}
  for(const key of ['ffmpeg','ffprobe','python'] as const){
   if(/^D:\/Tool\/(AutoClip|video-similarity-detector)(\/|$)/i.test(this.saved[key].replace(/\\/g,'/')))this.saved[key]=this.defaults[key];
  }
  this.active={...this.saved};
  for(const key of ['ffmpeg','ffprobe','python'] as const){
   const value=appEnvironment(key.toUpperCase(),env);
   if(value)this.active[key]=value;
  }
  this.volumeDefaults={a:1,b:1};
  try{this.volumeDefaults=volumeDefaultsSchema.parse(JSON.parse(await fs.readFile(this.preferencesFile,'utf8')).volumeDefaults)}catch(e:any){if(e.code!=='ENOENT')this.warning=[this.warning,'默认音量配置读取失败，暂用 100%；可在设置中重新保存。'].filter(Boolean).join(' ')}
 }
 async check(paths:RuntimePaths):Promise<EnvironmentCheck[]>{
  const rows:EnvironmentCheck[]=[];
  for(const key of ['ffmpeg','ffprobe'] as const){try{const output=await execute(paths[key],['-version'],1024*1024,{idleTimeoutMs:15000});if(!output.startsWith(key+' version'))throw Error('选择的程序不是 '+key);rows.push({name:key,ok:true,detail:output.split('\n')[0]})}catch(e:any){rows.push({name:key,ok:false,detail:e.message})}}
  try{
   const script="import sys,json,cv2,numpy; assert hasattr(numpy,'bitwise_count'), 'NumPy 2 or later is required'; print(json.dumps({'python':sys.version.split()[0],'opencv':cv2.__version__,'numpy':numpy.__version__}))";
   const output=await execute(paths.python,['-I','-B','-c',script],1024*1024,{idleTimeoutMs:30000});
   const detail=JSON.parse(output.trim().split('\n').at(-1)!);rows.push({name:'Python 匹配环境（CPU）',ok:true,detail:`Python ${detail.python} · OpenCV ${detail.opencv} · NumPy ${detail.numpy}`});
  }catch(e:any){rows.push({name:'Python 匹配环境（CPU）',ok:false,detail:e.message})}
  return rows;
 }
 async save(paths:RuntimePaths){
  const checks=await this.check(paths);if(checks.some(x=>!x.ok))throw Error(checks.filter(x=>!x.ok).map(x=>x.name+'：'+x.detail).join('\n'));
  const saved=runtimeSchema.parse(paths);await atomicJson(this.file,saved,{validate:text=>runtimeSchema.parse(JSON.parse(text))});this.saved=saved;this.warning=null;return checks;
 }
 async saveVolumeDefaults(value:VolumeDefaults){const volumes=volumeDefaultsSchema.parse(value);await atomicJson(this.preferencesFile,{volumeDefaults:volumes},{validate:text=>volumeDefaultsSchema.parse(JSON.parse(text).volumeDefaults)});this.volumeDefaults=volumes}
 async state(media:MediaService):Promise<SettingsState>{return {active:{...this.active},saved:{...this.saved},restartRequired:JSON.stringify(this.active)!==JSON.stringify(this.saved),warning:this.warning,cache:await media.cacheUsage(),volumeDefaults:{...this.volumeDefaults}}}
}
