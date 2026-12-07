"""User-adjustable 1x block verification over compact grayscale frames.

The upstream matcher supplies offset hypotheses, not an edit decision. Every
output block is rechecked at one fixed offset, including frames inside a gap.
"""
from bisect import bisect_left, bisect_right
import hashlib
import cv2
import numpy as np


def pixel_mean_abs_difference(a_pixels, b_pixels):
    """Compute the per-frame MAE without widening the compact pixels."""
    if (a_pixels.dtype == b_pixels.dtype == np.uint8
            and a_pixels.shape[1:] == b_pixels.shape[1:] == (64, 64)):
        # Byte differences fit in uint8, and 4096 differences fit in int32.
        differences = cv2.absdiff(a_pixels.reshape(-1, 4096), b_pixels.reshape(-1, 4096))
        sums = cv2.reduce(differences, 1, cv2.REDUCE_SUM, dtype=cv2.CV_32S)
        return sums[:, 0] / 4096
    return np.abs(np.asarray(a_pixels, dtype=np.int16)
                  - np.asarray(b_pixels, dtype=np.int16)).mean(axis=(1, 2))


def stable_range(good, pts, duration, begin, end, coverage):
    """Trim weak edges using up to one second of actual presentation time."""
    counts = np.r_[0, np.cumsum(good, dtype=np.int64)]
    stops = np.r_[pts[1:], duration]
    left, right = begin, end
    while left < right:
        edge = min(right, int(np.searchsorted(pts, pts[left] + 1000000)))
        if (counts[edge] - counts[left]) / (edge - left) + 1e-12 >= coverage:
            break
        left += 1
    while right > left:
        edge = max(left, int(np.searchsorted(pts, stops[right - 1] - 1000000)))
        if (counts[right] - counts[edge]) / (right - edge) + 1e-12 >= coverage:
            break
        right -= 1
    return left, right


def continuous_hypotheses(hypotheses, pts):
    """Choose one fixed phase per overlapping, one-source-frame neighbourhood.

    Membership is measured against the original anchor, so neighbouring phases
    cannot form a chain that drifts through the source. Keep uncovered edges.
    """
    sources={}
    for h in hypotheses:sources.setdefault(h['source']['id'],[]).append(h)
    if len(sources)>1:
        return [h for source in sources.values() for h in continuous_hypotheses(source,pts)]
    ordered = sorted(hypotheses, key=lambda h: (-(h['end']-h['begin']), h['score'], h['offset']))
    ranks_by_offset = {}
    for rank, h in enumerate(ordered):
        ranks_by_offset.setdefault(h['offset'], []).append(rank)
    offsets = sorted(ranks_by_offset)
    remaining = [True] * len(ordered)
    selected = []
    for rank, anchor in enumerate(ordered):
        if not remaining[rank]:
            continue
        mid = (int(pts[anchor['begin']]) + int(pts[anchor['end']-1])) // 2 + anchor['offset']
        bp = anchor['bp']
        frame = min(max(int(np.searchsorted(bp, mid, side='right'))-1, 0), len(bp)-1)
        step = int(bp[frame+1]-bp[frame]) if frame+1 < len(bp) else anchor['source']['durationUs']-int(bp[frame])
        first = bisect_left(offsets, anchor['offset'] - step)
        last = bisect_right(offsets, anchor['offset'] + step)
        # Restore the original priority order for equal pixel scores and offsets.
        nearby = sorted(i for offset in offsets[first:last] for i in ranks_by_offset[offset]
                        if i > rank and remaining[i])
        family = [anchor]
        rest = []
        for i in nearby:
            h = ordered[i]
            if h['begin'] <= anchor['begin'] and h['end'] >= anchor['end']:
                family.append(h)
                remaining[i] = False
            else:
                rest.append(i)
        # All members cover this same interval. Compare full-pixel scores here.
        best = min(family, key=lambda h: (float(h['losses'][anchor['begin']:anchor['end']].mean()), h['offset']))
        selected.append(best)
        # Suppress contained phases only. A different position or a distinct
        # interval remains available to win an actual cut or source change.
        for i in rest:
            h = ordered[i]
            if h['begin'] >= best['begin'] and h['end'] <= best['end']:
                remaining[i] = False
    return selected


