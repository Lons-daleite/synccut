import React,{useEffect,useRef,useState,useSyncExternalStore} from 'react';

export type DialogName='new'|'import'|'music'|'recover'|'match'|'precise'|'export'|'settings'|'region';
// Dialog visibility is local to the host. Opening/closing does not render the
// project workspace, timeline or players. Keyboard shortcuts read get() live.
export class DialogController {
 private value:DialogName|null=null;
 private listeners=new Set<()=>void>();
 get=()=>this.value;
 set=(value:DialogName|null)=>{if(this.value===value)return;this.value=value;for(const fn of this.listeners)fn()};
 subscribe=(fn:()=>void)=>{this.listeners.add(fn);return()=>{this.listeners.delete(fn)}};
}
export function DialogHost({controller,children}:{controller:DialogController;children:(value:DialogName|null)=>React.ReactNode}){
 return children(useSyncExternalStore(controller.subscribe,controller.get));
}
// Native <details> hides descendants but still mounts their entire DOM tree.
// Candidate reports may contain thousands of hidden alternatives.
export function LazyDetails({summary,children,className}:{summary:React.ReactNode;children:()=>React.ReactNode;className?:string}){
 const [open,setOpen]=useState(false);
 return <details className={className} onToggle={e=>setOpen(e.currentTarget.open)}><summary>{summary}</summary>{open&&children()}</details>;
}
export type ModalProps={title:string;children:React.ReactNode;footer?:React.ReactNode;onClose:()=>void;closeDisabled?:boolean;page?:boolean};
export function Modal({title,children,onClose,footer,closeDisabled=false,page=false}:ModalProps){
 const ref=useRef<HTMLDivElement>(null);
 useEffect(()=>{
  const previous=document.activeElement as HTMLElement|null;
  (ref.current?.querySelector<HTMLElement>('input:not(:disabled),button:not(:disabled),select:not(:disabled)')??ref.current)?.focus({preventScroll:true});
  return()=>{if(previous?.isConnected)previous.focus({preventScroll:true})};
 },[]);
 useEffect(()=>{if(ref.current&&!ref.current.contains(document.activeElement))ref.current.focus({preventScroll:true})},[closeDisabled]);
 return <div className={page?'page-layer':'overlay'}><div className={page?'modal workspace-page':'modal'} role={page?'region':'dialog'} aria-modal={page?undefined:true} aria-label={title} tabIndex={-1} ref={ref} onKeyDown={e=>{
  if(e.key==='Escape'){e.stopPropagation();if(!closeDisabled)onClose()}
  if(e.key==='Tab'){
   const els=[...ref.current!.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"]')].filter(el=>el.getClientRects().length>0);
   const first=els[0],last=els.at(-1);
   if(!first){e.preventDefault();return}
   if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus()}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}
  }
 }}><header><h2>{title}</h2><button type="button" className="icon-button modal-close" aria-label="关闭窗口" title={closeDisabled?'当前操作完成后可关闭':'关闭窗口'} disabled={closeDisabled} onClick={onClose}><svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="m5 5 14 14M5 19 19 5"/></svg></button></header><div className="modal-body">{children}</div>{footer&&<footer>{footer}</footer>}</div></div>;
}
