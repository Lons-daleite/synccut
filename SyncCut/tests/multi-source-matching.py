"""Regression tests for source competition, using the production search path."""
import csv
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
from frame_features import build
from continuity_search import adaptive_shot_cuts, propose_offsets
from coverage_matching import continuous_hypotheses, coverage_candidates, pixel_mean_abs_difference
from sequential_matching import COARSE_FILE, search_sequential
from partial_matching import seeds_from_coarse

rng = np.random.default_rng(20261110)
settings = dict(frameSimilarity=85, segmentCoverage=90, maxGapUs=500000)
passed = []


def verify(folder, query, videos, *, search=False, ranges=None, clocks=None, comparisons=None):
    pts = {'A': np.rint(np.arange(len(query)) * 1e6 / 60).astype(np.int64)}
    a = dict(id='A', frameCount=len(query), durationUs=round(len(query) * 1e6 / 60))
    sources = []; aliases = {}
    for alias, frames in [('reference', query), *[(f'source_{i:04d}', frames) for i, frames in enumerate(videos, 1)]]:
        target = folder / alias; target.mkdir(parents=True, exist_ok=True)
        np.save(target / 'compact_frames.npy', frames)
        times = np.rint(np.arange(len(frames)) * 1e6 / 60).astype(np.int64)
        (target / 'compact_frames.json').write_text(json.dumps(dict(timestamps_ms=(times / 1000).tolist())))
        if search: build(target)
        if alias != 'reference':
            id = alias; aliases[alias] = id; pts[id] = times
            sources.append(dict(id=id, frameCount=len(frames), durationUs=round(len(frames) * 1e6 / 60)))
    if clocks:
        pts.update(clocks)
        for asset in [a,*sources]:
            clock=pts[asset['id']];asset['durationUs']=int(clock[-1]+clock[-1]-clock[-2])
    load = lambda asset: pts[asset['id']]
    if search:
        cache = SimpleNamespace(root=folder/'cache', analysis_key='fixture', analysis_files=['coarse.csv'], stats={},
                                valid=lambda *args: False, restore_analysis=lambda: False,
                                store=lambda *args: None, notice=lambda *args: None)
        search_sequential(folder, a, sources, aliases, ranges, load, cache,
                          SimpleNamespace(send=lambda *args, **kw: None), settings)
        active = ranges or [dict(aStartUs=0, aEndUs=a['durationUs'])]
        raw = seeds_from_coarse(folder/COARSE_FILE, a, sources, aliases, active, load)
    else:
        raw = dict(candidates=[dict(sourceAssetId=s['id'], mapping=[dict(aUs=0, sourceUs=0)]) for s in sources])
    return coverage_candidates(raw, folder, a, sources, aliases, 'test', settings, load, ranges,
                               selection_comparison=comparisons,
                               measure_recall=len if comparisons is not None else None,
                               compare_edge_extensions=comparisons is not None,
                               sequence_quotas=(1, 3, 5, 8, 10) if comparisons is not None else (),
                               compare_continuity=comparisons is not None)


def primaries(result):
    return [c for c in result['candidates'] if 'alternative_candidate' not in c['reviewReasons']]


def source_at(result, us):
    return next(c for c in primaries(result) if c['aStartUs'] <= us < c['aEndUs'])


def test_phase_neighbourhood():
    ap = np.arange(7) * 10
    bp = np.array([0, 10, 20, 40, 70, 90, 110])

    def phase(offset, score, loss, begin=0, end=4, source='B1'):
        return dict(source=dict(id=source, durationUs=120), bp=bp, offset=offset,
                    begin=begin, end=end, score=score, losses=np.full(len(ap), loss))

    other_source = phase(10, 0, 0, source='B2')
    anchor = phase(10, 0, 7)
    best = phase(30, 1, 1)
    tied = phase(30, 1, 1)
    outside = phase(31, 2, 2)
    contained = phase(29, 0, 0, begin=1, end=3)
    uncovered_edge = phase(29, 1, 1, begin=2, end=5)
    merged = continuous_hypotheses([other_source, anchor, best, tied, outside, contained, uncovered_edge], ap)
    assert list(map(id, merged)) == list(map(id, [other_source, best, outside, uncovered_edge]))
    passed.append('VFR offset grouping retains stable ties, uncovered edges and independent sources')


test_phase_neighbourhood()


def test_temporal_continuity():
    sample_rng = np.random.default_rng(1128)
    bp = np.r_[0, np.cumsum(np.resize([16667, 33333, 16667, 16667], 4095))]
    pixels = sample_rng.integers(160, 245, size=(len(bp), 8, 8)).astype(np.float32)
    query = sample_rng.integers(25, 42, size=(128, 8, 8)).astype(np.float32)
    query[64:] += 64
    first, second = 800, 2400
    pixels[first:first+len(query)] = query
    pixels[second:second+len(query)] = query
    pts = bp[first:first+len(query)] - bp[first]
    cuts = adaptive_shot_cuts(query)
    assert cuts.tolist() == [64], cuts
    args = (query, pts, pixels, bp, 0, len(query), int(bp[-1])+16667)
    for limit in (1, 12):
        expected = propose_offsets(*args, limit)
        assert expected[0] == bp[first]+2
        assert propose_offsets(*args, limit, shot_cuts=cuts) == expected
    passed.append('Shot-guided temporal probes preserve exhaustive VFR ranking and repeated positions')


