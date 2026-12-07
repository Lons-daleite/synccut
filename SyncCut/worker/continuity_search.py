"""Propose fixed 1x offsets from a whole interval; pixel verification stays separate."""
import numpy as np


def adaptive_shot_cuts(means):
    """Find strong adjacent-frame changes relative to their local motion."""
    changes = np.abs(np.diff(means, axis=0)).mean(axis=(1, 2))
    if len(changes) < 5:
        return np.empty(0, dtype=int)
    score = changes[2:-2]
    neighbours = (changes[:-4] + changes[1:-3] + changes[3:-1] + changes[4:]) / 4
    return np.flatnonzero((score > 12) & (score >= 3 * neighbours)) + 3


def separated_starts(order, limit):
    chosen = []
    for index in order:
        index = int(index)
        if any(abs(index - previous) <= 2 for previous in chosen):
            continue
        chosen.append(index)
        if len(chosen) >= limit:
            break
    return chosen


def propose_offsets(query_means,ap,pixel_means,bp,begin,end,source_duration,max_proposals=12,*,shot_cuts=None):
    if end<=begin:return []
    samples=np.unique(np.linspace(begin,end-1,min(32,end-begin),dtype=int))
    relative=ap[samples]-ap[begin]
    stop=np.searchsorted(bp,source_duration-int(ap[end-1]-ap[begin]),side='right')
    if stop<=0:return []
    starts = np.arange(stop)
    full_query = query_means[samples]
    scores = np.full(stop, np.inf, dtype=np.float32)

    def score_starts(destination, candidates, query, times):
        for first in range(0, len(candidates), 128):
            batch = candidates[first:first+128]
            indices = np.searchsorted(bp, bp[batch, None] + times[None, :] + 2, side='right')-1
            destination[batch] = np.abs(query[None, :, :, :] - pixel_means[indices]).mean(axis=(1, 2, 3))

    if shot_cuts is not None and len(samples) == 32 and stop > max(2048, 12 * max_proposals):
        # Probe both sides of cuts where possible, keeping samples across the interval.
        nearby = np.zeros(len(samples), dtype=bool)
        gaps = np.searchsorted(samples, shot_cuts[(shot_cuts > begin) & (shot_cuts < end)])
        nearby[np.clip(gaps, 0, len(samples)-1)] = True
        nearby[np.clip(gaps-1, 0, len(samples)-1)] = True
        probes = np.array([part[np.argmax(nearby[part])] if nearby[part].any() else part[len(part)//2]
                           for part in np.array_split(np.arange(len(samples)), 8)])
        lower = np.empty_like(scores)
        score_starts(lower, starts, full_query[probes], relative[probes])
        # Unseen sample differences are nonnegative. Leave room for float32 sums.
        lower *= len(probes) / len(samples)
        margin = 0.1
        first = np.argsort(lower, kind='stable')[:max(64, 6 * max_proposals)]
        score_starts(scores, first, full_query, relative)
        ranked = np.argsort(scores, kind='stable')[:len(first)]
        initial = separated_starts(ranked, max_proposals)
        if len(initial) == max_proposals:
            cutoff = scores[initial[-1]]
            remaining = np.flatnonzero((lower <= cutoff + margin) & np.isinf(scores))
            score_starts(scores, remaining, full_query, relative)
            # Additional close offsets can suppress two previously selected starts.
            # If that moves the cutoff, finish the search with the original scores.
            chosen = separated_starts(np.argsort(scores, kind='stable'), max_proposals)
            if len(chosen) == max_proposals and scores[chosen[-1]] <= cutoff:
                return [int(bp[index]-ap[begin]+2) for index in chosen]

    score_starts(scores, np.flatnonzero(np.isinf(scores)), full_query, relative)
    chosen = separated_starts(np.argsort(scores, kind='stable'), max_proposals)
    return [int(bp[index]-ap[begin]+2) for index in chosen]
