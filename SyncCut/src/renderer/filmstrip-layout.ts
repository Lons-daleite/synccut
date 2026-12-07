import {thumbnailCache} from './thumbnail-cache';
export type StripView={width:number;first:number;last:number;left:number;right:number};
type Entry={element:HTMLElement;update:(view:StripView)=>void};
const managers=new WeakMap<Element,Viewport>();
export function timelineGesture(host:HTMLElement|null,busy:boolean){if(!host)return;if(busy)host.dataset.filmstripBusy='true';else delete host.dataset.filmstripBusy;host.dispatchEvent(new Event('filmstrip-layout',{bubbles:true}))}
// One scroll listener and one batched layout pass for the entire timeline.
class Viewport {
 private entries=new Set<Entry>();private raf=0;private timer:ReturnType<typeof setTimeout>|null=null;private observer:ResizeObserver;private mutation:MutationObserver;private host:Element;
 constructor(private scroll:Element){this.host=scroll.closest('.workspace')??scroll;this.observer=new ResizeObserver(()=>this.schedule());this.observer.observe(scroll);scroll.addEventListener('scroll',this.onScroll,{passive:true});this.host.addEventListener('timeline-layout-settled',this.onSettled);this.host.addEventListener('filmstrip-layout',this.onSettled);this.mutation=new MutationObserver(this.onSettled);this.mutation.observe(this.host,{attributes:true,attributeFilter:['data-resizing']})}
 private blocked(){return this.host.getAttribute('data-resizing')==='true'||this.scroll.closest('.timeline')?.getAttribute('data-filmstrip-busy')==='true'}
 private onScroll=()=>this.schedule(80);
 private onSettled=()=>this.schedule();
 private schedule(delay=0){if(this.timer!==null)clearTimeout(this.timer);if(this.raf)cancelAnimationFrame(this.raf);this.raf=0;if(this.blocked()){thumbnailCache.setPaused(true);return}if(delay){thumbnailCache.setPaused(true);this.timer=setTimeout(()=>{this.timer=null;this.schedule()},delay)}else this.raf=requestAnimationFrame(()=>this.measure())}
 private measure(){
  this.raf=0;
  if(this.blocked())return;
  const bounds=this.scroll.getBoundingClientRect();
  const viewportLeft=bounds.left+this.scroll.clientLeft,viewportTop=bounds.top+this.scroll.clientTop;
  const viewportRight=viewportLeft+this.scroll.clientWidth,viewportBottom=viewportTop+this.scroll.clientHeight;
  const results=[...this.entries].map(entry=>{
   const box=entry.element.getBoundingClientRect(),width=box.width;
   // Wait until a clip is large enough to show useful detail.
   const visible=width>=16&&box.right>viewportLeft&&box.left<viewportRight&&box.bottom>viewportTop&&box.top<viewportBottom;
   if(!visible)return {entry,view:{width,first:0,last:-1,left:0,right:0}};
   const from=viewportLeft-box.left,to=viewportRight-box.left;
   const first=Math.max(0,Math.floor(from/72)-1),last=Math.min(Math.ceil(width/72)-1,Math.floor(to/72)+1);
   const left=Math.max(0,Math.floor(from)),right=Math.min(Math.ceil(width),Math.ceil(to));
   return {entry,view:{width,first,last,left,right}};
  });
  for(const {entry,view}of results)entry.update(view);
  setTimeout(()=>{if(!this.blocked())thumbnailCache.setPaused(false)},0);
 }
 add(entry:Entry){this.entries.add(entry);this.observer.observe(entry.element);this.schedule();return()=>{this.entries.delete(entry);this.observer.unobserve(entry.element);if(!this.entries.size){this.observer.disconnect();this.mutation.disconnect();this.scroll.removeEventListener('scroll',this.onScroll);this.host.removeEventListener('timeline-layout-settled',this.onSettled);this.host.removeEventListener('filmstrip-layout',this.onSettled);cancelAnimationFrame(this.raf);if(this.timer!==null)clearTimeout(this.timer);managers.delete(this.scroll)}}}
}
export function watchStrip(element:HTMLElement,update:Entry['update']){const scroll=element.closest('.timeline-scroll');if(!scroll)return()=>{};let manager=managers.get(scroll);if(!manager){manager=new Viewport(scroll);managers.set(scroll,manager)}return manager.add({element,update})}
export function sampleTime(sourceInUs:number,durationUs:number,width:number,tile:number,assetDuration:number){const raw=72/width*durationUs,step=2**Math.floor(Math.log2(Math.max(1,raw)));const us=tile===0?sourceInUs:Math.floor((sourceInUs+tile*raw)/step)*step;return Math.max(0,Math.min(assetDuration-1,Math.round(us)))}
