import {z} from 'zod';
const unit=z.number().min(0).max(1),us=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const regionPointSchema=z.object({x:unit,y:unit});
export const regionShapeSchema=z.object({kind:z.enum(['rectangle','ellipse','freehand']),points:z.array(regionPointSchema).min(2).max(256)}).superRefine((s,ctx)=>{
 if(s.kind==='freehand'&&s.points.length<3)ctx.addIssue({code:'custom',message:'手绘区域至少需要三个点'});
 if(s.kind!=='freehand'&&s.points.length!==2)ctx.addIssue({code:'custom',message:'规则区域需要两个边界点'});
 const xs=s.points.map(p=>p.x),ys=s.points.map(p=>p.y);
 if(Math.max(...xs)-Math.min(...xs)<.01||Math.max(...ys)-Math.min(...ys)<.01)ctx.addIssue({code:'custom',message:'选区太小'});
});
export const regionSearchSchema=z.object({aStartUs:us,aEndUs:us,strictness:z.number().min(30).max(90),regions:z.array(z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),name:z.string().trim().min(1).max(60),keyframes:z.array(z.object({timeUs:us,shape:regionShapeSchema})).min(1).max(100)})).min(1).max(12)}).superRefine((s,ctx)=>{
 if(s.aEndUs<=s.aStartUs)ctx.addIssue({code:'custom',message:'请设置有效的 A 区间'});
 if(new Set(s.regions.map(r=>r.id)).size!==s.regions.length)ctx.addIssue({code:'custom',message:'区域 ID 重复'});
 for(const r of s.regions)for(let i=0;i<r.keyframes.length;i++){
  const k=r.keyframes[i],first=r.keyframes[0].shape;
  if(k.timeUs<s.aStartUs||k.timeUs>=s.aEndUs||i>0&&k.timeUs<=r.keyframes[i-1].timeUs)ctx.addIssue({code:'custom',message:'关键帧须按时间排序并位于匹配范围内'});
  if(k.shape.kind!==first.kind||k.shape.points.length!==first.points.length)ctx.addIssue({code:'custom',message:'同一区域的关键帧须使用相同形状和点数'});
 }
});
export type RegionSearch=z.infer<typeof regionSearchSchema>;
export type RegionShape=z.infer<typeof regionShapeSchema>;
export function shapeAt(keys:RegionSearch['regions'][number]['keyframes'],us:number):RegionShape{
 let left=keys[0],right=keys.at(-1)!;
 for(const k of keys){if(k.timeUs<=us)left=k;if(k.timeUs>=us){right=k;break}}
 const f=right.timeUs===left.timeUs?0:Math.max(0,Math.min(1,(us-left.timeUs)/(right.timeUs-left.timeUs)));
 return {kind:left.shape.kind,points:left.shape.points.map((p,i)=>({x:p.x+(right.shape.points[i].x-p.x)*f,y:p.y+(right.shape.points[i].y-p.y)*f}))};
}
