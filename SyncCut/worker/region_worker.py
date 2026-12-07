"""Local-region matching. Normalized A masks; ORB retrieval, affine RANSAC,
then fixed-offset dense-frame verification. Independent from pixel MAE scores.
"""
from pathlib import Path
import hashlib,json,os,sys,time,subprocess,traceback
import cv2
from region_cache import feature_key, legacy_b_folder, RegionResults
from match_cache import CacheReferences, json_atomic
import numpy as np

WIDTH=640
FEATURES=700
VERSION='region-orb-1'

def read(p):return json.loads(Path(p).read_text(encoding='utf-8-sig'))
def atomic(p,obj):
    p=Path(p);tmp=p.with_suffix('.partial.json');tmp.write_text(json.dumps(obj),encoding='utf-8');os.replace(tmp,p)
def digest(p):
    h=hashlib.sha256()
    with open(p,'rb') as f:
        for b in iter(lambda:f.read(4*1024*1024),b''):h.update(b)
    return h.hexdigest()
def shape_at(keys,t):
    left=keys[0];right=keys[-1]
    for k in keys:
        if k['timeUs']<=t:left=k
        if k['timeUs']>=t:right=k;break
    f=0 if right['timeUs']==left['timeUs'] else np.clip((t-left['timeUs'])/(right['timeUs']-left['timeUs']),0,1)
    points=np.array([[p['x'],p['y']] for p in left['shape']['points']])
    target=np.array([[p['x'],p['y']] for p in right['shape']['points']])
    return left['shape']['kind'],points+(target-points)*f
