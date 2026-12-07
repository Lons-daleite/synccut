"""Experimental whole-timeline selection over already verified 1x hypotheses."""
from collections import defaultdict

import numpy as np


BLOCK_COST = 1.2  # Grayscale levels × seconds.
EXACT_LOSS = 1.0
CONFLICT_LOSS = 4.0
MIN_EXACT_STREAK = 3
CONTEXT_SIDE_US = 250_000
CONTEXT_SWITCH_COST = 8.0  # Grayscale levels × seconds.
NEARBY_POSITION_US = 500_000
EQUIVALENT_FRAME_MAE = 3.0
MIN_BOUNDARY_ANCHOR_US = 2_000_000
MIN_DETACHED_BOUNDARY_FRAMES = 3


def runs(mask):
    edges = np.flatnonzero(np.diff(np.r_[False, mask, False].astype(np.int8)))
    return zip(edges[::2], edges[1::2])


def select_global(hypotheses, pts, duration, active, coverage, max_gap, limit, *,
                  anchored=False, repair_boundaries=False, sequence_quota=None, sequence_stats=None,
                  whole_path=False):
    """Solve each active interval independently, with explicit blank steps."""
    chosen = []
    boundaries = np.r_[pts, duration]
    for begin, end in runs(active):
        live = [i for i, h in enumerate(hypotheses) if h['begin'] < end and h['end'] > begin]
        if live:
            chosen.extend(select_interval(hypotheses, live, boundaries, begin, end,
                                          coverage, max_gap, limit, anchored, repair_boundaries,
                                          sequence_quota, sequence_stats, whole_path=whole_path))
    return chosen


def contextual_starts(allowed, times):
    """Find boundaries where some fixed alignment verifies both sides."""
    frame_count = len(times) - 1
    starts = np.searchsorted(times, times + CONTEXT_SIDE_US)
    stops = np.searchsorted(times, times - CONTEXT_SIDE_US, side='right')
    changes = np.zeros(frame_count + 1, dtype=np.int64)
    for row in allowed:
        for left, right in runs(row):
            if starts[left] < stops[right]:
                changes[starts[left]] += 1
                changes[stops[right]] -= 1
    return np.cumsum(changes[:-1]) > 0


def reconcile_nearby(chosen, hypotheses, live, loss, allowed, conflict, begin, coverage, limit, sequence_costs):
    """Recheck adjacent near-offset blocks on the whole interval at one offset."""
    groups = []
    for block in chosen:
        left, _, row = block
        h = hypotheses[live[row]]
        if groups:
            group = groups[-1]
            anchor = hypotheses[live[group[0][2]]]
            if (group[-1][1] == left and anchor['source']['id'] == h['source']['id']
                    and abs(anchor['offset'] - h['offset']) <= NEARBY_POSITION_US):
                group.append(block)
                continue
        groups.append([block])

    reviewed = []
    for group in groups:
        if len(group) == 1:
            reviewed.extend(group)
            continue
        left, right = group[0][0], group[-1][1]
        anchor = hypotheses[live[group[0][2]]]
        options = []
        for row, index in enumerate(live):
            if sequence_costs is not None and not np.isfinite(sequence_costs[row, left]):
                continue
            h = hypotheses[index]
            if (h['source']['id'] != anchor['source']['id'] or h['begin'] > begin + left
                    or h['end'] < begin + right or abs(h['offset'] - anchor['offset']) > NEARBY_POSITION_US):
                continue
            if conflict[row, left:right].any() or not (allowed[row, left] and allowed[row, right - 1]):
                continue
            if allowed[row, left:right].mean() + 1e-12 < coverage:
                continue
            samples = loss[row, left:right]
            if (samples <= min(limit, 12.75)).mean() + 1e-12 < .9:
                continue
            mean = float(samples.mean())
            if mean <= 6:
                options.append((mean, row))
        reviewed.extend([(left, right, min(options)[1])] if options else group)
    return reviewed


