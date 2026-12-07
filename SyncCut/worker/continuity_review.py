"""Experimental local review of gaps and brief departures from a fixed offset."""
from collections import Counter

import numpy as np

from coverage_matching import pixel_mean_abs_difference
from global_selection import CONFLICT_LOSS, EXACT_LOSS, MIN_EXACT_STREAK, runs

ANCHOR_US = 250_000
GAP_US = 250_000
SWITCH_US = 500_000


def check_alignment(hypothesis, start, stop, times, query, informative, limit):
    targets = times[start:stop] + hypothesis['offset']
    if targets[0] < 0 or times[stop] + hypothesis['offset'] > hypothesis['source']['durationUs']:
        return None
    indices = np.searchsorted(hypothesis['bp'], targets, side='right') - 1
    pixels = hypothesis['pixels'][indices]
    losses = pixel_mean_abs_difference(query[start:stop], pixels)
    good = informative[start:stop] & (losses <= limit + 1e-6)
    return indices, losses, good, pixels


def motion_error(query, pixels):
    a_motion = np.diff(query.astype(np.int16), axis=0)
    b_motion = np.diff(pixels.astype(np.int16), axis=0)
    return float(np.abs(a_motion - b_motion).mean())


def review_continuity(hypotheses, selected, times, active, query, informative, shot_cuts,
                      coverage, max_gap, limit, *, switches=False):
    """Compare complete local alternatives without rerunning global selection."""
    pool = list(hypotheses)
    stats = Counter(windows=0, cutBarriers=0, merged=0, weakFrames=0)

    def measure(h, start, stop):
        return check_alignment(h, start, stop, times, query, informative, limit)

    def merge(left, middle, right):
        start, left_end, left_index = left
        right_start, stop, right_index = right
        left_h, right_h = pool[left_index], pool[right_index]
        if left_h['source']['id'] != right_h['source']['id']:
            return None
        duration = times[right_start] - times[left_end]
        if duration <= 0 or duration > (SWITCH_US if middle else min(GAP_US, max_gap)):
            return None
        stats['windows'] += 1
        if not active[start:stop].all() or np.any((shot_cuts >= left_end) & (shot_cuts <= right_start)):
            stats['cutBarriers'] += 1
            return None
        near_start = max(start, int(np.searchsorted(times, times[left_end] - ANCHOR_US)))
        near_stop = min(stop, int(np.searchsorted(times, times[right_start] + ANCHOR_US)))
        if min(left_end - near_start, near_stop - right_start) < MIN_EXACT_STREAK:
            return None
        options = []
        for offset, alignment in {h['offset']: h for h in (left_h, right_h)}.items():
            probe = measure(alignment, near_start, near_stop)
            if probe is None:
                continue
            indices, loss, good, pixels = probe
            first, end = left_end - near_start, right_start - near_start
            if not (good[:first].all() and good[end:].all()):
                continue
            middle_good, middle_loss = good[first:end], loss[first:end]
            if not informative[left_end:right_start].any():
                continue
            if any(times[left_end + b] - times[left_end + a] > max_gap for a, b in runs(~middle_good)):
                continue
            if middle is None:
                if np.any(middle_loss > limit + 12) or middle_good.mean() < .5:
                    continue
            else:
                mid_start, mid_stop, index = middle
                rival = pool[index]
                if rival['source']['id'] == alignment['source']['id'] and rival['offset'] == offset:
                    continue
                rival_check = measure(rival, mid_start, mid_stop)
                if rival_check is None or mid_stop - mid_start < MIN_EXACT_STREAK:
                    continue
                _, rival_loss, _, rival_pixels = rival_check
                a, b = mid_start - near_start, mid_stop - near_start
                strong_insert = (rival_loss <= EXACT_LOSS) & (loss[a:b] >= CONFLICT_LOSS)
                if any(end - start >= MIN_EXACT_STREAK for start, end in runs(strong_insert)):
                    continue
                current_motion = motion_error(query[mid_start:mid_stop], pixels[a:b])
                rival_motion = motion_error(query[mid_start:mid_stop], rival_pixels)
                if current_motion + 1 > rival_motion or np.any(middle_loss > limit + 32):
                    continue
            checked = measure(alignment, start, stop)
            if checked is None:
                continue
            indices, losses, passing, _ = checked
            left_frames, right_frames = left_end - start, right_start - start
            # A nearby phase may explain both anchors, but it must preserve
            # their frame positions and previously verified footage.
            if (np.any(np.abs(indices[:left_frames] - left_h['indices'][start:left_end]) > 1)
                    or np.any(np.abs(indices[right_frames:] - right_h['indices'][right_start:stop]) > 1)
                    or np.any(left_h['good'][start:left_end] & ~passing[:left_frames])
                    or np.any(right_h['good'][right_start:stop] & ~passing[right_frames:])
                    or passing.mean() + 1e-12 < coverage):
                continue
            options.append((float(losses.mean()), offset, alignment, indices, losses, passing))
        if not options:
            return None
        _, _, alignment, indices, losses, passing = min(options, key=lambda item: item[:2])
        merged = dict(alignment, begin=start, end=stop,
                      indices=alignment['indices'].copy(), losses=alignment['losses'].copy(),
                      good=alignment['good'].copy())
        merged['indices'][start:stop] = indices
        merged['losses'][start:stop] = losses
        merged['good'][start:stop] = passing
        stats['weakFrames'] += int((~passing[left_end - start:right_start - start]).sum())
        stats['merged'] += 1
        pool.append(merged)
        return start, stop, len(pool) - 1

    result = []
    for block in selected:
        result.append(block)
        count = 3 if switches else 2
        if len(result) >= count:
            group = result[-count:]
            merged = merge(group[0], group[1] if switches else None, group[-1])
            if merged is not None:
                result[-count:] = [merged]
    return pool, result, dict(stats)
