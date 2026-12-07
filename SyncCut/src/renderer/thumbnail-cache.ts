type Listener=(src:string|null)=>void;
type Entry={key:string;assetPath:string;version:string|null;time:number;listeners:Set<Listener>;src:string|null;bytes:number;controller?:AbortController;running:boolean};
const frameUrl=(key:string)=>new URL(key,'yh-media://frame/');
// Unused queued fetches are dropped. Retained images count toward the cache budget.
export class ThumbnailCache {
 private entries=new Map<string,Entry>();private queue:Entry[]=[];private active=0;private bytes=0;private paused=false;private foreground=false;private resume?:ReturnType<typeof setTimeout>;private focusAsset='';private focusUs=0;private notifications=new Set<Entry>();
 constructor(private maxEntries=256,private maxBytes=16*1024*1024,private concurrency=1){}
 setPaused(value:boolean){this.paused=value;if(!value&&!this.foreground){this.flushNotifications();this.pump()}}
 private flushNotifications(){
  if(this.paused||this.foreground)return;
  let remaining=8;
  for(const entry of this.notifications){
   this.notifications.delete(entry);
   for(const listener of entry.listeners)listener(entry.src);
   if(--remaining===0)break;
  }
  if(this.notifications.size)setTimeout(()=>this.flushNotifications(),0);
 }
 setForegroundBlocked(value:boolean){
  clearTimeout(this.resume);
  if(value){this.foreground=true;return}
  this.resume=setTimeout(()=>{this.foreground=false;this.setPaused(this.paused)},200);
 }
 setFocus(assetId:string,timeUs:number){this.focusAsset=encodeURIComponent(assetId);this.focusUs=timeUs}
 holdNearby(key:string,from:number,to:number,display:(src:string,time:number)=>void){
  const desired=frameUrl(key),version=desired.searchParams.get('v'),exact=this.entries.get(key);
  const center=Number(desired.searchParams.get('us'));
  let best=exact?.src?exact:undefined,distance=Infinity;
  if(!best)for(const entry of this.entries.values()){
   if(!entry.src||entry.assetPath!==desired.pathname||entry.version!==version)continue;
   const delta=Math.abs(entry.time-center);
   if(entry.time>=from&&entry.time<to&&delta<distance){best=entry;distance=delta}
  }
  if(!best?.src)return ()=>{};
  const retained=best,keep=()=>{};
  retained.listeners.add(keep);
  display(best.src,best.time);
  return ()=>{retained.listeners.delete(keep);this.evict()};
 }
 private priority(entry:Entry){
  if(entry.assetPath!=='/'+this.focusAsset)return Number.MAX_SAFE_INTEGER;
  return Math.abs(entry.time-this.focusUs);
 }
 private notify(entry:Entry){if(!entry.listeners.size)return;if(this.paused||this.foreground)this.notifications.add(entry);else for(const listener of entry.listeners)listener(entry.src)}
 acquire(key:string,listener:Listener){let entry=this.entries.get(key);if(!entry){const url=frameUrl(key);entry={key,assetPath:url.pathname,version:url.searchParams.get('v'),time:Number(url.searchParams.get('us')),listeners:new Set(),src:null,bytes:0,running:false};this.entries.set(key,entry);this.queue.push(entry)}else{this.entries.delete(key);this.entries.set(key,entry)}const current=entry;current.listeners.add(listener);if(current.src){if(this.paused||this.foreground)this.notifications.add(current);else listener(current.src)}this.pump();
  return()=>{current.listeners.delete(listener);if(!current.listeners.size&&!current.src){if(this.entries.get(key)===current)this.entries.delete(key);this.queue=this.queue.filter(e=>e!==current);this.notifications.delete(current);current.controller?.abort()}this.evict()};
 }
 private pump(){this.queue.sort((a,b)=>this.priority(a)-this.priority(b));while(!this.paused&&!this.foreground&&this.active<this.concurrency&&this.queue.length){const e=this.queue.shift()!;if(!e.listeners.size)continue;e.running=true;e.controller=new AbortController();this.active++;void fetch(e.key,{signal:e.controller.signal}).then(async response=>{if(!response.ok)throw Error('thumbnail '+response.status);return response.blob()}).then(blob=>{if(!e.listeners.size)return;e.src=URL.createObjectURL(blob);e.bytes=blob.size;this.bytes+=e.bytes;this.notify(e)}).catch(()=>{if(this.entries.get(e.key)===e)this.entries.delete(e.key);this.notify(e)}).finally(()=>{this.active--;e.running=false;this.evict();this.pump()})}}
 private evict(){for(const [key,e]of this.entries){if(this.entries.size<=this.maxEntries&&this.bytes<=this.maxBytes)break;if(e.listeners.size||e.running)continue;this.entries.delete(key);this.notifications.delete(e);this.bytes-=e.bytes;if(e.src)URL.revokeObjectURL(e.src)}}
}
export const thumbnailCache=new ThumbnailCache();
