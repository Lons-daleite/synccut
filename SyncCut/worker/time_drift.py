"""Verify constant playback rates from presentation timestamps and pixels."""
import numpy as np

from coverage_matching import pixel_mean_abs_difference
from global_selection import runs


def source_times(a_times, a_origin, b_origin, rate):
    return b_origin + np.floor(rate * (np.asarray(a_times) - a_origin) + .5).astype(np.int64)


def retimed_evidence(matcher, source_id, fit, start, stop):
    source = matcher.sources[source_id]
    times = source_times(matcher.times[start:stop + 1], fit['aStartUs'], fit['sourceInUs'], fit['rate'])
    positions = np.searchsorted(source.pts, times[:-1], side='right') - 1
    if np.any(positions < 0) or times[-1] > source.duration:
        return None
    loss = pixel_mean_abs_difference(matcher.query[start:stop], source.pixels[positions])
    passing = matcher.informative[start:stop] & (loss <= matcher.limit + 1e-6)
    return positions, loss, passing


def neighboring_groups(matcher, blocks):
    group = []
    for block in blocks:
        if group:
            previous = group[-1]
            step = matcher.sources[previous.source].step
            if (block.source != previous.source or block.start != previous.stop
                    or abs(block.offset - previous.offset) > step + 2):
                yield group
                group = []
        group.append(block)
    if group:
        yield group


