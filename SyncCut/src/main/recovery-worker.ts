import {parentPort,workerData} from 'node:worker_threads';
import {atomicJson,parseProject} from './storage';

async function save(){
 const {target,recovery}=workerData;
 await atomicJson(target,recovery,{
  validate:text=>parseProject(JSON.stringify(JSON.parse(text).project),false),
  beforeRename:()=>new Promise<void>((resolve,reject)=>{
   parentPort!.once('message',commit=>commit?resolve():reject(Error('恢复写入已取消')));
   parentPort!.postMessage({ready:true});
  })
 });
 parentPort!.postMessage({recovery});
}
void save().catch(error=>parentPort!.postMessage({error:String(error)}));
