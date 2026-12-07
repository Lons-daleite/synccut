"""Decode indexed video and build compact grayscale and gradient descriptors."""
from fractions import Fraction
import re
import subprocess
from tempfile import TemporaryFile

import numpy as np


FRAME_SIZE = 64
BATCH_SIZE = 256


def decode(ffmpeg, video, stream, start_us, timestamps, destination, progress=lambda _: None):
    destination.mkdir(parents=True, exist_ok=True)
    raw = destination / 'frames.gray'
    try:
        raw.unlink(missing_ok=True)
        with TemporaryFile() as log:
            subprocess_args = [
                str(ffmpeg), '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info',
                '-xerror', '-copyts', '-i', str(video), '-map', f'0:{stream}' if stream is not None else '0:v:0', '-an',
                '-vf', 'scale=64:64:flags=area,format=gray,showinfo=checksum=0',
                '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-threads:v', '1',
                '-progress', 'pipe:1', '-f', 'rawvideo', str(raw),
            ]
            with subprocess.Popen(subprocess_args, stdout=subprocess.PIPE, stderr=log) as proc:
                try:
                    for line in proc.stdout:
                        if line.startswith(b'frame='):
                            progress(min(1., int(line[6:]) / len(timestamps)))
                except BaseException:
                    if proc.poll() is None:
                        proc.kill()
                    raise
                code = proc.wait()
            log.seek(0)
            lines = log.read()
            if code:
                detail = '\n'.join(lines.decode(errors='replace').splitlines()[-8:])
                raise RuntimeError(f'FFmpeg decode failed ({code}): {detail}')

        time_bases = set(re.findall(rb'config in time_base:\s*(\d+/\d+)', lines))
        sequence = re.findall(rb'\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:', lines)
        if len(time_bases) != 1 or len(sequence) != len(timestamps):
            raise ValueError(f'Unexpected decoded frame index for {video.name}')
        unit_us = Fraction(time_bases.pop().decode()) * 1_000_000
        if start_us is None:
            start_us = round(int(sequence[0][1]) * unit_us)
        for index, ((number, tick), expected) in enumerate(zip(sequence, timestamps)):
            decoded = round(int(tick) * unit_us) - start_us
            if int(number) != index or abs(decoded - expected) > 1:
                raise ValueError(f'Decoded index disagrees with imported PTS at frame {index}')

        shape = (len(timestamps), FRAME_SIZE, FRAME_SIZE)
        if raw.stat().st_size != int(np.prod(shape)):
            raise ValueError(f'Unexpected decoded data size for {video.name}')
        source = np.memmap(raw, mode='r', dtype=np.uint8, shape=shape)
        frames = np.lib.format.open_memmap(destination / 'compact_frames.npy', mode='w+', dtype=np.uint8,
                                           shape=shape)
        frames[:] = source
        del source, frames
    finally:
        raw.unlink(missing_ok=True)


def build(folder, progress=lambda _: None):
    frames = np.load(folder / 'compact_frames.npy', mmap_mode='r', allow_pickle=False)
    words = np.lib.format.open_memmap(folder / 'gradient.npy', mode='w+', dtype=np.uint64, shape=(len(frames), 4))
    for begin in range(0, len(frames), BATCH_SIZE):
        chunk = frames[begin:begin + BATCH_SIZE]
        blocks = chunk.reshape(len(chunk), 8, 8, 16, 4).sum(axis=(2, 4))
        # Each of the 8 x 16 block centers votes along its horizontal axis.
        h = blocks > (np.roll(blocks, 1, axis=2) + np.roll(blocks, -1, axis=2)) / 2
        blocks = chunk.reshape(len(chunk), 16, 4, 8, 8).sum(axis=(2, 4))
        v = blocks > (np.roll(blocks, 1, axis=1) + np.roll(blocks, -1, axis=1)) / 2
        signs = np.concatenate((h.reshape(len(chunk), 128), v.reshape(len(chunk), 128)), axis=1)
        words[begin:begin + len(chunk)] = np.packbits(signs, axis=1).view(np.uint64)
        progress((begin + len(chunk)) / len(frames))


def read(folder):
    return np.load(folder / 'gradient.npy', mmap_mode='r', allow_pickle=False)


def low_information(frames):
    flat = np.empty(len(frames), dtype=bool)
    for begin in range(0, len(frames), BATCH_SIZE):
        chunk = frames[begin:begin + BATCH_SIZE]
        center = chunk[:, 8:-8, 8:-8]
        flat[begin:begin + len(chunk)] = center.std(axis=(1, 2)) < 5
    return flat


def search(database, queries, k):
    size = min(k, len(database))
    distances = np.empty((len(queries), size), dtype=np.int32)
    hits = np.empty((len(queries), size), dtype=np.int64)
    if size == 0:
        return distances, hits
    positions = np.arange(len(database))
    for i, query in enumerate(queries):
        counts = np.bitwise_count(database ^ query).sum(axis=1, dtype=np.int32)
        # Use the frame index to break exact distance ties, including at K.
        keys = counts.astype(np.int64) * len(database) + positions
        top = np.argpartition(keys, size - 1)[:size]
        hits[i] = top[np.argsort(keys[top])]
        distances[i] = counts[hits[i]]
    return distances, hits
