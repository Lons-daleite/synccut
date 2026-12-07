// High-frequency positions live outside project/React page state.
export class TimeClock {
 constructor(private value=0){}
 private listeners=new Set<()=>void>();private raf=0;
 get=()=>this.value;
 subscribe=(fn:()=>void)=>{this.listeners.add(fn);return()=>{this.listeners.delete(fn)}};
 set=(us:number)=>{if(this.value===us)return;this.value=us;if(!this.raf)this.raf=requestAnimationFrame(()=>{this.raf=0;for(const fn of this.listeners)fn()})};
 dispose(){cancelAnimationFrame(this.raf);this.raf=0;this.listeners.clear()}
}
