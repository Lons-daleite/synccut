"""Generate original synthetic media and ground truth, independent of either engine."""
from pathlib import Path
import subprocess,json,hashlib,math
import numpy as np
import cv2

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'evidence/m0/fixtures'
FF=ROOT.parent/'runtime/ffmpeg/ffmpeg.exe'
FP=FF.with_name('ffprobe.exe')
def run(args):
 p=subprocess.run([str(x) for x in args],capture_output=True)
 if p.returncode: raise RuntimeError(p.stderr.decode('utf8',errors='replace')[-5000:])
 return p.stdout
def frame(k,n):
 rng=np.random.default_rng(100+k)
 a=np.zeros((360,640,3),np.uint8)
 a[:]=[(60,80,120),(125,90,35),(45,110,80)][k]
 for j in range(40):
  x,y=rng.integers(0,640),rng.integers(0,360);size=int(rng.integers(8,45));color=tuple(int(v) for v in rng.integers(30,230,3))
  x=int((x+n*(j%3+1)*.7)%640);y=int((y+20*math.sin(n/18+j))%360)
  if k==0: cv2.rectangle(a,(x,y),(x+size,y+size*2),color,-1)
  elif k==1: cv2.fillPoly(a,[np.array([[x,y-size],[x-size,y+size],[x+size,y+size]],np.int32)],color)
  else: cv2.circle(a,(x,y),size,color,-1)
 cv2.putText(a,f'SOURCE B{k+1:02}  FRAME {n:03}',(18,338),cv2.FONT_HERSHEY_SIMPLEX,.8,(255,255,255),2)
 return a
def main():
 (OUT/'sources').mkdir(parents=True,exist_ok=True)
 for k in range(3):
  raw=OUT/f'temp{k}.mp4';dest=OUT/'sources'/f'B{k+1:02}.mp4'
  cmd=[str(FF),'-y','-v','error','-f','rawvideo','-pix_fmt','bgr24','-s','640x360','-r','30','-i','pipe:0','-an','-c:v','libx264','-preset','fast','-crf','18','-pix_fmt','yuv420p',str(raw)]
  p=subprocess.Popen(cmd,stdin=subprocess.PIPE,stderr=subprocess.PIPE)
  for n in range(240):p.stdin.write(frame(k,n).tobytes())
  p.stdin.close();err=p.stderr.read();p.wait()
  if p.returncode:raise RuntimeError(err.decode())
  run([FF,'-y','-v','error','-i',raw,'-f','lavfi','-i',f'sine=frequency={440+k*220}:sample_rate=48000:duration=8','-map','0:v','-map','1:a','-c:v','copy','-c:a','aac','-shortest',dest]);raw.unlink()
 plans={'clean':[('B03',3,2),('B01',1,2),('B02',4,2)],'gap':[('B03',3,2),(None,0,.5),('B01',1,2),('B02',4,2)]}
 cases={}
 for case,plan in plans.items():
  pieces=[];truth=[];pos=0
  for i,(source,start,duration) in enumerate(plan):
   path=OUT/f'{case}-part{i}.mp4';pieces.append(path)
   cmd=[FF,'-y','-v','error']
   if source:cmd+=['-i',OUT/'sources'/f'{source}.mp4','-ss',str(start),'-t',str(duration),'-an']
   else:cmd+=['-f','lavfi','-i',f'color=black:s=640x360:r=30:d={duration}','-an']
   run(cmd+['-c:v','libx264','-preset','fast','-crf','20','-pix_fmt','yuv420p',path])
   truth.append(dict(a_start=pos,a_end=pos+duration,source_id=source,source_in=start));pos+=duration
  concat=OUT/f'{case}.concat.txt';concat.write_text(''.join("file '"+p.as_posix()+"'\n" for p in pieces),encoding='utf8')
  target=OUT/f'A_{case}.mp4'
  run([FF,'-y','-v','error','-f','concat','-safe','0','-i',concat,'-f','lavfi','-i',f'sine=frequency=220:sample_rate=48000:duration={pos}','-map','0:v','-map','1:a','-c:v','copy','-c:a','aac','-shortest','-movflags','+faststart',target])
  for p in pieces:p.unlink()
  concat.unlink()
  probe=json.loads(run([FP,'-v','error','-show_streams','-show_format','-of','json',target]))
  cases[case]=dict(path=str(target),fps=30,duration=pos,segments=truth,probe=probe)
 result=dict(description='Original seeded synthetic geometric motion; re-encoded extracts. Not a natural-video accuracy benchmark.',sources=[dict(id=f'B{i+1:02}',path=str(OUT/'sources'/f'B{i+1:02}.mp4'),fps=30,duration=8) for i in range(3)],cases=cases)
 result['sha256']={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in OUT.rglob('*.mp4')}
 (OUT/'ground_truth.json').write_text(json.dumps(result,indent=2),encoding='utf8')
 print(json.dumps({'fixtures':5,'source_total_seconds':24,'cases':list(cases)}))
if __name__=='__main__':main()
