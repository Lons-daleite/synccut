import * as fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {projectSchema,type Project} from '../shared/model';
import {legacyBrandKey} from '../shared/legacy-brand';

export const projectExtension = '.bidui';
export const legacyProjectExtension = '.' + legacyBrandKey;
export function projectFileName(file: string) {
 const extension=path.extname(file).toLowerCase();
 if(extension===projectExtension)return file;
 if(extension===legacyProjectExtension)return file.slice(0,-extension.length)+projectExtension;
 return file+projectExtension;
}

export function parseProject(text:string,requireA=true):Project {
 let data;try{data=JSON.parse(text.replace(/^\uFEFF/,''))}catch{throw Error('项目文件不是有效 JSON，原文件未修改。')}
 if(data.schemaVersion===1)data={...data,schemaVersion:2,matchRuns:[],drafts:[],activeDraftId:null};
 if(data.schemaVersion===2)data={...data,schemaVersion:3};
 if(data.schemaVersion!==3)throw Error(`不支持项目格式版本 ${data.schemaVersion}，请使用对应版本的同频剪。`);
 const p=projectSchema.safeParse(data);if(!p.success)throw Error('项目结构或素材引用无效：'+p.error.issues[0]?.message);
 if(requireA&&!p.data.referenceAssetId)throw Error('正式项目必须包含一个 A 参考视频。');
 return p.data;
}
export async function atomicJson(target:string,data:unknown,options:{backup?:boolean;validate?:(text:string)=>unknown;beforeRename?:()=>Promise<void>}={}){
 const text=JSON.stringify(data,null,2);options.validate?.(text);
 await fs.mkdir(path.dirname(target),{recursive:true});const temp=target+'.'+randomUUID()+'.tmp';let handle;
 try{
  handle=await fs.open(temp,'wx');await handle.writeFile(text,'utf8');await handle.sync();await handle.close();handle=undefined;
  options.validate?.(await fs.readFile(temp,'utf8'));
  if(options.backup){try{const old=await fs.readFile(target,'utf8');options.validate?.(old);await atomicJson(target+'.bak',JSON.parse(old),{validate:options.validate})}catch(e:any){if(e.code!=='ENOENT')throw e}}
  await options.beforeRename?.();await fs.rename(temp,target);
 }finally{await handle?.close();await fs.rm(temp,{force:true})}
}
