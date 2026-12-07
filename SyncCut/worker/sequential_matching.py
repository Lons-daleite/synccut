"""Locate a seed in the B set, then follow its fixed 1x source forward.

Following still checks every frame. Only the expensive all-source lookup is
skipped for frames already supported by a continuous block.
"""
import csv
import json
import numpy as np
import frame_features as builtin_features
from match_cache import token, digest, copy_atomic, json_atomic

COARSE_FILE = 'coarse_match_results2.csv'


def extend(query, ap, duration, informative, pixels, bp, source_duration,
           begin, end, offset, limit, coverage, max_gap):
    """Farthest matching endpoint before a long hole; check whole-prefix ratio."""
    count=0;best=begin;best_count=0;loss_sum=0.;best_loss=0.;last_good=begin
    for first in range(begin,end,128):
        last=min(first+128,end);targets=ap[first:last]+offset
        indices=np.searchsorted(bp,targets,side='right')-1
        stops=np.r_[ap[first+1:last],ap[last] if last<len(ap) else duration]
        valid=(targets>=0)&(targets+stops-ap[first:last]<=source_duration)&(indices>=0)&(indices<len(bp))
        losses=np.abs(np.asarray(query[first:last],dtype=np.int16)-np.asarray(pixels[np.clip(indices,0,len(bp)-1)],dtype=np.int16)).mean(axis=(1,2))
        good=valid&informative[first:last]&(losses<=limit+1e-6)
        for local,passed in enumerate(good):
            i=first+local
            if not valid[local]:return best,best_count,best_loss
            if passed:
                count+=1;loss_sum+=float(losses[local]);last_good=i+1
                if count/(i+1-begin)+1e-12>=coverage:
                    best=i+1;best_count=count;best_loss=loss_sum/count
            else:
                stop=int(ap[i+1]) if i+1<len(ap) else duration
                # A later good frame may bridge an exactly-max_gap hole.
                if stop-int(ap[last_good] if last_good<len(ap) else duration)>max_gap:
                    return best,best_count,best_loss
    return best,best_count,best_loss


