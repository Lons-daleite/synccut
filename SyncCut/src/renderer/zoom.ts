export function zoomAnchor(start:number,width:number,left:number,viewport:number,fraction:number){
 const x=start+width*fraction-left;
 const screen=x>=0&&x<=viewport?x:viewport/2;
 return {fraction:x>=0&&x<=viewport?fraction:(screen+left-start)/width,screen};
}
export function zoomOffset(start:number,width:number,anchor:{fraction:number;screen:number}){return Math.max(0,start+width*anchor.fraction-anchor.screen)}
