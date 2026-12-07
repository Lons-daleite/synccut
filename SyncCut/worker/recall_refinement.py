"""Experimental fixed-offset recall on gaps left by the first selection."""
import numpy as np

from continuity_search import propose_offsets
from global_selection import CONFLICT_LOSS, EXACT_LOSS, MIN_BOUNDARY_ANCHOR_US, MIN_EXACT_STREAK, runs


BOUNDARY_CONTEXT_US = 250_000
RETRY_WINDOW_US = 750_000


def selected_good(hypotheses, selected, active):
    covered = np.zeros_like(active)
    for begin, end, index in selected:
        covered[begin:end] = hypotheses[index]['good'][begin:end]
    return covered


def extend_selected_boundaries(hypotheses, selected, times, active, max_loss):
    """Extend verified fixed alignments into adjacent blank frames only."""
    protected = np.zeros_like(active)
    for h in hypotheses:
        begin, end = h['begin'], h['end']
        exact = active[begin:end] & h['good'][begin:end] & (h['losses'][begin:end] <= EXACT_LOSS)
        for first, stop in runs(exact):
            if stop - first >= MIN_EXACT_STREAK:
                protected[begin + first:begin + stop] = True

    extended = [list(block) for block in selected]
    reachable = np.zeros_like(active)
    verified = np.zeros_like(active)
    contested = added = blank = 0

    def identity(block):
        h = hypotheses[block[2]]
        return h['source']['id'], h['offset']

    def passes(anchor, start, stop):
        window = slice(start, stop)
        usable = active[window]
        if anchor is None or times[anchor[1]] - times[anchor[0]] < MIN_BOUNDARY_ANCHOR_US:
            return np.zeros_like(usable)
        h = hypotheses[anchor[2]]
        loss = h['losses'][window]
        matches = usable & h['good'][window] & (loss <= max_loss + 1e-6)
        matches &= ~(protected[window] & (loss >= CONFLICT_LOSS))
        reachable[window] |= usable
        verified[window] |= matches
        return matches

    for position, (left, right) in enumerate(zip([None, *selected], [*selected, None])):
        begin = left[1] if left is not None else 0
        end = right[0] if right is not None else len(active)
        if begin >= end or not active[begin:end].any():
            continue
        blank += int(active[begin:end].sum())
        left_limit = min(end, np.searchsorted(times, times[begin] + BOUNDARY_CONTEXT_US, side='right') - 1)
        right_limit = max(begin, np.searchsorted(times, times[end] - BOUNDARY_CONTEXT_US))
        left_ok = passes(left, begin, left_limit)
        right_ok = passes(right, right_limit, end)
        left_stop = begin + int(np.cumprod(left_ok).sum())
        right_start = end - int(np.cumprod(right_ok[::-1]).sum())
        if left_stop > right_start:
            if identity(left) == identity(right):
                left_stop = right_start
            else:
                contested += left_stop - right_start
                left_stop, right_start = right_start, left_stop
        if left_stop > begin:
            extended[position - 1][1] = left_stop
        if right_start < end:
            extended[position][0] = right_start
        added += left_stop - begin + end - right_start

    result = []
    previous = None
    for original, (begin, end, choice) in zip(selected, extended):
        if (previous is not None and previous[1] < original[0] and result[-1][1] == begin
                and identity(result[-1]) == identity(original)):
            begin, _, choice = result.pop()
        result.append((begin, end, choice))
        previous = original
    return result, dict(blankFrames=blank, reachableFrames=int(reachable.sum()),
                        verifiedFrames=int(verified.sum()), contestedFrames=int(contested), addedFrames=int(added))


