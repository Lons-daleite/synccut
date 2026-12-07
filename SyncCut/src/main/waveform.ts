const maxBuckets=240000;

// Reduce streamed stereo PCM to peak magnitude. Taking the maximum of both
// channels preserves signals with opposite phase, as well as brief transients.
export class WaveformPeaks {
 private readonly values:Buffer;
 private readonly samplesPerBucket:number;
 private readonly bucketUs:number;
 private remaining:number;
 private index=0;
 private peak=0;
 private remainder:number|undefined;

 constructor(rate:number,durationUs:number){
  const frames=Math.ceil(durationUs*rate/1e6);
  const bucketFrames=Math.max(1,Math.ceil(rate/100),Math.ceil(frames/maxBuckets));
  this.samplesPerBucket=bucketFrames*2;
  this.bucketUs=bucketFrames*1e6/rate;
  this.values=Buffer.alloc(Math.max(1,Math.ceil(frames/bucketFrames)));
  this.remaining=this.samplesPerBucket;
 }

 add(bytes:Buffer){
  if(!bytes.length||this.index===this.values.length)return;
  if(this.remainder!==undefined){bytes=Buffer.concat([Buffer.from([this.remainder]),bytes]);this.remainder=undefined}
  const end=bytes.length-(bytes.length%2);
  if(end!==bytes.length)this.remainder=bytes[end];
  for(let offset=0;offset<end&&this.index<this.values.length;offset+=2){
   const sample=(bytes[offset]|(bytes[offset+1]<<8))<<16>>16;
   this.peak=Math.max(this.peak,Math.abs(sample));
   if(--this.remaining)continue;
   this.values[this.index++]=Math.round(this.peak*255/32768);
   this.peak=0;
   this.remaining=this.samplesPerBucket;
  }
 }

 encode(){
  if(this.index<this.values.length)this.values[this.index]=Math.round(this.peak*255/32768);
  const header=Buffer.alloc(8);
  header.writeDoubleLE(this.bucketUs);
  return Buffer.concat([header,this.values]);
 }
}
