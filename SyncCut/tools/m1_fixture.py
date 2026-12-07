"""Additional original-media M1 fixtures; no user media is read."""
from pathlib import Path
import shutil,subprocess,json
ROOT=Path(__file__).resolve().parents[1]
SRC=ROOT/'evidence/m0/fixtures'
OUT=ROOT/'evidence/m1/fixtures'
FF=str(ROOT.parent/'runtime/ffmpeg/ffmpeg.exe')
OUT.mkdir(parents=True,exist_ok=True)
for folder,source in [('left','B01'),('right','B02')]:
    (OUT/folder).mkdir(exist_ok=True)
    shutil.copy2(SRC/'sources'/f'{source}.mp4',OUT/folder/'同名素材.mp4')
shutil.copy2(SRC/'A_clean.mp4',OUT/'A.mp4')
for name,args in [
    ('B24-no-audio.mp4',['-vf','fps=24','-an']),
    ('B-vfr.mp4',['-vf',r"select=not(eq(mod(n\,5)\,1))",'-fps_mode','vfr','-an']),
    ('B-offset.mp4',['-c:a','copy','-output_ts_offset','2'])
]:
    subprocess.run([FF,'-y','-v','error','-i',str(SRC/'sources/B03.mp4'),*args,'-c:v','libx264','-preset','fast','-crf','20',str(OUT/name)],check=True)
(OUT/'damaged.mp4').write_bytes(b'not a media file\x00\x01')
shutil.copy2(SRC/'sources/B03.mp4',OUT/"B & [pause] $test's.mp4")
(OUT/'expected.json').write_text(json.dumps({'A_frames':180,'B24_frames':192,'B24_fps':[24,1],'VFR_frames':192,'VFR_interval_us':[33333,33334,66666,66667],'offset_start_us':2000000},indent=2))
print(str(OUT))
