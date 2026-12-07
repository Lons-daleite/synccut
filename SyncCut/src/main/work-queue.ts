type Consumer<T>={resolve:(value:T)=>void;reject:(error:unknown)=>void;cleanup:()=>void};
type Job<T>={key:string;work:()=>Promise<T>;consumers:Set<Consumer<T>>;started:boolean};
// Shared source-frame requests run once. Abandoned queued work is discarded;
// already running decoders finish and populate the reusable disk cache.
export class WorkQueue<T> {
 private jobs=new Map<string,Job<T>>();private pending:Job<T>[]=[];private active=0;private idleWaiters:Array<()=>void>=[];
 constructor(private limit:number){}
 run(key:string,work:()=>Promise<T>,signal?:AbortSignal):Promise<T>{
  if(signal?.aborted)return Promise.reject(new DOMException('Aborted','AbortError'));
  let job=this.jobs.get(key);if(!job){job={key,work,consumers:new Set(),started:false};this.jobs.set(key,job);this.pending.push(job)}
  const current=job;
  const promise=new Promise<T>((resolve,reject)=>{const cancel=()=>{current.consumers.delete(consumer);consumer.cleanup();reject(new DOMException('Aborted','AbortError'));if(!current.started&&!current.consumers.size){this.jobs.delete(key);this.pending=this.pending.filter(j=>j!==current);this.notifyIdle()}};const consumer:Consumer<T>={resolve,reject,cleanup:()=>signal?.removeEventListener('abort',cancel)};current.consumers.add(consumer);signal?.addEventListener('abort',cancel,{once:true})});
  this.pump();return promise;
 }
 private pump(){while(this.active<this.limit&&this.pending.length){const job=this.pending.shift()!;if(!job.consumers.size)continue;job.started=true;this.active++;void Promise.resolve().then(job.work).then(value=>this.finish(job,false,value),error=>this.finish(job,true,error))}}
 private finish(job:Job<T>,failed:boolean,result:unknown){
  // Remove the completed job before waking consumers. A consumer may request
  // the same key in its continuation; it must never join an already fired job.
  this.jobs.delete(job.key);this.active--;
  for(const c of job.consumers){c.cleanup();if(failed)c.reject(result);else c.resolve(result as T)}
  this.pump();this.notifyIdle();
 }
 private notifyIdle(){if(!this.jobs.size)for(const fn of this.idleWaiters.splice(0))fn()}
 idle(){return this.jobs.size?new Promise<void>(resolve=>this.idleWaiters.push(resolve)):Promise.resolve()}
}
