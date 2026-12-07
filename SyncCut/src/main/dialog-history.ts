import * as fs from 'node:fs/promises';
import path from 'node:path';
import type {OpenDialogOptions,OpenDialogReturnValue,SaveDialogOptions,SaveDialogReturnValue} from 'electron';
import {atomicJson} from './storage';

export type DialogLocation='projectOpen'|'projectSave'|'importA'|'importB'|'importMusic'|'relink'|'export'|'ffmpeg'|'ffprobe'|'python'|'engine';
const locations:DialogLocation[]=['projectOpen','projectSave','importA','importB','importMusic','relink','export','ffmpeg','ffprobe','python','engine'];

// Each picker remembers its own directory in the user's application preferences.
export class DialogHistory {
 private directories:Partial<Record<DialogLocation,string>>={};
 constructor(readonly file:string,readonly fallback='E:\\'){}
 async initialize(){
  this.directories={};
  try{
   const data=JSON.parse(await fs.readFile(this.file,'utf8'));
   for(const key of locations){const directory=data.directories?.[key];if(typeof directory==='string'&&path.isAbsolute(directory))this.directories[key]=directory}
   // Keep the old shared preference for opening projects only; other pickers
   // acquire their own history on first use instead of inheriting mixed history.
   if(!this.directories.projectOpen&&typeof data.directory==='string'&&path.isAbsolute(data.directory))this.directories.projectOpen=data.directory;
  }catch{/* No usable history: open the requested fallback. */}
 }
 async defaultPath(key:DialogLocation,fallback=this.fallback){
  const directory=this.directories[key];
  if(directory)try{if((await fs.stat(directory)).isDirectory())return directory}catch{/* Deleted or unavailable folder. */}
  return fallback;
 }
 private async remember(key:DialogLocation,directory:string){
  this.directories[key]=directory;
  // Failure to save a preference must not discard a user's file selection.
  await atomicJson(this.file,{directories:this.directories}).catch(error=>console.warn('文件窗口目录记录未能保存：',error));
 }
 async open(key:DialogLocation,options:OpenDialogOptions,show:(options:OpenDialogOptions)=>Promise<OpenDialogReturnValue>){
  const reply=await show({...options,defaultPath:await this.defaultPath(key,options.defaultPath)});
  if(!reply.canceled&&reply.filePaths.length){
   const selected=path.resolve(reply.filePaths[0]);
   await this.remember(key,options.properties?.includes('openDirectory')?selected:path.dirname(selected));
  }
  return reply;
 }
 async save(key:DialogLocation,options:SaveDialogOptions,show:(options:SaveDialogOptions)=>Promise<SaveDialogReturnValue>){
  const fallback=options.defaultPath?path.dirname(options.defaultPath):this.fallback;
  const directory=await this.defaultPath(key,fallback);
  const defaultPath=options.defaultPath?path.join(directory,path.basename(options.defaultPath)):directory;
  const reply=await show({...options,defaultPath});
  if(!reply.canceled&&reply.filePath)await this.remember(key,path.dirname(path.resolve(reply.filePath)));
  return reply;
 }
}
