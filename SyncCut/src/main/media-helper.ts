import path from 'node:path';
import {utilityProcess,type UtilityProcess} from 'electron';
import type {MediaJob,MediaMessage,MediaReply} from './media-background';

export class MediaHelper {
 private child?: UtilityProcess;
 private ready?: Promise<void>;
 private nextId=0;
 private closing=false;
 private requests=new Map<number,{resolve:(value:string|undefined)=>void;reject:(error:Error)=>void}>();

 start(){
  if(this.closing)return Promise.reject(Error('媒体后台进程正在关闭。'));
  if(this.ready)return this.ready;
  try{
   const child=utilityProcess.fork(path.join(__dirname,'media-worker.cjs'),[],{serviceName:'同频剪缩略图'});
   this.child=child;
   this.ready=new Promise<void>((resolve,reject)=>{
    const startup=setTimeout(()=>{
     reject(Error('媒体后台进程启动超时。'));
     child.kill();
    },15000);
    child.on('message',(reply:MediaReply)=>{
     if('ready' in reply){clearTimeout(startup);resolve();return}
     const request=this.requests.get(reply.id);
     if(!request)return;
     this.requests.delete(reply.id);
     if(reply.error)request.reject(Error(reply.error));else request.resolve(reply.value);
    });
    child.once('exit',()=>{
     clearTimeout(startup);
     const error=Error('媒体后台进程已退出。');
     reject(error);
     this.child=undefined;
     this.ready=undefined;
     for(const request of this.requests.values())request.reject(error);
     this.requests.clear();
    });
   });
   return this.ready;
  }catch(error){return Promise.reject(error)}
 }

 run=async(job:MediaJob)=>{
  const ready=this.start(),child=this.child;
  await ready;
  if(!child||child!==this.child||this.closing)throw Error('媒体后台进程不可用。');
  const id=++this.nextId;
  return new Promise<string|undefined>((resolve,reject)=>{
   this.requests.set(id,{resolve,reject});
   try{child.postMessage({id,job} satisfies MediaMessage)}
   catch(error){this.requests.delete(id);reject(error)}
  });
 };

 async close(){
  this.closing=true;
  const child=this.child;
  if(!child)return;
  await new Promise<void>(resolve=>{
   const timer=setTimeout(()=>{try{child.kill()}finally{resolve()}},8000);
   child.once('exit',()=>{clearTimeout(timer);resolve()});
   try{child.postMessage({shutdown:true} satisfies MediaMessage)}
   catch{child.kill()}
  });
 }
}