test_temporal_continuity()


def test_pixel_mean_abs_difference():
    sample_rng = np.random.default_rng(1129)
    a = sample_rng.integers(0, 256, (128, 64, 64), dtype=np.uint8)
    b = sample_rng.integers(0, 256, a.shape, dtype=np.uint8)
    a[0] = a[1] = 0
    b[0] = 255
    b[1] = 0
    b[1, 0, 0] = 1
    expected = np.abs(a.astype(np.int16) - b.astype(np.int16)).mean(axis=(1, 2))
    assert expected[:2].tolist() == [255, 1 / 4096]
    np.testing.assert_array_equal(pixel_mean_abs_difference(a, b), expected)
    np.testing.assert_array_equal(pixel_mean_abs_difference(a[:1], b[:1]), expected[:1])
    np.testing.assert_array_equal(pixel_mean_abs_difference(a[:, ::-1], b[:, ::-1]), expected)
    np.testing.assert_array_equal(pixel_mean_abs_difference(a.astype(np.int16), b), expected)
    shared_tile = (a[:, :8, :8], b[:, :8, :8])
    expected_tile = np.abs(shared_tile[0].astype(np.int16) - shared_tile[1].astype(np.int16)).mean(axis=(1, 2))
    np.testing.assert_array_equal(pixel_mean_abs_difference(*shared_tile), expected_tile)
    passed.append('Pixel MAE is exact for byte extrema, one-pixel changes, single frames and legacy input')


test_pixel_mean_abs_difference()