def keep_boundary_phases(raw, canonical, selected, bounds, active):
    """Reconsider discarded phases that add evidence on a selected boundary."""
    kept = {id(h) for h in canonical}
    covered = selected_good(canonical, selected, active)
    retained = []
    for begin, end, index in selected:
        anchor = canonical[index]
        left = np.searchsorted(bounds, bounds[begin] - BOUNDARY_CONTEXT_US)
        right = np.searchsorted(bounds, bounds[end] + BOUNDARY_CONTEXT_US, side='right') - 1
        edges = np.r_[np.arange(left, min(right, begin + 1)), np.arange(max(left, end - 1), right)]
        missing = np.unique(edges[active[edges] & ~covered[edges]])
        if not len(missing):
            continue
        options = []
        for order, other in enumerate(raw):
            if (id(other) in kept or other['source']['id'] != anchor['source']['id']
                    or other['begin'] > begin or other['end'] < end):
                continue
            original = anchor['indices'][begin:end]
            alternative = other['indices'][begin:end]
            if np.any(np.abs(original - alternative) > 1):
                continue
            added = missing[(missing >= other['begin']) & (missing < other['end']) & other['good'][missing]]
            if not len(added):
                continue
            good = other['good'][begin:end].sum()
            options.append((-len(added), -good, float(other['losses'][begin:end].mean()), order, other))
        if options:
            other = min(options)[-1]
            retained.append(other)
            kept.add(id(other))
    return retained


def nearby_offsets(probes, bounds, info, anchor_offset):
    """Try adjacent display frames on the B clock around an existing alignment."""
    bp = info['bp']
    offsets = set()
    for a_time in bounds[probes]:
        prior = np.searchsorted(bp, a_time + anchor_offset, side='right') - 1
        for index in range(max(0, prior - 2), min(len(bp), prior + 3)):
            left = int(bp[index])
            right = int(bp[index + 1]) if index + 1 < len(bp) else info['source']['durationUs']
            offsets.update((left - int(a_time), (left + right) // 2 - int(a_time)))
    return offsets


def retry_gaps(hypotheses, selected, bounds, active, informative, query_means, sources, verify):
    """Search near selected offsets, then search all B on still unsupported runs."""
    covered = selected_good(hypotheses, selected, active)
    by_id = {info['source']['id']: info for info in sources}
    proposals, checked = 0, {}
    added, added_ids, windows, broad = [], set(), 0, 0

    def search(info, offsets, left, right, support):
        nonlocal proposals
        for offset in sorted(offsets):
            key = (info['source']['id'], int(offset))
            if key not in checked:
                if offset in info['tested']:
                    continue
                proposals += 1
                checked[key] = verify(info, offset)
            for h in checked[key]:
                begin, end = max(left, h['begin']), min(right, h['end'])
                if begin < end and (h['good'][begin:end] & ~covered[begin:end]).any():
                    support[begin - left:end - left] |= h['good'][begin:end]
                    if id(h) not in added_ids:
                        added.append(h)
                        added_ids.add(id(h))

    for start, stop in runs(active & ~covered):
        left = start
        while left < stop:
            right = min(stop, max(left + 1, np.searchsorted(bounds, bounds[left] + RETRY_WINDOW_US)))
            informative_ids = np.flatnonzero(informative[left:right]) + left
            if len(informative_ids):
                windows += 1
                probes = informative_ids[np.unique(np.linspace(0, len(informative_ids) - 1,
                                                                min(5, len(informative_ids)), dtype=int))]
                support = np.zeros(right - left, dtype=bool)
                for begin, end, index in selected:
                    distance = max(bounds[left] - bounds[end], bounds[begin] - bounds[right])
                    if distance > BOUNDARY_CONTEXT_US:
                        continue
                    h = hypotheses[index]
                    info = by_id[h['source']['id']]
                    search(info, nearby_offsets(probes, bounds, info, h['offset']), left, right, support)
                # Entirely low-information frames cannot supply independent seeds.
                if (informative[left:right] & ~support).any():
                    broad += 1
                    for info in sources:
                        offsets = propose_offsets(query_means, bounds[:-1], info['means'], info['bp'],
                                                  left, right, info['source']['durationUs'], max_proposals=3)
                        search(info, offsets, left, right, support)
            left = right
    return added, dict(windows=windows, broadWindows=broad, newOffsets=proposals, addedHypotheses=len(added))