def consolidate_pieces(pieces, hypotheses, pts, duration, max_gap, limit):
    """Re-elect a fixed position over continuous runs of the same source.

    Local best phases are hints. A stitched collection of phases is not a 1x
    candidate. Compare complete fixed positions over the shared interval.
    Only use the existing reliable-match MAE (6) for this longer re-election.
    Other-source cuts and unsupported intervals stay as explicit barriers.
    """
    runs=[]
    for begin,end,(choice,ambiguous) in pieces:
        source=hypotheses[choice]['source']['id']
        if runs and runs[-1][1]==begin and runs[-1][2]==source and runs[-1][3]==ambiguous:
            runs[-1][1]=end
        else:
            runs.append([begin,end,source,ambiguous])
    replacements=[]
    anchors={}
    indexed_sources={}
    for index,h in enumerate(hypotheses):
        source=h['source']['id']
        indexed_sources.setdefault(source,[]).append((index,h))
        mask=h['good']&(h['losses']<=min(limit,12.75))
        mask[:h['begin']]=False;mask[h['end']:]=False
        for begin,end in matched_ranges(mask,pts,duration,.9,max_gap,True):
            if float(h['losses'][begin:end].mean())<=6:anchors.setdefault(source,[]).append((begin,end,h))
    for source_anchors in anchors.values():
        source_anchors.sort(key=lambda item: (item[0]-item[1],item[2]['score']))
    for left,right,source,ambiguous in runs:
        if ambiguous:continue
        remaining=[(left,right)]
        for first,last,anchor in anchors.get(source,[]):
            if first>=right or last<=left:continue
            for begin,end in remaining[:]:
                start,stop=max(begin,first),min(end,last)
                if stop-start<2 or float(anchor['losses'][start:stop].mean())>6:continue
                options=[(float(h['losses'][start:stop].mean()),index) for index,h in indexed_sources[source] if h['begin']<=start and h['end']>=stop]
                _,choice=min(options)
                replacements.append((start,stop,choice))
                remaining.remove((begin,end))
                if begin<start:remaining.append((begin,start))
                if stop<end:remaining.append((stop,end))
    # Apply non-overlapping replacements to the original frame-aligned pieces.
    result=[]
    for left,right,(choice,ambiguous) in pieces:
        bounds={left,right}
        overlaps=[r for r in replacements if r[0]<right and r[1]>left]
        for begin,end,_ in overlaps:bounds.update((max(left,begin),min(right,end)))
        edges=sorted(bounds)
        for begin,end in zip(edges,edges[1:]):
            replacement=next((r for r in overlaps if r[0]<=begin and r[1]>=end),None)
            key=(replacement[2],False) if replacement else (choice,ambiguous)
            if result and result[-1][1]==begin and result[-1][2]==key:result[-1]=(result[-1][0],end,key)
            else:result.append((begin,end,key))
    return result