def restore_boundary_frames(chosen, allowed, times):
    """Recover verified frames on the fixed offsets of adjacent long blocks."""
    restored = []
    for left, right in zip([None, *chosen], [*chosen, None]):
        begin = 0 if left is None else left[1]
        end = len(times) - 1 if right is None else right[0]
        if begin < end and times[end] - times[begin] <= CONTEXT_SIDE_US:
            rows = sorted({row for start, stop, row in (block for block in (left, right) if block)
                           if times[stop] - times[start] >= MIN_BOUNDARY_ANCHOR_US})
            if rows:
                eligible = allowed[rows, begin:end]
                unique = eligible.sum(axis=0) == 1
                additions = []
                for row, matches in zip(rows, eligible):
                    for first, stop in runs(matches & unique):
                        extends_left = left is not None and left[2] == row and first == 0
                        extends_right = right is not None and right[2] == row and stop == end - begin
                        if extends_left or extends_right or stop - first >= MIN_DETACHED_BOUNDARY_FRAMES:
                            additions.append((begin + first, begin + stop, row))
                restored.extend(sorted(additions))
        if right is not None:
            restored.append(right)

    merged = []
    for left, right, row in restored:
        if merged and (merged[-1][1], merged[-1][2]) == (left, row):
            left = merged.pop()[0]
        merged.append((left, right, row))
    return merged


def select_interval(hypotheses, live, boundaries, begin, end, coverage, max_gap, limit, anchored,
                    repair_boundaries, sequence_quota=None, sequence_stats=None, *, whole_path=False):
    from coverage_matching import matched_ranges

    length = end - begin
    times = boundaries[begin:end + 1]
    seconds = np.diff(times) / 1_000_000
    good = np.zeros((len(live), length), dtype=bool)
    loss = np.full((len(live), length), np.inf, dtype=np.float32)
    protected = np.zeros(length, dtype=bool)
    retimed = np.zeros(len(live), dtype=bool)
    exact_runs = []
    for row, index in enumerate(live):
        h = hypotheses[index]
        left, right = max(begin, h['begin']), min(end, h['end'])
        target = slice(left - begin, right - begin)
        good[row, target] = h['good'][left:right]
        loss[row, target] = h['losses'][left:right]
        retimed[row] = 'retiming' in h
        if retimed[row]:
            # Let variable rates compete without vetoing a unit path in advance.
            continue
        for first, stop in runs(good[row, target] & (loss[row, target] <= EXACT_LOSS)):
            if stop - first >= MIN_EXACT_STREAK:
                protected[left - begin + first:left - begin + stop] = True
                exact_runs.append((index, left + first, left + stop))

    # Sustained near-exact evidence can force a break in a clearly poorer match.
    conflict = protected & (loss >= CONFLICT_LOSS)
    for row in np.flatnonzero(retimed):
        candidate = hypotheses[live[row]]
        independent = np.zeros(length, dtype=bool)
        for index, left, right in exact_runs:
            other = hypotheses[index]
            target = slice(left - begin, right - begin)
            if candidate['source_id'] != other['source_id']:
                independent[target] = True
            else:
                # Neighboring frames of the same action can be sampled with
                # slightly different phase. They do not prove a cut.
                phase = candidate['indices'][left:right] - other['indices'][left:right]
                independent[target] |= np.abs(phase) > 2
        conflict[row] = independent & (loss[row] >= CONFLICT_LOSS)
    allowed = good & ~conflict
    sequence_costs = None
    if sequence_quota is not None:
        from sequence_candidates import rank_openings

        sequence_costs = rank_openings(hypotheses, live, begin, times, allowed, conflict, loss,
                                       coverage, sequence_quota, sequence_stats)
    opening_cost = np.full(length, min(BLOCK_COST, (limit + 1) * 0.085), dtype=float)
    if anchored:
        # A new offset needs more evidence if an independently verified offset
        # can continue through this point. Real cuts and exact inserts break
        # that support and retain the ordinary cost of opening a block.
        opening_cost[contextual_starts(allowed, times)] += CONTEXT_SWITCH_COST
    reward = np.where(allowed, np.maximum(0, limit + 1 - loss), -max(2, limit / 2)) * seconds
    if whole_path:
        # Compare loss only where it materially distinguishes two passing paths.
        best_loss = np.min(np.where(allowed, loss, np.inf), axis=0)
        margin = max(3., min(6., limit * .1))
        difference = np.zeros_like(loss)
        np.subtract(loss, best_loss, out=difference, where=allowed)
        reward = np.where(allowed, limit + 1 - np.maximum(0, difference - margin),
                          -max(2, limit / 2)) * seconds
        opening_cost[1:] += np.where(contextual_starts(allowed, times)[1:], BLOCK_COST, 0)
    bridge_ends = defaultdict(list)
    if max_gap:
        for row, index in enumerate(live):
            h = hypotheses[index]
            first, stop = max(0, h['begin'] - begin), min(length, h['end'] - begin)
            if allowed[row, first:stop].all():
                continue
            # The open states below cover all gap-free trims. Add verified spans
            # that can traverse a weak gap and stay inside this active interval.
            for left, right in matched_ranges(allowed[row], times[:-1], times[-1],
                                              coverage, max_gap, True, conflict[row]):
                if not allowed[row, left:right].all():
                    bridge_ends[right].append((left, row, float(reward[row, left:right].sum())))

    best = np.zeros(length + 1)
    previous = np.arange(-1, length, dtype=np.int64)
    selected = np.full(length + 1, -1, dtype=np.int64)
    open_score = np.full(len(live), -np.inf)
    open_start = np.zeros(len(live), dtype=np.int64)
    retiming_cost = retimed * BLOCK_COST
    for pos in range(length):
        # Restarting opens another block. Keeping an equal-scoring state retains
        # its earlier boundary. The uncovered edge advances without a reward.
        start_score = best[pos] - opening_cost[pos] - retiming_cost
        if sequence_costs is not None:
            start_score = start_score - sequence_costs[:, pos]
        starts = open_score < start_score
        open_start[starts] = pos
        open_score = np.where(allowed[:, pos], np.maximum(open_score, start_score) + reward[:, pos], -np.inf)
        stop = pos + 1
        best[stop] = best[pos]
        row = int(np.argmax(open_score))
        if open_score[row] > best[stop] + 1e-9:
            best[stop], previous[stop], selected[stop] = open_score[row], open_start[row], row
        for left, row, value in bridge_ends.get(stop, ()):
            score = best[left] + value - opening_cost[left] - retiming_cost[row]
            if sequence_costs is not None:
                score -= sequence_costs[row, left]
            if score > best[stop] + 1e-9:
                best[stop], previous[stop], selected[stop] = score, left, row

    chosen = []
    stop = length
    while stop:
        left, row = int(previous[stop]), int(selected[stop])
        if row >= 0:
            chosen.append((left, stop, row))
        stop = left
    chosen.reverse()
    if anchored and not whole_path:
        chosen = reconcile_nearby(chosen, hypotheses, live, loss, allowed, conflict, begin, coverage, limit,
                                  sequence_costs)
    if repair_boundaries:
        chosen = restore_boundary_frames(chosen, allowed, times)
    return [(begin + left, begin + stop, live[row]) for left, stop, row in chosen]


