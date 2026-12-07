"""Bound fixed-offset candidates using evidence after the seed frame."""
import numpy as np


LOOKAHEAD_US = 2_000_000
SHORTLIST_MAX = 10
MAX_EARLY_COST = 1.2  # Grayscale levels × seconds.


def rank_openings(hypotheses, live, begin, times, allowed, conflict, loss, coverage, quota, stats):
    """Allow at most quota distinct locations to start at an A frame.

    Seed quality controls admission. Surviving locations each follow one B
    mapping in the same future window. A weaker continuation costs more to
    open, while an already open block keeps its original per-frame evidence.
    """
    if not 1 <= quota <= SHORTLIST_MAX:
        raise ValueError('Candidate quota must be between 1 and 10')
    inputs = [hypotheses[index] for index in live]
    seed_order = np.argsort(np.where(allowed, loss, np.inf), axis=0, kind='stable')
    costs = np.full(allowed.shape, np.inf)
    max_stops = np.searchsorted(times, times[:-1] + LOOKAHEAD_US, side='right') - 1
    durations = np.diff(times)
    fills = stats['retainedHistogram']
    for pos, rows in enumerate(seed_order.T):
        retained = []
        positions = {}
        for row in rows:
            if not allowed[row, pos]:
                break
            h = inputs[row]
            b_index = h['indices'][begin + pos]
            nearby = positions.setdefault(h['source']['id'], [])
            if any(abs(b_index - other) <= 1 for other in nearby):
                continue
            nearby.append(b_index)
            retained.append(row)
            if len(retained) == quota:
                break
        fills[len(retained)] += 1
        if not retained:
            continue
        scores = []
        for row in retained:
            stop = max(pos + 1, min(max_stops[pos], inputs[row]['end'] - begin))
            barrier = np.flatnonzero(conflict[row, pos:stop])
            if len(barrier):
                stop = pos + barrier[0]
            passed = allowed[row, pos:stop]
            counts = np.cumsum(passed)
            prefixes = np.flatnonzero(passed & (counts + 1e-9 >= coverage * np.arange(1, len(passed) + 1)))
            length = prefixes[-1] + 1
            good = passed[:length]
            support = int(durations[pos:pos + length][good].sum())
            quality = float(loss[row, pos:pos + length][good].mean())
            scores.append((support, counts[length - 1] / length, -quality, length, row))
        best_support, _, _, best_length, best_row = max(scores)
        for support, _, _, length, row in scores:
            shared = slice(pos, pos + min(length, best_length))
            matched = allowed[row, shared] & allowed[best_row, shared]
            extra_loss = float((loss[row, shared][matched] - loss[best_row, shared][matched]).mean())
            duration_cost = (best_support - support) * MAX_EARLY_COST / 1_000_000
            costs[row, pos] = min(MAX_EARLY_COST, duration_cost + max(0, extra_loss) * .1)
    return costs