def matched_ranges(mask, pts, duration, coverage, max_gap, prefer_long=False, blocked=None):
    """Join short holes only while the joined block meets the frame-count ratio."""
    changes=np.flatnonzero(np.diff(np.r_[False,mask,False].astype(np.int8)))
    runs=list(zip(changes[::2],changes[1::2]));joined=[]
    if prefer_long and runs:
        # Evaluate the whole connected interval before shorter prefixes. A
        # brief early hole can fail a prefix ratio and still pass the final
        # whole-block ratio once the subsequent matching frames are included.
        groups=[]
        for begin,end in runs:
            if groups:
                right=groups[-1][-1][1]
                gap=int(pts[begin]-(pts[right] if right<len(pts) else duration))
                barrier=blocked is not None and blocked[right:begin].any()
                if gap<=max_gap and not barrier:groups[-1].append((begin,end));continue
            groups.append([(begin,end)])
        counts=np.r_[0,np.cumsum(mask,dtype=np.int64)]
        for group in groups:
            starts=np.asarray([r[0] for r in group]);ends=np.asarray([r[1] for r in group])
            start_scores=counts[starts]-coverage*starts
            end_scores=counts[ends]-coverage*ends
            suffix=np.maximum.accumulate(end_scores[::-1])[::-1]
            far=np.searchsorted(-suffix,-start_scores-1e-9,side='right')-1
            windows=[(int(start),int(ends[max(i,j)])) for i,(start,j) in enumerate(zip(starts,far))]
            used=np.zeros(group[-1][1]-group[0][0],dtype=bool);origin=group[0][0]
            for begin,end in sorted(windows,key=lambda r:(-(r[1]-r[0]),r[0])):
                if used[begin-origin:end-origin].any():continue
                joined.append((begin,end));used[begin-origin:end-origin]=True
            remaining=mask[origin:group[-1][1]]&~used
            edges=np.flatnonzero(np.diff(np.r_[False,remaining,False].astype(np.int8)))
            joined.extend((int(origin+b),int(origin+e)) for b,e in zip(edges[::2],edges[1::2]))
        return sorted(joined)
    for begin,end in runs:
        if joined:
            left,right=joined[-1]
            gap=int(pts[begin]-(pts[right] if right<len(pts) else duration))
            barrier=blocked is not None and blocked[right:begin].any()
            if gap<=max_gap and not barrier and np.count_nonzero(mask[left:end])/(end-left)+1e-12>=coverage:
                joined[-1]=(left,end);continue
        joined.append((begin,end))
    return joined


