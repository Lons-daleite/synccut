import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {Readable} from 'node:stream';
import path from 'node:path';

// Chromium seeks using byte ranges. Electron's file fetch can return a sliced
// body with status 200 and no Content-Range; serve the HTTP semantics explicitly.
export async function mediaResponse(file:string,request:Request):Promise<Response>{
 const {size}=await stat(file);let start=0,end=size-1,status=200;
 const types:Record<string,string>={'.mp3':'audio/mpeg','.mp4':'video/mp4','.m4v':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.mkv':'video/x-matroska','.jpg':'image/jpeg'};
 const headers=new Headers({'Access-Control-Allow-Origin':'*','Accept-Ranges':'bytes','Content-Type':types[path.extname(file).toLowerCase()]??'application/octet-stream'});
 const range=request.headers.get('range');
 if(range){
  const match=/^bytes=(\d*)-(\d*)$/.exec(range);
  if(!match||(!match[1]&&!match[2]))return new Response(null,{status:416,headers:{'Content-Range':`bytes */${size}`}});
  if(match[1]){start=Number(match[1]);if(match[2])end=Math.min(Number(match[2]),size-1)}
  else start=Math.max(0,size-Number(match[2]));
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=size||end<start)return new Response(null,{status:416,headers:{'Content-Range':`bytes */${size}`}});
  status=206;headers.set('Content-Range',`bytes ${start}-${end}/${size}`);
 }
 headers.set('Content-Length',String(Math.max(0,end-start+1)));
 const body=request.method==='HEAD'||!size?null:Readable.toWeb(createReadStream(file,{start,end})) as ReadableStream<Uint8Array>;
 return new Response(body,{status,headers});
}