def search_sequential(artifacts,a,sources,aliases,ranges,load_pts,cache,progress,settings,*,frame_features=builtin_features):
    from partial_matching import active_indices
    ap=np.asarray(load_pts(a),dtype=np.int64)
    ranges=ranges if ranges is not None else [dict(aStartUs=0,aEndUs=a['durationUs'])]
    selected=active_indices(ap,ranges)
    params={k:settings[k] for k in ['frameSimilarity','segmentCoverage','maxGapUs']}
    version=digest(__file__)
    folder=cache.root/'tracking'/token(dict(base=cache.analysis_key,version=version,params=params,ranges=ranges))
    destination=artifacts/COARSE_FILE
    cache.stats.update(searchedFrames=0,trackedFrames=0,seedCacheHits=0,trackingHit=False)
    if cache.valid(folder,['coarse.csv','counts.json']):
        copy_atomic(folder/'coarse.csv',destination)
        counts=json.loads((folder/'counts.json').read_text())
        cache.stats.update(analysisHit=True,trackingHit=True,trackedFrames=counts['trackedFrames'])
        progress.send(86,'复用已完成的匹配搜索');return
    # Retrieval semantics changed: old global-top-20 hints are incomplete for
    # multiple sources. Frame and feature caches remain reusable.
    seeds_folder=cache.root/'seeds'/token(dict(base=cache.analysis_key,retrieval=version))
    neighbors={}
    if cache.valid(seeds_folder,['neighbors.json']):
        neighbors=json.loads((seeds_folder/'neighbors.json').read_text())
    query_keys=frame_features.read(artifacts/'reference')
    query=np.load(artifacts/'reference/compact_frames.npy',mmap_mode='r')
    informative=~frame_features.low_information(query)
    info={};databases={};by_id={s['id']:s for s in sources}
    for alias,id in aliases.items():
        info[alias]=(by_id[id],np.asarray(load_pts(by_id[id]),dtype=np.int64),np.load(artifacts/alias/'compact_frames.npy',mmap_mode='r'))
        databases[alias]=frame_features.read(artifacts/alias)
        if len(databases[alias]) != len(info[alias][1]):
            raise ValueError('Source features do not match its frame index')
    if len(query_keys) != len(ap):
        raise ValueError('Reference features do not match its frame index')
    limit=255*(1-float(settings['frameSimilarity'])/100);coverage=float(settings['segmentCoverage'])/100
    max_gap=int(settings['maxGapUs']);processed=0;coarse=[]
    multiple=len(sources)>1
    query_means=query.reshape(len(query),8,8,8,8).mean(axis=(2,4),dtype=np.float32)
    cuts=np.r_[False,np.abs(np.diff(query_means,axis=0)).mean(axis=(1,2))>12]
    def retrieve(frame):
        packed=query_keys[frame:frame+1];found=[]
        for alias,db in databases.items():
            ds,ids=frame_features.search(db,packed,k=32 if multiple else 20)
            hits=[]
            for distance,index in zip(ds[0],ids[0]):
                hit=dict(original_video_name=alias,original_frame_number=int(index),
                    original_timestamp_ms=int(info[alias][1][index])/1000,phash_distance=int(distance))
                if multiple:
                    pixel=info[alias][2][index]
                    hit['seed_pixel_mae']=float(np.abs(query[frame].astype(np.int16)-pixel.astype(np.int16)).mean())
                hits.append(hit)
            if multiple:
                # Compare pixels before choosing diverse positions within each B.
                # Every B owns its quota; neighbouring frames cannot fill it.
                kept=[]
                for hit in sorted(hits,key=lambda h:(h['seed_pixel_mae'],h['phash_distance'],h['original_frame_number'])):
                    if any(abs(hit['original_timestamp_ms']-old['original_timestamp_ms'])<80 for old in kept):continue
                    kept.append(hit)
                    if len(kept)==3:break
                hits=kept
            found.extend(hits)
        return found
    for scope in ranges:
        begin=int(np.searchsorted(ap,scope['aStartUs']));end=int(np.searchsorted(ap,scope['aEndUs']))
        while end>begin and (int(ap[end]) if end<len(ap) else a['durationUs'])>scope['aEndUs']:end-=1
        cursor=begin
        while cursor<end:
            best_end=cursor;best_score=float('inf');walked=[]
            if informative[cursor]:
                key=str(cursor)
                hits=neighbors.get(key)
                if hits is None:
                    hits=retrieve(cursor)
                    cache.stats['searchedFrames']+=1
                else:cache.stats['seedCacheHits']+=1
                neighbors[key]=hits
                tested=set()
                for hit in hits:
                    alias=hit['original_video_name'];source,bp,pixels=info[alias];index=int(hit['original_frame_number'])
                    bstep=int(np.median(np.diff(bp))) if len(bp)>1 else source['durationUs']
                    astep=int(ap[cursor+1]-ap[cursor]) if cursor+1<len(ap) else a['durationUs']-int(ap[cursor])
                    quantum=max(1,min(astep,bstep)//4)
                    phases=[0] if len(bp)>1 and len(ap)>1 and abs(bstep-astep)<=1 and np.ptp(np.diff(bp))<=1 and np.ptp(np.diff(ap))<=1 else [0,quantum,2*quantum,3*quantum]
                    hit_end=cursor
                    if multiple:
                        if hit.get('seed_pixel_mae',float('inf'))<=limit+1e-6:walked.append((hit,cursor+1))
                        continue
                    for phase in phases:
                        offset=int(bp[index]-ap[cursor]+phase+2);identity=(alias,offset)
                        if identity in tested:continue
                        tested.add(identity)
                        # Verify the seed before walking a proposed source.
                        if float(np.abs(np.asarray(query[cursor],dtype=np.int16)-np.asarray(pixels[index],dtype=np.int16)).mean())>limit+1e-6:continue
                        stop,matched,score=extend(query,ap,a['durationUs'],informative,pixels,bp,source['durationUs'],cursor,end,offset,limit,coverage,max_gap)
                        hit_end=max(hit_end,stop)
                        if stop>cursor and (score<best_score-1e-6 or abs(score-best_score)<=1e-6 and stop>best_end):best_end=stop;best_score=score
                    walked.append((hit,hit_end))
                # Searching proposes locations, never deletes a shorter valid B.
                usable=[hit for hit,stop in walked if stop>cursor]
                coarse.append(dict(edited_frame_number=cursor, edited_timestamp_ms=int(ap[cursor])/1000, top_n_matches=json.dumps(usable)))
            advance=max(cursor+1,best_end)
            if multiple:
                advance=min(end,max(cursor+1,int(np.searchsorted(ap,ap[cursor]+500000))))
                changes=np.flatnonzero(cuts[cursor+1:advance])
                if len(changes):advance=cursor+1+int(changes[0])
                # Also re-search before a previously plausible source degrades.
                if informative[cursor] and usable and advance>cursor+1:
                    hit=min(usable,key=lambda h:h['seed_pixel_mae'])
                    source,bp,pixels=info[hit['original_video_name']]
                    offset=int(bp[hit['original_frame_number']]-ap[cursor]+2)
                    targets=ap[cursor+1:advance]+offset
                    indices=np.searchsorted(bp,targets,side='right')-1
                    losses=np.abs(query[cursor+1:advance].astype(np.int16)-pixels[np.clip(indices,0,len(bp)-1)].astype(np.int16)).mean(axis=(1,2))
                    bad=np.flatnonzero((targets<0)|(targets>=source['durationUs'])|(losses>min(limit,hit['seed_pixel_mae']+8)))
                    if len(bad):advance=cursor+1+int(bad[0])
            cache.stats['trackedFrames']+=max(0,advance-cursor-1)
            processed+=advance-cursor;cursor=advance
            progress.send(72+14*processed/max(1,len(selected)),f'搜索相似画面 · {processed:,} / {len(selected):,} 帧',processedFrames=processed,totalFrames=len(selected))
    columns=['edited_frame_number','edited_timestamp_ms','top_n_matches']
    with destination.open('w',encoding='utf-8',newline='') as stream:
        writer=csv.DictWriter(stream,fieldnames=columns);writer.writeheader();writer.writerows(coarse)
    temp=artifacts/'seed-neighbors.json';json_atomic(temp,neighbors)
    cache.store(seeds_folder,{'neighbors.json':temp});temp.unlink()
    counts=artifacts/'tracking-counts.json';json_atomic(counts,dict(trackedFrames=cache.stats['trackedFrames']))
    cache.store(folder,{'coarse.csv':destination,'counts.json':counts})
    if not cache.stats['searchedFrames'] and cache.stats['seedCacheHits']:cache.stats['analysisHit']=True