def fit_drift(matcher, group):
    if len(group) < 5:
        return None
    source = matcher.sources[group[0].source]
    times = matcher.times
    begin, end = group[0].start, group[-1].stop
    pivot = group[len(group) // 2].start
    anchor = int(times[begin])
    train = group[:len(group) // 2]
    changes = np.diff([b.offset for b in group])
    meaningful = changes[np.abs(changes) >= source.step / 2]
    if len(meaningful) < 4 or not (np.all(meaningful < 0) or np.all(meaningful > 0)):
        return None
    if min(times[pivot] - anchor, times[end] - times[pivot]) < 750_000:
        return None

    offsets = np.asarray([b.offset for b in train])
    changes_in_train = [b for previous, b in zip(train, train[1:])
                        if abs(b.offset - previous.offset) >= source.step / 2]
    if len(changes_in_train) < 2:
        return None
    drift, intercept = np.polyfit([times[b.start] - anchor for b in changes_in_train],
                                 [b.offset for b in changes_in_train], 1)
    rate = 1 + drift
    if rate <= 0 or abs(drift) * (times[end] - times[pivot]) < source.step:
        return None

    def losses(rate, offset, start, stop, indices=None):
        time = times[start:stop] if indices is None else times[indices]
        targets = source_times(time, anchor, anchor + offset, rate)
        position = np.searchsorted(source.pts, targets, side='right') - 1
        end_target = anchor + offset + rate * (times[stop] - anchor)
        if np.any(position < 0) or end_target > source.duration:
            return None
        query = matcher.query[start:stop] if indices is None else matcher.query[indices]
        return pixel_mean_abs_difference(query, source.pixels[position])

    def best_on_first_half(rate, centers, phases):
        # Try subframe phases using only the fit interval's pixels.
        samples = np.linspace(begin, pivot - 1, min(pivot - begin, 96), dtype=np.int64)
        options = []
        for center in centers:
            for phase in phases:
                offset = int(round(center + phase * source.step))
                values = losses(rate, offset, begin, pivot, samples)
                if values is not None:
                    options.append((float(values.mean()), offset))
        return min(options) if options else None

    fitted = best_on_first_half(rate, [intercept], np.linspace(-.5, 1.5, 65))
    original = best_on_first_half(1, sorted(set(offsets.tolist())), (0, .25, .5, .75))
    if fitted is None or original is None:
        return None
    _, offset = fitted
    training = losses(rate, offset, begin, pivot)
    retimed = losses(rate, offset, pivot, end)
    unchanged = losses(1, original[1], pivot, end)
    if retimed is None or unchanged is None:
        return None
    informative = matcher.informative[pivot:end]
    passing = informative & (retimed <= matcher.limit + 1e-6)
    if (not informative.any() or not passing[0] or not passing[-1]
            or passing.mean() + 1e-12 < matcher.coverage
            or any(times[pivot + stop] - times[pivot + start] > matcher.max_gap
                   for start, stop in runs(~passing))):
        return None
    rate_loss = float(retimed[informative].mean())
    original_loss = float(unchanged[informative].mean())
    if original_loss - rate_loss < max(3, original_loss * .25):
        return None
    return dict(sourceAssetId=source.asset_id, aStartUs=anchor, aEndUs=int(times[end]),
                validationStartUs=int(times[pivot]), sourceInUs=anchor + offset,
                sourceOutUs=int(source_times(times[end], anchor, anchor + offset, rate)),
                rate=float(rate), trainingMae=float(training.mean()), validationMae=rate_loss,
                unitSpeedValidationMae=original_loss,
                validationPassUs=int(matcher.durations[pivot:end][passing].sum()),
                offsetChanges=len(meaningful), eligibleForDraft=False)


def diagnose_time_drift(matcher, blocks):
    return [candidate for group in neighboring_groups(matcher, blocks)
            if (candidate := fit_drift(matcher, group)) is not None]


def _distinct_positions(loss, limit, quota):
    kept = []
    for position in np.argsort(loss, kind='stable'):
        if loss[position] > limit:
            break
        if all(abs(position - previous) > 2 for previous in kept):
            kept.append(int(position))
        if len(kept) == quota:
            break
    return kept


def _rank_sampled_paths(delta, loss, source_pts, origins, rates, limit, coverage):
    targets = origins[:, None] + np.floor(rates[:, None] * delta + .5).astype(np.int64)
    positions = np.searchsorted(source_pts, targets, side='right') - 1
    valid = np.all((positions >= 0) & (targets < source_pts[-1]), axis=1)
    if not valid.any():
        return []
    positions, origins, rates = positions[valid], origins[valid], rates[valid]
    errors = loss[np.arange(len(delta)), positions]
    passing = errors <= limit + 1e-6
    supported = passing[:, 0] & passing[:, -1] & (passing.mean(axis=1) >= coverage)
    for samples in np.array_split(passing, 3, axis=1):
        supported &= samples.mean(axis=1) >= coverage
    return sorted(zip((~passing[supported]).sum(axis=1), errors[supported].mean(axis=1),
                      origins[supported], rates[supported]))


def _distinct_paths(ranked, duration, step, quota):
    kept = []
    for item in ranked:
        _, _, origin, rate = item
        if all(max(abs(origin - b), abs(origin - b + (rate - r) * duration)) > step
               for _, _, b, r in kept):
            kept.append(item)
        if len(kept) == quota:
            break
    return kept


def _rank_weak_frames(matcher, source, start, stop, ranked):
    """Resolve close phases on frames that the initial sample skipped."""
    _, _, origin, rate = ranked[0]
    anchor = int(matcher.times[start])
    mapped = source_times(matcher.times[start:stop], anchor, origin, rate)
    indices = np.searchsorted(source.pts, mapped, side='right') - 1
    if np.any(indices < 0) or mapped[-1] >= source.duration:
        return ranked
    errors = pixel_mean_abs_difference(matcher.query[start:stop], source.pixels[indices])
    failures = np.flatnonzero(matcher.informative[start:stop] & (errors > matcher.limit + 1e-6))
    if not len(failures):
        return ranked
    weak = failures[np.argsort(errors[failures])[-8:]] + start
    origins = np.asarray([item[2] for item in ranked])
    rates = np.asarray([item[3] for item in ranked])
    unsuccessful = np.zeros(len(ranked), dtype=np.int64)
    for index in weak:
        target = source_times(matcher.times[index], anchor, origins, rates)
        positions = np.searchsorted(source.pts, target, side='right') - 1
        unique, inverse = np.unique(np.maximum(0, positions), return_inverse=True)
        frame = np.broadcast_to(matcher.query[index], (len(unique), *matcher.query.shape[1:]))
        loss = pixel_mean_abs_difference(frame, source.pixels[unique])
        unsuccessful += (positions < 0) | (target >= source.duration) | (loss[inverse] > matcher.limit + 1e-6)
    scored = [(misses + item[0], item) for misses, item in zip(unsuccessful, ranked)]
    return [item for _, item in sorted(scored)]


def search_fragmented_rates(matcher, group, *, quota):
    """Propose rates from independently retrieved frames around one run of B clips."""
    start, stop, source_id = group[0].start, group[-1].stop, group[0].source
    source = matcher.sources[source_id]
    start_us, stop_us = map(int, matcher.times[[start, stop]])
    duration = stop_us - start_us
    margin = 1_500_000
    left = max(0, min(int(matcher.times[s.start]) + s.offset for s in group) - margin)
    right = min(source.duration, max(int(matcher.times[s.stop]) + s.offset for s in group) + margin)
    if right - left > 2 * duration + 2 * margin:
        return []
    begin = max(0, int(np.searchsorted(source.pts, left, side='right')) - 1)
    end = int(np.searchsorted(source.pts, right))
    if end - begin < 2:
        return []
    pts = np.r_[source.pts[begin:end], right]
    frame_indices = np.unique(np.linspace(start, stop - 1, 53, dtype=np.int64))
    frame_indices = frame_indices[matcher.informative[frame_indices]]
    if len(frame_indices) < 12 or frame_indices[0] != start or frame_indices[-1] != stop - 1:
        return []
    delta = matcher.times[frame_indices] - start_us
    pictures = source.pixels[begin:end].astype(np.int16)
    loss = np.empty((len(delta), len(pictures)), dtype=np.float32)
    for i, frame in enumerate(matcher.query[frame_indices]):
        differences = np.subtract(pictures, frame, dtype=np.int16)
        np.abs(differences, out=differences)
        loss[i] = differences.mean(axis=(1, 2))

    anchor_centers = pts[:-1] + np.diff(pts) // 2
    anchors = [_distinct_positions(row, matcher.seed_limit + 1e-6, quota) for row in loss]
    origin_rates = []
    for i in range(5):
        for j in range(len(delta) - 5, len(delta)):
            left_times = anchor_centers[anchors[i]][:, None]
            right_times = anchor_centers[anchors[j]][None, :]
            rates = (right_times - left_times) / (delta[j] - delta[i])
            origins = np.rint(left_times - rates * delta[i]).astype(np.int64)
            valid = (.5 <= rates) & (rates <= 2) & (abs(rates - 1) * duration >= 2 * source.step)
            origin_rates.extend(zip(origins[valid], rates[valid]))
    if not origin_rates:
        return []
    origins, rates = np.asarray(origin_rates).T
    rank = _rank_sampled_paths(delta, loss, pts, origins.astype(np.int64), rates,
                               matcher.limit, matcher.coverage)
    initial = _distinct_paths(rank, duration, source.step, quota)
    if not initial:
        return []

    # Resolve the subframe uncertainty of both endpoints of each sampled fit.
    for span in (source.step, source.step / 4):
        shifts = np.rint(np.linspace(-span, span, 9)).astype(np.int64)
        refined_origins, refined_rates = [], []
        for _, _, origin, rate in initial:
            refined_origins.extend(np.repeat(origin + shifts, len(shifts)))
            refined_rates.extend((rate + (shifts[None, :] - shifts[:, None]) / duration).ravel())
        origins, rates = np.asarray(refined_origins), np.asarray(refined_rates)
        valid = (.5 <= rates) & (rates <= 2) & (abs(rates - 1) * duration >= 2 * source.step)
        rank = _rank_sampled_paths(delta, loss, pts, origins[valid], rates[valid], matcher.limit, matcher.coverage)
        initial = _distinct_paths(rank, duration, source.step, quota)
        if not initial:
            return []

    # Compare against the strongest fixed-speed mapping in the same B neighborhood.
    fixed_origins = np.r_[pts[:-1], anchor_centers]
    fixed_positions = np.searchsorted(pts, fixed_origins[:, None] + delta, side='right') - 1
    valid = np.all(fixed_positions < len(pictures), axis=1)
    if not valid.any():
        return []
    fixed_loss = float(loss[np.arange(len(delta)), fixed_positions[valid]].mean(axis=1).min())
    plausible = [item for item in rank if fixed_loss - item[1] >= max(3., fixed_loss * .25)]
    if plausible:
        plausible = _rank_weak_frames(matcher, source, start, stop, plausible)
    return [dict(sourceAssetId=source.asset_id, aStartUs=start_us, aEndUs=stop_us, sourceInUs=int(origin),
                 rate=float(rate)) for _, _, origin, rate in _distinct_paths(plausible, duration, source.step, quota)]
