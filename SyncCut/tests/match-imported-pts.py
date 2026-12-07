"""Check matching frame extraction with actual FFmpeg and the saved import index."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import numpy as np


PROJECT = Path(__file__).resolve().parents[2]
FFMPEG = PROJECT / 'runtime/ffmpeg'
sys.path.insert(0, str(PROJECT / 'SyncCut/worker'))

from frame_features import build, decode, read, search
from match_cache import digest


def main(directory):
    source = directory / 'vfr-offset.mp4'
    subprocess.run([
        str(FFMPEG / 'ffmpeg.exe'), '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc',
        '-f', 'lavfi', '-i', 'testsrc2=size=960x720:rate=60000/1001:duration=0.7',
        '-map', '0:a', '-map', '1:v', '-af', 'atrim=duration=0.7',
        '-vf', "select='not(mod(n,2))+not(mod(n,7))',setpts=PTS+2/TB",
        '-fps_mode', 'passthrough', '-enc_time_base', '1:1000000',
        '-video_track_timescale', '1000000', '-c:a', 'aac', '-c:v', 'libx264',
        '-preset', 'ultrafast', '-threads', '4', '-bf', '0', str(source),
    ], check=True)
    packets = json.loads(subprocess.check_output([
        str(FFMPEG / 'ffprobe.exe'), '-v', 'error', '-select_streams', '1',
        '-show_packets', '-show_entries', 'packet=pts,duration', '-of', 'json', str(source),
    ]))['packets']
    origin = int(packets[0]['pts'])
    assert origin > 0 and len({packet['duration'] for packet in packets}) > 1
    relative = [int(packet['pts']) - origin for packet in packets]
    ffmpeg = FFMPEG / 'ffmpeg.exe'
    indexed = directory / 'indexed'
    decode(ffmpeg, source, 1, origin, relative, indexed)
    legacy = directory / 'legacy'
    decode(ffmpeg, source, None, None, relative, legacy)
    assert digest(indexed / 'compact_frames.npy') == digest(legacy / 'compact_frames.npy')
    for folder in (indexed, legacy):
        build(folder)
    assert digest(indexed / 'gradient.npy') == digest(legacy / 'gradient.npy')
    features = read(indexed)
    distances, hits = search(features, read(legacy), len(relative))
    assert np.all(distances[:, 0] == 0)
    assert np.all(np.take_along_axis(distances, np.argsort(hits), axis=1).diagonal() == 0)
    del features

    bad_index = directory / 'bad-index'
    invalid = relative.copy()
    invalid[len(invalid) // 2] += 2
    try:
        decode(ffmpeg, source, 1, origin, invalid, bad_index)
    except ValueError as error:
        assert 'disagrees with imported PTS' in str(error)
    else:
        raise AssertionError('A drifted index was accepted')
    assert not list(bad_index.iterdir())

    print(json.dumps(dict(frames=len(relative), sourceStartUs=origin, videoStreamIndex=1, pixelAndPtsEqual=True,
                          featuresDeterministic=True, rejectedDrift=True)))


if __name__ == '__main__':
    with TemporaryDirectory(prefix='SyncCut-imported-pts-') as temp:
        main(Path(temp))
