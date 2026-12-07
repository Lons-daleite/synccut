/** Parse seconds, MM:SS.mmm or HH:MM:SS.mmm without silently clamping. */
export function parseTimeInput(text:string,durationUs:number):number|null {
 const parts=text.trim().replace(/：/g,':').split(':');
 if(parts.length<1||parts.length>3||parts.some((v,i)=>!((i===parts.length-1)?/^\d+(?:\.\d{1,6})?$/:/^\d+$/).test(v)))return null;
 const values=parts.map(Number);
 if(parts.length>1&&values.at(-1)!>=60||parts.length===3&&values[1]>=60)return null;
 const us=Math.round(values.reduce((total,n)=>total*60+n,0)*1e6);
 return Number.isSafeInteger(us)&&us>=0&&us<=durationUs?us:null;
}

/** Editable values retain sub-millisecond frame boundaries rather than rounding them. */
export function formatTimeInput(timeUs:number){
 const us=Math.max(0,Math.round(timeUs)),seconds=Math.floor(us/1e6);
 return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(v=>String(v).padStart(2,'0')).join(':')+'.'+String(us%1000000).padStart(6,'0').replace(/0{1,3}$/,'').padEnd(3,'0');
}