def equivalent_positions(hypotheses, begin, end, primary_index, coverage):
    """Retain distinct verified alignments whose full pictures agree."""
    from coverage_matching import pixel_mean_abs_difference

    primary = hypotheses[primary_index]
    primary_indices = primary['indices'][begin:end]
    primary_pixels = primary['pixels'][primary_indices]
    kept = defaultdict(list)
    kept[primary['source']['id']].append(primary_indices)
    for index, other in enumerate(hypotheses):
        if index == primary_index or other['begin'] > begin or other['end'] < end:
            continue
        if other['good'][begin:end].mean() + 1e-12 < coverage:
            continue
        positions = other['indices'][begin:end]
        same_source = kept[other['source']['id']]
        if any(np.all(np.abs(positions - seen) <= 1) for seen in same_source):
            continue
        # Absolute A/B residuals supply a lower bound on the B/B difference.
        # Check actual pixels for any option that survives this bound.
        first_loss, second_loss = primary['losses'][begin:end], other['losses'][begin:end]
        measured = np.isfinite(first_loss) & np.isfinite(second_loss)
        if np.any(np.abs(first_loss[measured] - second_loss[measured]) > EQUIVALENT_FRAME_MAE):
            continue
        for start in range(0, len(positions), 128):
            frames = slice(start, start + 128)
            losses = pixel_mean_abs_difference(primary_pixels[frames], other['pixels'][positions[frames]])
            if np.any(losses > EQUIVALENT_FRAME_MAE):
                break
        else:
            same_source.append(positions)
            yield index