def coverage_candidates(raw,artifacts,a,sources,aliases,job_id,settings,load_pts,active_ranges=None, *,
                        extra_offsets=None, verified_blocks=None, selection_comparison=None,
                        measure_recall=None, compare_edge_extensions=False, sequence_quotas=(),
                        compare_continuity=False):
    from frame_features import low_information as low_information_frames
    similarity=float(settings['frameSimilarity']);coverage=float(settings['segmentCoverage'])/100
    max_gap=int(settings['maxGapUs'])
    if not 1<=similarity<=100 or not .01<=coverage<=1 or not 0<=max_gap<=5000000:
        raise ValueError('Invalid matching settings')
    limit=255*(1-similarity/100)
    ap=np.asarray(load_pts(a),dtype=np.int64)
    frame_ends=np.r_[ap[1:],a['durationUs']]
    active=np.ones(len(ap),dtype=bool) if active_ranges is None else np.zeros(len(ap),dtype=bool)
    if active_ranges is not None:
        for r in active_ranges:active|=(ap>=r['aStartUs'])&(frame_ends<=r['aEndUs'])
    active_ids=np.flatnonzero(active)
    if not len(active_ids):return {'candidates':[],'gaps':[]}
    query=np.load(artifacts/'reference/compact_frames.npy',mmap_mode='r')
    if len(query)!=len(ap):raise ValueError('A compact frames do not match PTS')
    def block_means(frames):
        n,height,width=frames.shape
        return frames.reshape(n,8,height//8,8,width//8).mean(axis=(2,4),dtype=np.float32)
    query_means=block_means(query)
    informative=~low_information_frames(query)
    active_pts = ap[active_ids]
    active_durations = frame_ends[active_ids] - active_pts
    active_query_means = query_means[active_ids]
    active_informative = informative[active_ids]
    blocked = ~active
    reverse={v:k for k,v in aliases.items()};hypotheses=[];source_info=[]
    astep=int(np.median(np.diff(ap))) if len(ap)>1 else a['durationUs']
    prefer=True
    # Neighbouring offsets often map part of A to the same frames in B. Store
    # just the last measured B index and MAE per A frame for the current source.
    cached_source = None
    cached_indices = np.empty_like(ap)
    cached_losses = np.empty(len(ap), dtype=np.float32)

    def measure_pixels(pixels, indices, frame_ids, losses):
        if not len(frame_ids):
            return
        source_ids = indices[frame_ids]
        missing = frame_ids[cached_indices[frame_ids] != source_ids]
        for first in range(0, len(missing), 128):
            selected = missing[first:first+128]
            b_indices = indices[selected]
            cached_losses[selected] = pixel_mean_abs_difference(query[selected], pixels[b_indices])
            cached_indices[selected] = b_indices
        losses[frame_ids] = cached_losses[frame_ids]

    def verify(info,offset):
        nonlocal cached_source
        source,bp,pixels,pixel_means=info['source'],info['bp'],info['pixels'],info['means']
        if offset in info['tested']:return []
        info['tested'].add(offset)
        targets=active_pts+offset;local=np.searchsorted(bp,targets,side='right')-1
        local_valid=(targets>=0)&(targets+active_durations<=source['durationUs'])
        eligible = np.flatnonzero(local_valid & active_informative)
        if not len(eligible):
            return []
        signature=hashlib.sha256(local.tobytes()+local_valid.tobytes()).digest()
        if signature in info['phases']:return []
        info['phases'].add(signature)
        # A fixed offset is only feasible where both presentation timelines overlap.
        lower = np.abs(active_query_means[eligible] - pixel_means[local[eligible]]).mean(axis=(1, 2))
        possible = active_ids[eligible[lower <= limit+1e-3]]
        if not len(possible):
            return []
        indices = np.zeros(len(ap), dtype=np.int64)
        indices[active_ids] = local
        losses = np.full(len(ap), np.inf, dtype=np.float32)
        if info is not cached_source:
            cached_source = info
            # searchsorted can produce -1 for a frame before B starts.
            cached_indices.fill(-2)
        measure_pixels(pixels, indices, possible, losses)
        good=losses<=limit+1e-6
        runs=matched_ranges(good,ap,a['durationUs'],coverage,max_gap,prefer,blocked)
        for begin,end in runs:
            missing=np.flatnonzero(~good[begin:end])+begin
            measure_pixels(pixels, indices, missing, losses)
        return [{'source':source,'bp':bp,'pixels':pixels,'offset':offset,'indices':indices,'losses':losses,'good':good,'begin':begin,'end':end,'score':float(losses[begin:end][good[begin:end]].mean())}
                for begin,end in runs]
    for source in sources:
        bp=np.asarray(load_pts(source),dtype=np.int64)
        pixels=np.load(artifacts/reverse[source['id']]/'compact_frames.npy',mmap_mode='r')
        if len(pixels)!=len(bp):raise ValueError('B compact frames do not match PTS')
        pixel_means=block_means(pixels)
        info={'source':source,'bp':bp,'pixels':pixels,'means':pixel_means,'tested':set(),'phases':set()};source_info.append(info)
        bstep=int(np.median(np.diff(bp))) if len(bp)>1 else source['durationUs']
        quantum=max(1,min(astep,bstep)//4)
        offsets=[m['sourceUs']-m['aUs'] for c in raw['candidates'] if c['sourceAssetId']==source['id'] for m in c['mapping']]
        if not offsets:continue
        bins,counts=np.unique(np.rint(np.asarray(offsets)/quantum).astype(np.int64),return_counts=True)
        # Suppress neighbouring peaks; test sub-frame phases around each peak.
        centers=[]
        for index in np.argsort(-counts,kind='stable'):
            center=int(bins[index])*quantum
            if not any(abs(center-kept)<=min(astep,bstep) for kept in centers):centers.append(center)
            if raw.get('hypothesisLimit') and len(centers)>=raw['hypothesisLimit']:break
        seeds={center+shift+2 for center in centers for shift in [0,quantum,2*quantum,3*quantum,4*quantum]}
        seeds.add(0)
        for offset in sorted(seeds):
            hypotheses.extend(verify(info,offset))
    if extra_offsets:
        for info in source_info:
            for offset in extra_offsets.get(info['source']['id'], ()):
                hypotheses.extend(verify(info, offset))
    if prefer:
        from continuity_search import adaptive_shot_cuts, propose_offsets
        shot_cuts = None
        supported=np.zeros(len(ap),dtype=bool);minimum=max(2000000,4*max_gap)
        for h in hypotheses:
            end_us=int(ap[h['end']]) if h['end']<len(ap) else a['durationUs']
            if end_us-int(ap[h['begin']])>=minimum and h['score']<=min(limit,6):supported[h['begin']:h['end']]=True
        for begin,end in matched_ranges(active&~supported,ap,a['durationUs'],1,0):
            stop=int(ap[end]) if end<len(ap) else a['durationUs']
            if stop-int(ap[begin])<minimum or not informative[begin:end].any():continue
            if shot_cuts is None:
                shot_cuts = adaptive_shot_cuts(query_means)
            windows=[(begin,end)]
            if stop-int(ap[begin])>8000000:windows.extend([(begin,(begin+end)//2),((begin+end)//2,end)])
            for info in source_info:
                for left,right in windows:
                    for offset in propose_offsets(query_means,ap,info['means'],info['bp'],left,right,
                                                  info['source']['durationUs'],shot_cuts=shot_cuts):
                        hypotheses.extend(verify(info,offset))
    raw_hypotheses = hypotheses if measure_recall is not None else None
    hypotheses = continuous_hypotheses(hypotheses, ap)
    if selection_comparison is not None:
        from time import perf_counter
        from global_selection import equivalent_positions, select_global

        started_selection = perf_counter()
        global_blocks = select_global(hypotheses, ap, a['durationUs'], active, coverage, max_gap, limit)
        selection_comparison.update(globalSeconds=perf_counter()-started_selection,
                                    verifiedHypotheses=len(hypotheses))
        started_selection = perf_counter()
        anchored_blocks = select_global(hypotheses, ap, a['durationUs'], active, coverage, max_gap, limit,
                                        anchored=True)
        selection_comparison['anchoredSeconds'] = perf_counter()-started_selection
        if sequence_quotas:
            sequence_variants = {}
            selection_comparison['sequenceStats'] = sequence_stats = {}
            for quota in sequence_quotas:
                started_selection = perf_counter()
                stats = dict(retainedHistogram=[0] * (quota + 1))
                sequence_variants[quota] = select_global(
                    hypotheses, ap, a['durationUs'], active, coverage, max_gap, limit, anchored=True,
                    sequence_quota=quota, sequence_stats=stats)
                stats['seconds'] = perf_counter()-started_selection
                sequence_stats[str(quota)] = stats
        started_selection = perf_counter()
        repaired_blocks = select_global(hypotheses, ap, a['durationUs'], active, coverage, max_gap, limit,
                                        anchored=True, repair_boundaries=True)
        selection_comparison['boundarySeconds'] = perf_counter()-started_selection
        if compare_continuity:
            from continuity_review import review_continuity

            bounds = np.r_[ap, a['durationUs']]
            if shot_cuts is None:
                shot_cuts = adaptive_shot_cuts(query_means)
            continuation_variants = {}
            selection_comparison['continuityStats'] = continuity_stats = {}
            baselines = [('', anchored_blocks)]
            if 8 in sequence_quotas:
                baselines.append(('sequence8', sequence_variants[8]))
            for prefix, baseline in baselines:
                variants = (('GapBridge', False), ('DelayedSwitch', True)) if prefix else (
                    ('gapBridge', False), ('delayedSwitch', True))
                for suffix, switches in variants:
                    name = prefix + suffix
                    started_selection = perf_counter()
                    pool, blocks, stats = review_continuity(
                        hypotheses, baseline, bounds, active, query, informative, shot_cuts,
                        coverage, max_gap, limit, switches=switches)
                    continuation_variants[name] = pool, blocks
                    continuity_stats[name] = dict(stats, seconds=perf_counter()-started_selection)
        if compare_edge_extensions:
            from global_selection import CONFLICT_LOSS
            from recall_refinement import extend_selected_boundaries

            bounds = np.r_[ap, a['durationUs']]
            edge_variants = {}
            selection_comparison['edgeExtensionStats'] = edge_stats = {}
            for name, threshold in [('edgeExtension', limit), ('strictEdgeExtension', min(limit, CONFLICT_LOSS))]:
                started_selection = perf_counter()
                edge_variants[name], diagnostics = extend_selected_boundaries(
                    hypotheses, repaired_blocks, bounds, active, threshold)
                edge_stats[name] = dict(diagnostics, maxMae=threshold, seconds=perf_counter()-started_selection)
        if measure_recall is not None:
            from recall_refinement import keep_boundary_phases, retry_gaps

            bounds = np.r_[ap, a['durationUs']]
            started_selection = perf_counter()
            retained = keep_boundary_phases(raw_hypotheses, hypotheses, repaired_blocks, bounds, active)
            phase_pool = [*hypotheses, *retained]
            phase_blocks = select_global(phase_pool, ap, a['durationUs'], active, coverage, max_gap, limit,
                                         anchored=True, repair_boundaries=True) if retained else repaired_blocks
            selection_comparison['phaseSeconds'] = perf_counter()-started_selection
            started_selection = perf_counter()
            found, retry_stats = retry_gaps(phase_pool, phase_blocks, bounds, active, informative,
                                             query_means, source_info, verify)
            retry_pool = [*phase_pool, *found]
            retry_blocks = select_global(retry_pool, ap, a['durationUs'], active, coverage, max_gap, limit,
                                          anchored=True, repair_boundaries=True) if found else phase_blocks
            selection_comparison.update(retrySeconds=perf_counter()-started_selection, gapSearch=retry_stats,
                                        retainedPhases=len(retained))
            selection_comparison['poolRecall'] = {
                name: measure_recall(pool) for name,pool in (
                    ('baseline', hypotheses), ('phase', phase_pool), ('retry', retry_pool),
                )
            }
        started_selection = perf_counter()
    # Compare every source on the SAME A interval. Sweep bounded windows and
    # hypothesis boundaries so a shorter accurate match cannot be swallowed.
    # Continuity is only a tie-break for visually indistinguishable scores.
    starts={};ends={};bounds={0,len(ap)}
    for index,h in enumerate(hypotheses):
        starts.setdefault(h['begin'],[]).append(index)
        ends.setdefault(h['end'],[]).append(index)
        bounds.update((h['begin'],h['end']))
    bounds.update(np.searchsorted(ap,np.arange(0,a['durationUs'],250000)).tolist())
    cuts=np.flatnonzero(np.abs(np.diff(query_means,axis=0)).mean(axis=(1,2))>12)+1
    bounds.update(cuts.tolist())
    bounds=sorted(bounds);live=set();pieces=[];previous=None
    for begin,end in zip(bounds,bounds[1:]):
        live.difference_update(ends.get(begin,[]));live.update(starts.get(begin,[]))
        if begin==end or not live:previous=None;continue
        ranked=[]
        for index in live:
            h=hypotheses[index];loss=h['losses'][begin:end]
            ranked.append((float(loss.mean()),index))
        ranked.sort(key=lambda item:(item[0],hypotheses[item[1]]['source']['id'],hypotheses[item[1]]['offset']))
        best=ranked[0][0]
        close=[(score,float(np.percentile(hypotheses[index]['losses'][begin:end],95)),index) for score,index in ranked if score<=best+.5]
        tail=min(item[1] for item in close)
        close=[item for item in close if item[1]<=tail+1]
        # Mean and tail quality first; continuity/length only for near ties.
        choice=min(close,key=lambda item:(item[2]!=previous,-(hypotheses[item[2]]['end']-hypotheses[item[2]]['begin']),item[0],item[1],hypotheses[item[2]]['source']['id'],hypotheses[item[2]]['offset']))[2]
        h=hypotheses[choice]
        ambiguous=any(hypotheses[index]['source']['id']!=h['source']['id'] for _,_,index in close if index!=choice)
        key=(choice,ambiguous)
        if pieces and pieces[-1][1]==begin and pieces[-1][2]==key:pieces[-1]=(pieces[-1][0],end,key)
        else:pieces.append((begin,end,key))
        previous=choice
    pieces=consolidate_pieces(pieces,hypotheses,ap,a['durationUs'],max_gap,limit)
    chosen=[];occupied=np.zeros(len(ap),dtype=bool)
    for left,right,(choice,ambiguous) in pieces:
        h=hypotheses[choice]
        # Recheck the final interval after competition split a longer block.
        mask=np.zeros(len(ap),dtype=bool);mask[left:right]=h['good'][left:right]
        for begin,end in matched_ranges(mask,ap,a['durationUs'],coverage,max_gap,True,~active):
            chosen.append((begin,end,choice,ambiguous));occupied[begin:end]=True
    if selection_comparison is not None:
        selection_comparison['localSeconds'] = perf_counter()-started_selection
    candidates=[]
    def candidate(begin,end,h,alternative=False,expand_edges=True):
        begin=int(begin);end=int(end)
        stable_begin,stable_end=stable_range(h['good'],ap,a['durationUs'],begin,end,coverage)
        # Keep up to one second of an evidenced weak edge available for manual
        # preview. Batch adoption stays inside the elected, non-overlapping core.
        if expand_edges and not alternative and float(h['losses'][begin:end].mean())<=6:
            first=max(h['begin'],int(np.searchsorted(ap,ap[begin]-1000000)))
            stop_us=int(ap[end]) if end<len(ap) else a['durationUs']
            last=min(h['end'],int(np.searchsorted(ap,stop_us+1000000)))
            if (~h['good'][first:begin]).any() or (~h['good'][end:last]).any():
                mask=np.zeros(len(ap),dtype=bool);mask[first:last]=h['good'][first:last]
                for left,right in matched_ranges(mask,ap,a['durationUs'],coverage,max_gap,True,~active):
                    if left<=begin and right>=end:
                        begin,end=int(left),int(right)
                        break
        start=int(ap[begin]);stop=int(ap[end]) if end<len(ap) else a['durationUs'];offset=h['offset']
        total_loss=0.0
        for first in range(begin,end,128):
            last=min(end,first+128)
            frame_losses = pixel_mean_abs_difference(query[first:last], h['pixels'][h['indices'][first:last]])
            total_loss += float(frame_losses.sum(dtype=np.float64))
        result={'id':f'{job_id}-block{len(candidates)}','matchRunId':job_id,'aStartUs':start,'aEndUs':stop,'sourceAssetId':h['source']['id'],'sourceInUs':start+offset,'sourceOutUs':stop+offset,'mapping':[{'aUs':int(ap[i]),'sourceUs':int(h['bp'][h['indices'][i]])} for i in range(begin,end)],'reviewReasons':['coverage_unit_speed_verified']+(['alternative_candidate'] if alternative else []),'rawScores':{'pixel_mae_mean':total_loss/(end-begin),'matched_frame_ratio':float(h['good'][begin:end].mean()),'matched_frames':int(h['good'][begin:end].sum()),'total_frames':end-begin,'unit_offset_us':offset,'pixel_p95':float(np.percentile(h['losses'][begin:end],95))},'eligibleForDraft':True}
        result['stableRange']={'aStartUs':int(ap[stable_begin]) if stable_begin<len(ap) else a['durationUs'],'aEndUs':int(ap[stable_end]) if stable_end<len(ap) else a['durationUs']}
        return result
    if selection_comparison is not None:
        selection_comparison['global'] = [
            dict(candidate(begin,end,hypotheses[choice],expand_edges=False), id=f'{job_id}-global{index}')
            for index, (begin,end,choice) in enumerate(global_blocks)
        ]
        selection_comparison['anchored'] = [
            dict(candidate(begin,end,hypotheses[choice],expand_edges=False), id=f'{job_id}-anchored{index}')
            for index, (begin,end,choice) in enumerate(anchored_blocks)
        ]
        selection_comparison['boundary'] = [
            dict(candidate(begin,end,hypotheses[choice],expand_edges=False), id=f'{job_id}-boundary{index}')
            for index, (begin,end,choice) in enumerate(repaired_blocks)
        ]
        if sequence_quotas:
            for quota, blocks in sequence_variants.items():
                selection_comparison[f'sequence{quota}'] = [
                    dict(candidate(begin, end, hypotheses[choice], expand_edges=False), id=f'{job_id}-q{quota}-{index}')
                    for index, (begin, end, choice) in enumerate(blocks)
                ]
        if compare_continuity:
            for name, (pool, blocks) in continuation_variants.items():
                selection_comparison[name] = [
                    dict(candidate(begin, end, pool[choice], expand_edges=False), id=f'{job_id}-{name}{index}')
                    for index, (begin, end, choice) in enumerate(blocks)
                ]
        if compare_edge_extensions:
            original = dict(zip(repaired_blocks, selection_comparison['boundary']))
            for name, blocks in edge_variants.items():
                entries = []
                for index, block in enumerate(blocks):
                    begin, end, choice = block
                    entry = original.get(block)
                    if entry is None:
                        entry = candidate(begin, end, hypotheses[choice], expand_edges=False)
                    entries.append(dict(entry, id=f'{job_id}-{name}{index}'))
                selection_comparison[name] = entries
        if measure_recall is not None:
            for name, pool, blocks in [('phase', phase_pool, phase_blocks), ('retry', retry_pool, retry_blocks)]:
                selection_comparison[name] = [
                    dict(candidate(begin,end,pool[choice],expand_edges=False), id=f'{job_id}-{name}{index}')
                    for index, (begin,end,choice) in enumerate(blocks)
                ]
        equivalent = []
        started_selection = perf_counter()
        for primary, (begin,end,choice) in zip(selection_comparison['anchored'], anchored_blocks):
            for other in equivalent_positions(hypotheses, begin, end, choice, coverage):
                alternate = candidate(begin,end,hypotheses[other],alternative=True)
                alternate.update(id=f'{job_id}-equivalent{len(equivalent)}', alternativeFor=primary['id'])
                alternate['reviewReasons'].append('equivalent_visual_match')
                equivalent.append(alternate)
        selection_comparison.update(equivalent=equivalent, equivalentSeconds=perf_counter()-started_selection)
    if verified_blocks is not None:
        for h in hypotheses:
            block = candidate(h['begin'], h['end'], h, True)
            block['id'] = f'{job_id}-verified{len(verified_blocks)}'
            verified_blocks.append(block)
    for begin,end,choice,ambiguous in sorted(chosen,key=lambda item:item[0]):
        h=hypotheses[choice]
        primary=candidate(begin,end,h)
        if ambiguous:primary['reviewReasons'].append('ambiguous_source_or_position')
        candidates.append(primary)
        begin=int(np.searchsorted(ap,primary['aStartUs']))
        end=int(np.searchsorted(ap,primary['aEndUs']))
        identities=[(h['source']['id'],h['offset'])]
        ranked=sorted((float(other['losses'][begin:end].mean()),index) for index,other in enumerate(hypotheses) if index!=choice and other['begin']<=begin and other['end']>=end)
        for score,index in ranked:
            other=hypotheses[index]
            if any(other['source']['id']==source and abs(other['offset']-offset)<=astep for source,offset in identities):continue
            if other['good'][begin:end].mean()+1e-12<coverage:continue
            if len(matched_ranges(other['good'][begin:end],ap[begin:end],int(ap[end]) if end<len(ap) else a['durationUs'],coverage,max_gap,True))!=1:continue
            alternate=candidate(begin,end,other,True)
            if score<=primary['rawScores']['pixel_mae_mean']+.5 and alternate['rawScores']['pixel_p95']<=primary['rawScores']['pixel_p95']+1:
                if 'ambiguous_source_or_position' not in primary['reviewReasons']:
                    primary['reviewReasons'].append('ambiguous_source_or_position')
                alternate['reviewReasons'].append('ambiguous_source_or_position')
            candidates.append(alternate)
            identities.append((other['source']['id'],other['offset']))
            if len(identities)>=4:break
        # Partial alternatives explicitly belong to this primary and retain
        # their own A range. They never replace the primary's complete range.
        partials=[]
        for other in hypotheses:
            left,right=max(begin,other['begin']),min(end,other['end'])
            if left>=right or (left==begin and right==end):continue
            if other['source']['id']==h['source']['id'] and abs(other['offset']-h['offset'])<=astep:continue
            if other['good'][left:right].mean()+1e-12<coverage:continue
            partials.append((float(other['losses'][left:right].mean()),left,right,other))
        for _,left,right,other in sorted(partials,key=lambda item:item[:3])[:3]:
            alternate=candidate(left,right,other,True)
            alternate['alternativeFor']=primary['id']
            candidates.append(alternate)
    gaps=[{'aStartUs':int(ap[begin]),'aEndUs':int(ap[end]) if end<len(ap) else a['durationUs'],'reason':'below_matching_threshold'} for begin,end in matched_ranges(active&~occupied,ap,a['durationUs'],1,0)]
    return {'candidates':candidates,'gaps':gaps}