with tempfile.TemporaryDirectory(prefix='SyncCut-multib-') as temp:
    root = Path(temp)
    q = rng.integers(50, 151, (180, 64, 64), dtype=np.uint8)
    unrelated = rng.integers(50, 151, q.shape, dtype=np.uint8)
    single = verify(root/'single', q, [q[:60]])
    multi = verify(root/'multiple', q, [q[:60], unrelated])
    assert source_at(single, 500000)['rawScores']['pixel_mae_mean'] == 0
    assert source_at(multi, 500000)['sourceAssetId'] == 'source_0001'
    assert source_at(multi, 500000)['rawScores']['pixel_mae_mean'] == 0
    assert source_at(multi, 1500000)['sourceAssetId'] == 'source_0002'
    passed.append('Adding a longer unrelated B retains the exact shorter match')

    # Same long coverage on both B files: the better source changes halfway.
    first = q.copy(); second = q.copy()
    first[90:] = unrelated[90:]; second[:90] = unrelated[:90]
    switched = verify(root/'switch', q, [first, second])
    assert source_at(switched, 500000)['sourceAssetId'] == 'source_0001'
    assert source_at(switched, 2000000)['sourceAssetId'] == 'source_0002'
    assert all(c['rawScores']['pixel_mae_mean'] == 0 for c in primaries(switched))
    passed.append('Equal-length sources compete on the same A interval')

    long_with_weak_insert = q.copy()
    long_with_weak_insert[72:80] += 12
    exact_insert = unrelated.copy()
    exact_insert[72:80] = q[72:80]
    comparison = {}
    verify(root/'eight-frame-recall', q, [long_with_weak_insert, exact_insert], comparisons=comparison)
    for stage in ('boundary', 'phase', 'retry', 'edgeExtension', 'strictEdgeExtension',
                  'sequence1', 'sequence3', 'sequence5', 'sequence8', 'sequence10',
                  'gapBridge', 'delayedSwitch', 'sequence8GapBridge', 'sequence8DelayedSwitch'):
        inserts = [c for c in comparison[stage] if c['sourceAssetId'] == 'source_0002']
        assert len(inserts) == 1 and (
            inserts[0]['aStartUs'], inserts[0]['aEndUs'], len(inserts[0]['mapping'])
        ) == (1_200_000, 1_333_333, 8), comparison[stage]
    passed.append('All experimental variants preserve the eight-frame insert')

    short_alt = verify(root/'short-alternative', q, [q, q[:60]])
    assert any(c['sourceAssetId']=='source_0002' and c['aStartUs']==0 and c['aEndUs']==1000000 for c in short_alt['candidates'])
    assert 'ambiguous_source_or_position' in source_at(short_alt, 500000)['reviewReasons']
    assert 'ambiguous_source_or_position' not in source_at(short_alt, 1500000)['reviewReasons']
    passed.append('Short alternatives survive; ambiguity is limited to their overlap')

    # Actual gradient-descriptor retrieval, diverse per-source hints, fixed-offset verification.
    searched = verify(root/'search', q, [unrelated, q[:60]], search=True)
    assert source_at(searched, 500000)['sourceAssetId']=='source_0002'
    assert source_at(searched, 500000)['rawScores']['pixel_mae_mean']==0
    passed.append('End-to-end per-B retrieval finds the correct source')

    # File B1 has many duplicate frames. B2 still receives its own hints.
    duplicate = np.repeat(q[:1], 180, axis=0)
    crowded = verify(root/'crowded', q[:60], [duplicate, q[:60]], search=True)
    assert source_at(crowded, 500000)['sourceAssetId']=='source_0002'
    hints = list(csv.DictReader((root/'crowded'/COARSE_FILE).open()))
    assert {'source_0001', 'source_0002'} <= {h['original_video_name'] for h in json.loads(hints[0]['top_n_matches'])}
    passed.append('Duplicate frames from B1 cannot occupy the quota of B2')

    scoped = verify(root/'scope', q, [q, unrelated], search=True,
                    ranges=[dict(aStartUs=500000, aEndUs=1000000), dict(aStartUs=1500000, aEndUs=2000000)])
    assert scoped['candidates']
    assert all(any(lo<=c['aStartUs']<c['aEndUs']<=hi for lo,hi in [(500000,1000000),(1500000,2000000)]) for c in scoped['candidates'])
    # Adjacent source phases both pass, with a different exact phase each second.
    # A continuous output must keep one fixed phase through all of them.
    texture = rng.integers(30, 190, (64, 64), dtype=np.uint8)
    smooth = np.stack([texture + (i % 12) for i in range(721)])
    jitter = smooth[:720].copy()
    for start in range(60, 660, 120):
        jitter[start:start+60] = smooth[start+1:start+61]
    continuous = verify(root/'phases', jitter, [smooth])
    long = primaries(continuous)
    assert len(long)==1 and long[0]['aEndUs']==12000000, [(c['aStartUs'], c['aEndUs']) for c in long]
    assert long[0]['sourceOutUs']-long[0]['sourceInUs']==12000000

    # Several weak frames near an otherwise evidenced start stay previewable,
    # but the stable range is trimmed for batch acceptance.
    weak = q.copy()
    weak[1:10] = 0
    edge = verify(root/'weak-edge', weak, [q])
    c = source_at(edge, 1000000)
    assert c['aStartUs']==0 and c['aEndUs']==3000000
    assert c['stableRange']['aStartUs']>0 and c['stableRange']['aEndUs']==3000000

    # A short, exact insert beats the longer merely similar source.
    insert = q.copy(); base = np.clip(q.astype(np.int16)+10,0,255).astype(np.uint8)
    insert[:60]=unrelated[:60]; insert[72:]=unrelated[72:]
    cut = verify(root/'short-insert', q, [base,insert])
    assert source_at(cut, 1100000)['sourceAssetId']=='source_0002'
    assert source_at(cut, 500000)['sourceAssetId']=='source_0001'
    assert source_at(cut, 2000000)['sourceAssetId']=='source_0001'

    # One file can contain a genuine jump to a distant position.
    reel = rng.integers(20,235,(360,64,64),dtype=np.uint8)
    jump = verify(root/'same-file-jump', np.concatenate([reel[:90],reel[180:270]]), [reel], search=True)
    before=source_at(jump,500000);after=source_at(jump,2000000)
    assert before['sourceAssetId']==after['sourceAssetId']
    assert abs((after['sourceInUs']-after['aStartUs'])-(before['sourceInUs']-before['aStartUs']))>1000000

    source_clock=np.r_[0,np.cumsum(np.tile([16667,50000],90))[:-1]].astype(np.int64)
    reference_clock=np.arange(90,dtype=np.int64)*33333
    indices=np.searchsorted(source_clock,reference_clock,side='right')-1
    vfr=verify(root/'vfr',reel[indices],[reel[:180]],clocks={'A':reference_clock,'source_0001':source_clock})
    vfr_primary=primaries(vfr)
    assert len(vfr_primary)==1 and vfr_primary[0]['rawScores']['pixel_mae_mean']==0
    assert vfr_primary[0]['aEndUs']==2999970

    for result in [multi, switched, short_alt, searched, crowded, scoped]:
        json.dumps(result, allow_nan=False)
        for c in result['candidates']:
            assert c['sourceInUs']>=0
            assert c['sourceOutUs']-c['sourceInUs']==c['aEndUs']-c['aStartUs']
            assert c['rawScores']['matched_frame_ratio']>=.9
    passed.append('Scoped matching respects adopted-range barriers and 1x timing')

print(json.dumps(dict(success=True, tests=passed,continuousCases=['adjacent phases keep a fixed position','weak edges retain a stable range','short exact insert wins','same-file distant jump remains','VFR uses actual source and reference clocks'])))
