import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execute} from '../src/main/media';
import {mediaResponse} from '../src/main/media-response';

test('byte-range media responses allow Chromium to seek',{timeout:10000},async()=>{
 const file=path.resolve('evidence/m1/fixtures/A.mp4'),bytes=await fs.readFile(file);
 const request=(range?:string,method='GET')=>new Request('http://local/asset',{method,headers:range?{Range:range}:undefined});
 for(const [range,start,end] of [['bytes=100-199',100,199],['bytes=200-',200,bytes.length-1],['bytes=-53',bytes.length-53,bytes.length-1]] as const){
  const response=await mediaResponse(file,request(range));assert.equal(response.status,206);assert.equal(response.headers.get('content-range'),`bytes ${start}-${end}/${bytes.length}`);
  assert.equal(response.headers.get('content-length'),String(end-start+1));assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes.subarray(start,end+1));
 }
 const head=await mediaResponse(file,request(undefined,'HEAD'));assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),String(bytes.length));assert.equal((await head.arrayBuffer()).byteLength,0);
 assert.equal((await mediaResponse(file,request(`bytes=${bytes.length}-`))).status,416);
});

test('streaming frame output is not capped by total bytes or elapsed duration',{timeout:10000},async()=>{
 const lines:string[]=[];
 // Short idle threshold simulates a long media scan. The child outlives that
 // threshold repeatedly and sends more total text than the buffering cap.
 const result=await execute(process.execPath,['-e',"let n=0;process.stdout.write('ready\\n');const t=setInterval(()=>{console.log('frame='+ ++n);if(n===12)clearInterval(t)},50)"],16,{idleTimeoutMs:500,onLine:line=>lines.push(line)});
 assert.equal(result,'');assert.equal(lines.length,13);assert.equal(lines.at(-1),'frame=12');
 await assert.rejects(()=>execute(process.execPath,['-e',"console.log('ready');setTimeout(()=>{},10000)"],16,{idleTimeoutMs:500,onLine:()=>{}}),/没有进展/);
});

test('GPU metadata streams on stderr keep the process alive and handle chunk boundaries',{timeout:10000},async()=>{
 const lines:string[]=[];
 await execute(process.execPath,['-e',"let n=0;const t=setInterval(()=>{process.stderr.write('pts:'+n++);setTimeout(()=>process.stderr.write(' fmt:cuda\\n'),5);if(n===5)clearInterval(t)},100)"],64,{idleTimeoutMs:350,onStderrLine:line=>lines.push(line)});
 assert.equal(lines.length,5);assert.equal(lines[4],'pts:4 fmt:cuda');
 await assert.rejects(execute(process.execPath,['-e',"process.stderr.write('bad\\n');setInterval(()=>{},1000)"],64,{onStderrLine:()=>{throw Error('invalid frame')}}),/invalid frame/);
});
