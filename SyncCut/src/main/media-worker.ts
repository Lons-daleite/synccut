import {CacheLayout} from './cache-layout';
import {execute,MediaService} from './media';
import type {MediaJob,MediaMessage,MediaReply} from './media-background';

const port=process.parentPort;
const shutdown=new AbortController();
const active=new Set<Promise<void>>();
const run:typeof execute=(file,args,maxBytes,options)=>execute(file,args,maxBytes,{...options,signal:shutdown.signal});

async function handle(job:MediaJob){
 if(job.kind==='extract'){await run(job.file,job.args);return}
 const {layout,...config}=job.config;
 const media=new MediaService({...config,layout:layout&&new CacheLayout(layout.root,layout.dataRoot)},undefined,run);
 if(job.kind==='waveform')return media.waveform(job.asset);
 const {asset}=job;
 if(asset.role==='music')throw Error('音乐素材没有视频帧。');
 const restored=await media.probe(asset.path,asset.role,asset.id);
 if(restored.fingerprint.sha256!==asset.fingerprint.sha256)throw Error('素材已变更，不能沿用旧时间轴。');
 return restored.ptsIndexRef;
}

port.on('message',({data}:{data:MediaMessage})=>{
 if('shutdown' in data){
  shutdown.abort();
  void Promise.allSettled(active).then(()=>process.exit(0));
  return;
 }
 if(shutdown.signal.aborted)return;
 const {id,job}=data;
 const task=handle(job).then(
  value=>port.postMessage({id,value} satisfies MediaReply),
  error=>port.postMessage({id,error:String(error)} satisfies MediaReply)
 );
 active.add(task);
 void task.finally(()=>active.delete(task));
});
port.postMessage({ready:true} satisfies MediaReply);