def mask_at(keys,t,w,h):
    kind,points=shape_at(keys,t);points=np.rint(points*[w-1,h-1]).astype('int32');mask=np.zeros((h,w),np.uint8)
    if kind=='freehand':cv2.fillPoly(mask,[points],255)
    else:
        lo=np.minimum(points[0],points[1]);hi=np.maximum(points[0],points[1])
        if kind=='rectangle':cv2.rectangle(mask,tuple(lo),tuple(hi),255,-1)
        else:cv2.ellipse(mask,tuple((lo+hi)//2),tuple(np.maximum(1,(hi-lo)//2)),0,0,360,255,-1)
    # Features close to the border can include pixels outside the selected mask.
    return cv2.erode(mask,np.ones((7,7),np.uint8))

class Features:
    def __init__(self,folder,hit_frames=0,miss_frames=0):
        self.points=np.load(folder/'points.npy',mmap_mode='r');self.desc=np.load(folder/'desc.npy',mmap_mode='r');self.count=np.load(folder/'counts.npy',mmap_mode='r')
        self.hit_frames=hit_frames;self.miss_frames=miss_frames
    def get(self,i):
        n=int(self.count[i]);return np.asarray(self.points[i,:n]),np.asarray(self.desc[i,:n])


class EmptyFeatures:
    def __init__(self,length):
        self.count=np.zeros(length,dtype=np.int16);self.hit_frames=0;self.miss_frames=0
    def get(self,i):
        return np.empty((0,2),np.float32),np.empty((0,32),np.uint8)


def feature_folder_valid(folder,length,names):
    try:
        stamp=read(folder/'complete.json')
        if not all((folder/n).stat().st_size==stamp.get(n) for n in names):return False
        f=Features(folder)
        return f.points.shape==(length,FEATURES,2) and f.desc.shape==(length,FEATURES,32) and f.count.shape==(length,)
    except (OSError,ValueError,KeyError,TypeError):return False


def extract(asset,pts,root,ffmpeg,progress,region=None,start=0,end=None,ranges=None):
    root=Path(root);folder=root/'features-v2'/feature_key(asset,region,WIDTH,FEATURES)
    folder.mkdir(parents=True,exist_ok=True);names=['points.npy','desc.npy','counts.npy','computed.npy'];marker=folder/'complete.json'
    wanted=np.zeros(len(pts),dtype=bool)
    for span in ranges if ranges is not None else [dict(aStartUs=start,aEndUs=end if end is not None else asset['durationUs'])]:
        wanted|=(pts>=span['aStartUs'])&(pts<span['aEndUs'])
    if not wanted.any():progress(1,True);return EmptyFeatures(len(pts))
    valid=feature_folder_valid(folder,len(pts),names)
    if valid:
        computed=np.load(folder/'computed.npy')
        valid=computed.shape==(len(pts),) and computed.dtype==np.bool_
    if not valid:computed=np.zeros(len(pts),dtype=bool)
    missing=wanted&~computed;hit_frames=int((wanted&computed).sum());miss_frames=int(missing.sum())
    if not miss_frames:progress(1,True);return Features(folder,hit_frames,0)
    if region is None:
        legacy=legacy_b_folder(root,asset,WIDTH,FEATURES)
        if feature_folder_valid(legacy,len(pts),names[:3]):progress(1,True);return Features(legacy,int(wanted.sum()),0)
    marker.unlink(missing_ok=True)
    mode='r+' if valid else 'w+'
    points=np.lib.format.open_memmap(folder/'points.npy',mode=mode,dtype='float32',shape=(len(pts),FEATURES,2))
    desc=np.lib.format.open_memmap(folder/'desc.npy',mode=mode,dtype='uint8',shape=(len(pts),FEATURES,32))
    counts=np.lib.format.open_memmap(folder/'counts.npy',mode=mode,dtype='int16',shape=(len(pts),))
    if not valid:counts[:]=0
    # Decode in the imported real-PTS order; run ORB only for uncached requested
    # frames. Extending the A range does not invalidate existing masked frames.
    scale=min(1.,WIDTH/asset['width']);w=max(2,int(round(asset['width']*scale)));h=max(2,int(round(asset['height']*scale)))
    orb=cv2.ORB_create(nfeatures=FEATURES,edgeThreshold=12,fastThreshold=10)
    log=open(folder/'decode.log','wb')
    child=subprocess.Popen([ffmpeg,'-v','error','-threads','4','-i',asset['path'],'-map','0:v:0','-vf',f'scale={w}:{h},format=gray','-fps_mode','passthrough','-f','rawvideo','-'],stdout=subprocess.PIPE,stderr=log)
    i=0;last=0
    try:
        while True:
            raw=child.stdout.read(w*h)
            if not raw:break
            while len(raw)<w*h:
                more=child.stdout.read(w*h-len(raw))
                if not more:raise ValueError('Incomplete decoded frame')
                raw+=more
            if i>=len(pts):raise ValueError('Decoded frame count exceeds real PTS')
            if missing[i]:
                frame=np.frombuffer(raw,np.uint8).reshape(h,w);mask=mask_at(region['keyframes'],int(pts[i]),w,h) if region else None
                kp,d=orb.detectAndCompute(frame,mask);counts[i]=0
                if d is not None:
                    n=min(FEATURES,len(d));counts[i]=n;points[i,:n]=[k.pt for k in kp[:n]];desc[i,:n]=d[:n]
            i+=1
            if time.monotonic()-last>.25:progress(i/len(pts),False);last=time.monotonic()
        if child.wait()!=0 or i!=len(pts):raise ValueError('Decoded frame count does not match imported real PTS; see '+str(folder/'decode.log'))
    finally:
        if child.poll() is None:child.kill();child.wait()
        log.close();child.stdout.close()
    points.flush();desc.flush();counts.flush();del points,desc,counts
    computed|=missing;np.save(folder/'computed.npy',computed)
    atomic(marker,{n:(folder/n).stat().st_size for n in names});progress(1,False)
    return Features(folder,hit_frames,miss_frames)

BF=cv2.BFMatcher(cv2.NORM_HAMMING)
def geometry(query,target,strictness):
    qp,qd=query;bp,bd=target
    if len(qd)<10 or len(bd)<10:return None
    hits=[m for pair in BF.knnMatch(qd,bd,k=2) if len(pair)==2 for m,n in [pair] if m.distance<.76*n.distance and m.distance<70]
    if len(hits)<10:return None
    # Repeated descriptors must not all vote for one target feature.
    unique={}
    for m in sorted(hits,key=lambda m:m.distance):unique.setdefault(m.trainIdx,m)
    hits=list(unique.values())
    if len(hits)<10:return None
    src=np.float32([qp[m.queryIdx] for m in hits]);dst=np.float32([bp[m.trainIdx] for m in hits])
    matrix,mask=cv2.estimateAffinePartial2D(src,dst,method=cv2.RANSAC,ransacReprojThreshold=3,maxIters=1000,confidence=.99)
    if matrix is None:return None
    inliers=int(mask.sum());ratio=inliers/len(hits);scale=float(np.linalg.norm(matrix[:,0]))
    if inliers<8 or ratio<strictness/100 or not .1<=scale<=10:return None
    inside=src[mask.ravel().astype(bool)]
    if cv2.contourArea(cv2.convexHull(inside))<30:return None
    return dict(inliers=inliers,ratio=ratio,transform=matrix.tolist())

def make_index(features,pts):
    # Approximate descriptor retrieval only proposes frames; RANSAC and dense
    # tracking always verify them. Full-resolution time indices are retained.
    sample=np.unique(np.searchsorted(pts,np.arange(0,int(pts[-1])+1,250000)));sample=sample[sample<len(pts)]
    chunks=[];frames=[]
    for i in sample:
        _,d=features.get(int(i))
        if len(d):chunks.append(d);frames.extend([int(i)]*len(d))
    if not chunks:return None,None
    matcher=cv2.FlannBasedMatcher(dict(algorithm=6,table_number=6,key_size=12,multi_probe_level=1),dict(checks=32));matcher.add([np.concatenate(chunks)]);matcher.train()
    return matcher,np.array(frames,dtype=np.int32)

def search_region(region,search,ap,af,sources,settings,job,progress,stats=None):
    from coverage_matching import matched_ranges
    begin=int(np.searchsorted(ap,search['aStartUs']));end=int(np.searchsorted(ap,search['aEndUs']));occupied=np.zeros(len(ap),bool);candidates=[];offsets={}
    strict=search['strictness'];coverage=settings['segmentCoverage']/100;gap=settings['maxGapUs']
    def verify(info,offset,left):
        bp,bf=info['pts'],info['features'];good=np.zeros(len(ap),bool);ratios=[];mapping=[];last=left
        # Stop only after an unsupported hole exceeds the configured duration.
        for i in range(left,end):
            t=int(ap[i])+offset;j=int(np.searchsorted(bp,t,side='right')-1)
            frame_end=min(int(ap[i+1]) if i+1<len(ap) else info['aDuration'],search['aEndUs'])
            if j<0 or j>=len(bp) or t+frame_end-int(ap[i])>info['asset']['durationUs']:break
            if stats is not None:stats['verifiedFrames']+=1
            g=geometry(af.get(i),bf.get(j),strict)
            if g:good[i]=True;ratios.append(g['ratio']);mapping.append(dict(aUs=int(ap[i]),sourceUs=int(bp[j])));last=i+1
            stop=frame_end
            if not g and stop-int(ap[last])>gap:break
        runs=matched_ranges(good,ap,info['aDuration'],coverage,gap,True)
        return [(l,r,good,mapping,ratios) for l,r in runs if l>=left and (r-l)>=2]
    cursor=begin
    while cursor<end:
        if occupied[cursor] or af.count[cursor]<10:cursor+=1;continue
        if stats is not None:stats['searchedFrames']+=1
        q=af.get(cursor);proposals=[]
        for info in sources:
            matcher,frames=info['index'],info['indexFrames']
            if matcher is None:continue
            votes={}
            for hits in matcher.knnMatch(q[1],k=6):
                for hit in hits:
                    if hit.distance<70:
                        frame=int(frames[hit.trainIdx]);votes[frame]=votes.get(frame,0)+1
            for seed,_ in sorted(votes.items(),key=lambda p:-p[1])[:5]:
                # Refine the quarter-second retrieval to actual source frames.
                bp=info['pts'];lo=int(np.searchsorted(bp,int(bp[seed])-250000));hi=int(np.searchsorted(bp,int(bp[seed])+250001));best=None
                for j in range(lo,min(hi,len(bp))):
                    g=geometry(q,info['features'].get(j),strict)
                    if g and (best is None or (g['inliers'],g['ratio'])>(best[0]['inliers'],best[0]['ratio'])):best=(g,j)
                if best:proposals.append((info,int(bp[best[1]])-int(ap[cursor])+2))
        choices=[];seen=set()
        for info,offset in proposals:
            key=(info['asset']['id'],offset)
            if key in seen:continue
            seen.add(key)
            for l,r,good,mapping,ratios in verify(info,offset,cursor):
                if l!=cursor:continue
                choices.append((r,info,offset,good,mapping,ratios))
        choices.sort(key=lambda c:(-c[0],-float(c[3][cursor:c[0]].mean()),-float(np.mean(c[5]))))
        if not choices:cursor+=1
        else:
            best_end=choices[0][0]
            for n,(right,info,offset,good,mapping,ratios) in enumerate([v for v in choices if v[0]>=best_end][:3]):
                right=min(right,best_end);start=int(ap[cursor]);stop=min(int(ap[right]) if right<len(ap) else info['aDuration'],search['aEndUs'])
                if stop+offset>info['asset']['durationUs']:continue
                candidates.append(dict(id=f'{job}-{hashlib.sha256(region["id"].encode()).hexdigest()[:12]}-{len(candidates)}',matchRunId=job,regionId=region['id'],aStartUs=start,aEndUs=stop,sourceAssetId=info['asset']['id'],sourceInUs=start+offset,sourceOutUs=stop+offset,mapping=[p for p in mapping if p['aUs']<stop],reviewReasons=['region_geometry_verified']+(['alternative_candidate'] if n else []),eligibleForDraft=True,reviewState='pending',rawScores=dict(local_inlier_ratio=float(np.mean(ratios)),matched_frame_ratio=float(good[cursor:right].mean()),matched_frames=int(good[cursor:right].sum()),total_frames=right-cursor,unit_offset_us=offset)))
            occupied[cursor:best_end]=True;cursor=best_end
        progress((cursor-begin)/max(1,end-begin))
    gaps=[dict(aStartUs=int(ap[l]),aEndUs=min(int(ap[r]) if r<len(ap) else sources[0]['aDuration'],search['aEndUs']),reason='region_unmatched:'+region['id']) for l,r in matched_ranges((np.arange(len(ap))>=begin)&(np.arange(len(ap))<end)&~occupied,ap,sources[0]['aDuration'],1,0)]
    return candidates,gaps

def main():
    req=read(sys.argv[1]);payload=req['payload'];organized='jobDir' in payload
    root=Path(payload['jobDir']) if organized else Path(payload['jobRoot'])/req['jobId']
    root.mkdir(parents=True,exist_ok=True);sequence=0;last_emit=0
    def emit(kind,stage,completed=0,**kwargs):
        nonlocal sequence,last_emit
        if kind=='progress' and time.monotonic()-last_emit<.15:return
        last_emit=time.monotonic();sequence+=1;print(json.dumps(dict(type=kind,stage=stage,completed=completed,total=4,sequence=sequence,workerPid=os.getpid(),jobId=req['jobId'],requestId=req['requestId'],projectId=req['projectId'],revision=req['revision'],**kwargs)),flush=True)
    try:
        cv2.setNumThreads(4);search=payload['region'];a=payload['reference'];assets=payload['sources'];settings=payload['settings']
        if not 0<=search['aStartUs']<search['aEndUs']<=a['durationUs']:raise ValueError('Invalid region time range')
        if not assets or not 1<=len(search['regions'])<=12:raise ValueError('Select at least one region and B source')
        cache=Path(payload['cacheRoot'])/'regions';sources=[]
        refs=CacheReferences(root/'resume'/'shared-refs.json' if organized else None)
        stats=dict(frameHits=0,frameMisses=0,featureHits=0,featureMisses=0,regionHits=0,regionMisses=0,analysisHit=False,legacyImports=0,searchedFrames=0,verifiedFrames=0)
        all_assets=[a,*assets]
        for asset in all_assets:
            emit('progress','validate',0,progress=0,message='核对区域匹配素材：'+Path(asset['path']).name)
            if digest(asset['path'])!=asset['sha256']:raise ValueError('Source content changed: '+asset['id'])
        ap=np.asarray(read(a['ptsPath']),dtype=np.int64)
        scope=payload.get('scope');spans=[]
        for span in scope['ranges'] if scope else [search]:
            left=max(search['aStartUs'],span['aStartUs']);right=min(search['aEndUs'],span['aEndUs'])
            if left<right:spans.append(dict(aStartUs=left,aEndUs=right))
        if not spans:raise ValueError('No unmatched frames in the selected A range')
        # This layout change leaves the region-search algorithm unchanged.
        results=RegionResults(cache,a,assets,settings,WIDTH,FEATURES,__file__,'7c8f635aecb04f7dcc4c49ccd3923776984c245af30195c5f4a1be6f9b9a7ad4')
        work=[]
        for region in search['regions']:
            for span in spans:
                file=results.file(region,span,search['strictness']);saved=results.restore(file)
                refs.add('matching/regions/'+file.relative_to(cache).as_posix())
                work.append(dict(region=region,span=span,file=file,saved=saved))
                stats['regionHits' if saved is not None else 'regionMisses']+=1
        pending=[item for item in work if item['saved'] is None]
        stats['analysisHit']=not pending
        def feature_stats(f):
            stats['frameHits']+=f.hit_frames;stats['frameMisses']+=f.miss_frames
            stats['featureHits']+=int(f.hit_frames>0);stats['featureMisses']+=int(f.miss_frames>0)
        if pending:
            for i,b in enumerate(assets):
                refs.add('matching/regions/features-v2/'+feature_key(b,None,WIDTH,FEATURES))
                def progress(value,hit):emit('progress','regionFeatures',1,progress=2+53*(i+value)/len(assets),message=('复用' if hit else '提取')+f' B 局部特征 · {i+1}/{len(assets)} · {value:.0%}')
                bp=np.asarray(read(b['ptsPath']),dtype=np.int64);bf=extract(b,bp,cache,payload['ffmpeg'],progress);feature_stats(bf);index,frames=make_index(bf,bp)
                sources.append(dict(asset=b,pts=bp,features=bf,index=index,indexFrames=frames,aDuration=a['durationUs']))
        features={};candidates=[];gaps=[]
        for i,item in enumerate(work):
            region,span=item['region'],item['span'];lo=55+40*i/len(work);step=40/len(work)
            if item['saved'] is not None:
                data=item['saved'];emit('cache','regionTracking',3,progress=lo+step,message='复用区域搜索结果 · '+region['name'])
            else:
                if region['id'] not in features:
                    ranges=[v['span'] for v in pending if v['region']['id']==region['id']]
                    refs.add('matching/regions/features-v2/'+feature_key(a,region,WIDTH,FEATURES))
                    af=extract(a,ap,cache,payload['ffmpeg'],lambda value,hit:emit('progress','regionMask',2,progress=lo+step*.25*value,message=('复用' if hit else '提取')+' A 选区特征 · '+region['name']),region,ranges=ranges)
                    feature_stats(af);features[region['id']]=af
                local={**search,**span}
                found,missing=search_region(region,local,ap,features[region['id']],sources,settings,req['jobId'],lambda value:emit('progress','regionTracking',3,progress=lo+step*(.25+.75*value),message='连续来源核验 · '+region['name']),stats)
                results.save(item['file'],found,missing);data=dict(candidates=found,gaps=missing)
            for c in data['candidates']:
                c.update(id=f'{req["jobId"]}-{hashlib.sha256(region["id"].encode()).hexdigest()[:12]}-{len(candidates)}',matchRunId=req['jobId'],regionId=region['id'],reviewState='pending')
                candidates.append(c)
            for gap in data['gaps']:gap['reason']='region_unmatched:'+region['id'];gaps.append(gap)
        emit('progress','verify',4,progress=97,message='复核素材并保存区域报告')
        for asset in all_assets:
            if digest(asset['path'])!=asset['sha256']:raise ValueError('Source changed during region matching')
        report=Path(payload['reportPath']) if organized else root/'match-run.json'
        result=dict(id=req['jobId'],projectId=req['projectId'],revision=req['revision'],engine=dict(name='ORB-region-affine',sourceHash=digest(__file__)),settings=settings,region=search,cache=stats,**({'scope':scope} if scope else {}),inputFingerprints={a['id']:a['sha256'] for a in all_assets},status='completed',candidates=candidates,gaps=gaps,rawCandidatesPath=str(report))
        json_atomic(report,result);emit('completed','report',4,progress=100,message='区域匹配完成，新增音频采用后默认静音');return 0
    except Exception as error:traceback.print_exc(file=sys.stderr);emit('failed','worker',error=str(error));return 1

if __name__=='__main__':sys.exit(main())
