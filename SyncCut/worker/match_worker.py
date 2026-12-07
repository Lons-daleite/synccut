"""Independent whole-frame matching worker. Output is a JSONL event stream."""
from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import sys
import time
import traceback

import numpy as np

import frame_features
from match_cache import MatchCache, digest, json_atomic, token

ENGINE_NAME = 'Video Alignment CPU'
DEFAULT_PARAMETERS = dict(frameSimilarity=95, segmentCoverage=90, maxGapUs=300_000, minSegmentUs=500_000)


def load_pts(asset):
    pts=json.loads(Path(asset['ptsPath']).read_text(encoding='utf-8-sig'))
    if not pts or pts[0]!=0 or len(pts)!=asset['frameCount'] or any(type(x)!=int or x<0 for x in pts) or any(b<=a for a,b in zip(pts,pts[1:])) or asset['durationUs']<=pts[-1]:
        raise ValueError('Invalid PTS index for '+asset['id'])
    return pts

def watch_parent(pid):
    if not pid or os.name!='nt':return
    import ctypes,threading,subprocess
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.OpenProcess.argtypes=[ctypes.c_uint32,ctypes.c_int,ctypes.c_uint32];kernel.OpenProcess.restype=ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes=[ctypes.c_void_p,ctypes.c_uint32];kernel.CloseHandle.argtypes=[ctypes.c_void_p]
    handle=kernel.OpenProcess(0x00100000,False,int(pid))
    if not handle:raise RuntimeError('Cannot monitor the desktop parent process')
    def monitor():
        if kernel.WaitForSingleObject(handle,0xFFFFFFFF)==0:
            subprocess.run(['taskkill','/PID',str(os.getpid()),'/T','/F'],creationflags=subprocess.CREATE_NO_WINDOW,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            os._exit(130)
        kernel.CloseHandle(handle)
    threading.Thread(target=monitor,daemon=True).start()


def verify_assets(inputs, emit, final=False):
    last_update = 0.
    for index, asset in enumerate(inputs.values(), 1):
        with Path(asset['path']).open('rb') as media:
            check = hashlib.sha256()
            size = os.fstat(media.fileno()).st_size
            processed = 0
            for block in iter(lambda: media.read(4 * 1024 * 1024), b''):
                check.update(block)
                processed += len(block)
                now = time.monotonic()
                if now - last_update >= .5:
                    fraction = (index - 1 + processed / max(1, size)) / len(inputs)
                    stage = 'step4' if final else 'validate'
                    message = '复核' if final else '校验'
                    emit('progress', stage, 3 if final else 0, progress=98 + fraction if final else fraction * 3,
                         message=f'{message}素材内容 · {index} / {len(inputs)}')
                    last_update = now
        if check.hexdigest() != asset['sha256']:
            raise ValueError(f'素材已变化，请重新关联后再匹配：{asset["id"]}')


def prepare(cache, inputs, clocks, ffmpeg, artifacts, emit):
    last_update = 0.
    count = len(inputs)
    for step, group, base, width, label in (
        (1, 'frames', 3, 51, '抽取原素材帧'),
        (2, 'features', 54, 18, '生成画面特征'),
    ):
        for position, (alias, asset) in enumerate(inputs.items(), 1):
            destination = artifacts / alias
            destination.mkdir(parents=True, exist_ok=True)

            def progress(fraction):
                nonlocal last_update
                now = time.monotonic()
                if fraction in (0., 1.) or now - last_update >= .35:
                    emit('progress', f'step{step}', step-1, progress=base + width * ((position-1+fraction)/count),
                         message=f'{label} · {position} / {count} · {Path(asset["path"]).name}')
                    last_update = now

            progress(0.)
            if group == 'frames':
                def populate():
                    frame_features.decode(ffmpeg, asset['path'], asset.get('videoStreamIndex'),
                                          asset.get('sourceStartUs'), clocks[asset['id']], destination, progress)
            else:
                def populate():
                    frame_features.build(destination, progress)

            cache.materialize(group, alias, destination, populate)
        emit('progress', f'step{step}', step, progress=base+width, message=label+'完成')


def replace_candidate_ids(result, aliases, job_id):
    ids = {candidate['id']: f'{job_id}-block{index}' for index, candidate in enumerate(result['candidates'])}
    for candidate in result['candidates']:
        candidate.update(id=ids[candidate['id']], matchRunId=job_id, sourceAssetId=aliases[candidate['sourceAssetId']])
        if candidate.get('alternativeFor'):
            candidate['alternativeFor'] = ids[candidate['alternativeFor']]
    return result


def match(request, emit):
    payload = request['payload']
    a, sources = payload['reference'], payload['sources']
    assets = [a, *sources]
    if not sources or len({asset['id'] for asset in assets}) != len(assets):
        raise ValueError('匹配需要一个 A 和至少一个 B，素材编号必须唯一')
    if any(s['sha256'] == a['sha256'] for s in sources):
        raise ValueError('A 不能同时作为 B 素材')
    if payload.get('region'):
        raise ValueError('区域匹配应使用区域匹配进程')

    job_id = request['jobId']
    organized = 'jobDir' in payload
    root = Path(payload['jobDir'] if organized else Path(payload['jobRoot']) / job_id).resolve()
    artifacts = root / 'artifacts' / 'independent-v1'
    artifacts.mkdir(parents=True, exist_ok=True)
    refs = root / 'resume' / 'shared-refs.json' if organized else None
    cache_root = Path(payload.get('cacheRoot', Path(payload['jobRoot']) / 'shared-cache-v1')).resolve()
    fallback = Path(__file__).resolve().parents[2] / 'runtime' / 'ffmpeg' / 'ffmpeg.exe'
    ffmpeg = Path(payload.get('ffmpeg') or (fallback if fallback.is_file() else shutil.which('ffmpeg') or 'ffmpeg')).resolve()

    inputs = {'reference': a, **{f'source_{i:04d}': asset for i, asset in enumerate(sources, 1)}}
    aliases = {alias: asset['id'] for alias, asset in inputs.items() if alias != 'reference'}
    clocks = {asset['id']: load_pts(asset) for asset in assets}
    emit('started', 'validate', message='校验输入素材与索引')
    verify_assets(inputs, emit)
    frame_version = token([digest(frame_features.__file__), np.__version__])
    dependency_dir = Path(__file__).parent
    source_hash = token([frame_version, {file.name: digest(file) for file in dependency_dir.glob('*.py')}])
    cache = MatchCache(cache_root, frame_version, source_hash, digest(ffmpeg), inputs, clocks, refs)

    settings = {**DEFAULT_PARAMETERS, **(payload.get('settings') or {})}
    settings.pop('continuousPreferred', None)
    whole = settings.get('selectionStrategy') == 'wholePathRetimed'
    scope = payload.get('scope')
    ranges = scope['ranges'] if scope else [{'aStartUs': 0, 'aEndUs': a['durationUs']}]
    previous_end = 0
    for span in ranges:
        begin, end = span['aStartUs'], span['aEndUs']
        if not previous_end <= begin < end <= a['durationUs']:
            raise ValueError('待匹配范围无效')
        previous_end = end

    verified = artifacts / 'verified.json'
    cache_file = cache_root / 'verification' / token([cache.analysis_key, settings, ranges])
    hit = cache.valid(cache_file, ['verified.json'])
    cache.stats['verificationHit'] = hit
    if hit:
        result = replace_candidate_ids(json.loads((cache_file/'verified.json').read_bytes()), aliases, job_id)
        cache.stats['analysisHit'] = True
        emit('progress', 'step4', 3, progress=97, message='复用已校验的匹配结果')
    else:
        prepare(cache, inputs, clocks, ffmpeg, artifacts, emit)

        def pts(asset):
            return clocks[asset['id']]

        emit('progress', 'step3', 2, progress=72, message='检索相似画面')
        if whole:
            from whole_segment_matching import whole_segment_candidates

            def selected(done, total):
                emit('progress', 'step4', 3, progress=73 + 24 * done/max(1, total), message='比较整段候选与变速路径')

            result, searched = whole_segment_candidates(
                artifacts, a, sources, aliases, job_id, settings, pts, ranges, for_draft=True, progress=selected)
            cache.stats['searchedFrames'] = searched
        else:
            from coverage_matching import coverage_candidates
            from partial_matching import seeds_from_coarse
            from sequential_matching import COARSE_FILE, search_sequential

            class Progress:
                @staticmethod
                def send(percent, message, **detail):
                    emit('progress', 'step3', 2, progress=percent, message=message, **detail)

            search_sequential(artifacts, a, sources, aliases, ranges, pts, cache, Progress(), settings)
            seeds = seeds_from_coarse(artifacts/COARSE_FILE, a, sources, aliases, ranges, pts)
            emit('progress', 'step4', 3, progress=90, message='核验候选画面与边界')
            result = coverage_candidates(seeds, artifacts, a, sources, aliases, job_id, settings, pts, ranges)

    verify_assets(inputs, emit, final=True)
    if not hit:
        by_id = {asset_id: alias for alias, asset_id in aliases.items()}
        reusable = {**result, 'candidates': [{**candidate, 'sourceAssetId': by_id[candidate['sourceAssetId']]}
                                             for candidate in result['candidates']]}
        cache_artifact = artifacts / 'cache-result.json'
        json_atomic(cache_artifact, reusable)
        cache.store(cache_file, {'verified.json': cache_artifact})
        cache_artifact.unlink()
    json_atomic(verified, result)
    report = Path(payload['reportPath']) if organized else root / 'match-run.json'
    json_atomic(report, {
        **result, 'id': job_id, 'projectId': request['projectId'], 'revision': request['revision'],
        'engine': {'name': ENGINE_NAME, 'sourceHash': source_hash},
        'settings': settings, 'frameInput': 'source',
        'inputFingerprints': {asset['id']: asset['sha256'] for asset in assets}, 'status': 'completed',
        'rawCandidatesPath': str(verified), 'cache': cache.stats, **({'scope': scope} if scope else {}),
    })
    emit('completed', 'report', 4, progress=100, artifactPath=str(report), message='匹配报告已生成')


def main():
    request = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
    sequence = 0

    def emit(kind, stage, completed=0, **extra):
        nonlocal sequence
        sequence += 1
        event = {key: request[key] for key in ('requestId', 'jobId', 'projectId', 'revision')}
        print(json.dumps({
            **event, 'protocolVersion': 1, 'workerPid': os.getpid(), 'sequence': sequence,
            'type': kind, 'stage': stage, 'completed': completed, 'total': 4, **extra,
        }, ensure_ascii=False, allow_nan=False), flush=True)

    try:
        watch_parent(request.get('parentPid'))
        if request['protocolVersion'] != 1 or request['operation'] not in ('match.start', 'match.resume'):
            raise ValueError('匹配请求协议不受支持')
        for key in ('jobId', 'projectId', 'requestId'):
            if not re.fullmatch(r'[a-zA-Z0-9_-]{1,128}', request[key]):
                raise ValueError(f'无效的匹配请求编号：{key}')
        match(request, emit)
    except KeyboardInterrupt:
        emit('cancelled', 'worker', message='匹配已中断')
        return 130
    except Exception as error:
        traceback.print_exc(file=sys.stderr)
        emit('failed', 'worker', error=str(error))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
