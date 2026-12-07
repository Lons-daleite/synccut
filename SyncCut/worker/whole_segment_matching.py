"""Follow ten distinct B positions to their verified endpoints before choosing."""
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache

import numpy as np

import frame_features as builtin_features
from coverage_matching import pixel_mean_abs_difference, stable_range
from global_selection import runs

QUOTA = 10
SEED_SIMILARITY_FACTOR = .8
SEED_LEAD_US = 100_000
CUT_REVIEW_US = 500_000
HASH_HITS_PER_SOURCE = 32
RECHECK_STEP_US = 500_000
RECHECK_EVIDENCE_US = 250_000
MIN_SWITCH_SUPPORT_US = 100_000


@dataclass(frozen=True)
class Source:
    asset_id: str
    duration: int
    pts: np.ndarray
    pixels: np.ndarray
    hashes: np.ndarray
    step: int
    regular: bool


@dataclass(frozen=True)
class Segment:
    start: int
    stop: int
    source: int
    offset: int


def clocks(pts, duration):
    times = np.r_[np.asarray(pts, dtype=np.int64), duration]
    steps = np.diff(times)
    return times, max(1, int(np.median(steps))), np.ptp(steps) <= 1


def load_inputs(folder, alias, frame_features=builtin_features):
    pixels = np.load(folder / alias / 'compact_frames.npy', mmap_mode='r', allow_pickle=False)
    hashes = frame_features.read(folder / alias)
    if len(hashes) != len(pixels):
        raise ValueError('pHash and compact frame counts differ')
    return pixels, hashes


class SegmentMatcher:
    def __init__(self, query, hashes, times, sources, settings, *, quality_weighted=False, frame_features=builtin_features):
        self.query, self.hashes, self.times = query, hashes, times
        self.search_hashes = frame_features.search
        self.durations = np.diff(times)
        self.step = max(1, int(np.median(self.durations)))
        self.regular = np.ptp(self.durations) <= 1
        self.informative = ~frame_features.low_information(query)
        self.sources = sources
        self.similarity = float(settings['frameSimilarity'])
        self.limit = 255 * (1 - self.similarity / 100)
        self.seed_limit = 255 * (1 - self.similarity * SEED_SIMILARITY_FACTOR / 100)
        self.coverage = float(settings['segmentCoverage']) / 100
        self.max_gap = int(settings['maxGapUs'])
        self.quality_weighted = quality_weighted
        self.stats = Counter(searchedFrames=0, testedWalks=0, passedWalks=0, maxWalkUs=0,
                             selectedBeforeCutReview=0, joins=0, shiftedCuts=0)
        self.histogram = [0] * (QUOTA + 1)
        self.seed_trace = None

    def rank(self, proposal):
        support, ratio, negative_loss, _ = proposal
        if self.quality_weighted:
            return (support * max(0., 1 + negative_loss / (self.limit + 1)),
                    support, ratio, negative_loss)
        return support, ratio, negative_loss

    def seeds(self, start):
        hits = []
        for source_id, source in enumerate(self.sources):
            distances, positions = self.search_hashes(source.hashes, self.hashes[start:start + 1],
                                                      k=HASH_HITS_PER_SOURCE)
            positions = positions[0]
            query = np.broadcast_to(self.query[start], (len(positions), *self.query.shape[1:]))
            losses = pixel_mean_abs_difference(query, source.pixels[positions])
            for loss, distance, position in zip(losses, distances[0], positions):
                if loss <= self.seed_limit + 1e-6 or self.seed_trace is not None:
                    hits.append((float(loss), int(distance), source_id, int(position)))
        chosen = []
        trace = []
        positions_by_source = {}
        for loss, _, source_id, position in sorted(hits):
            nearby = positions_by_source.setdefault(source_id, [])
            if loss > self.seed_limit + 1e-6:
                decision = 'below-seed-threshold'
            elif any(abs(position - old) <= 1 for old in nearby):
                decision = 'adjacent-duplicate'
            elif len(chosen) == QUOTA:
                decision = 'quota'
            else:
                chosen.append((source_id, position))
                nearby.append(position)
                decision = 'retained'
            if self.seed_trace is not None:
                trace.append((source_id, position, 100 * (1 - loss / 255), decision))
            elif len(chosen) == QUOTA:
                break
        if self.seed_trace is not None:
            self.seed_trace[int(start)] = trace
        self.stats['searchedFrames'] += 1
        self.histogram[len(chosen)] += 1
        return chosen

    def evidence(self, source_id, offset, start, stop):
        source = self.sources[source_id]
        targets = self.times[start:stop] + offset
        positions = np.searchsorted(source.pts, targets, side='right') - 1
        valid = (positions >= 0) & (self.times[start + 1:stop + 1] + offset <= source.duration)
        losses = np.full(stop - start, np.inf)
        if valid.any():
            losses[valid] = pixel_mean_abs_difference(self.query[start:stop][valid], source.pixels[positions[valid]])
        passing = self.informative[start:stop] & (losses <= self.limit + 1e-6)
        return positions, losses, passing

    def walk(self, source_id, offset, anchor, end):
        """Return the farthest admissible prefix and its whole-segment evidence."""
        begin = None
        last_good = anchor
        passing = good_us = 0
        total_loss = 0.
        best = None
        for chunk in range(anchor, end, 128):
            stop = min(chunk + 128, end)
            _, losses, good = self.evidence(source_id, offset, chunk, stop)
            for index, (loss, passed) in enumerate(zip(losses, good), chunk):
                if not np.isfinite(loss):
                    return best
                if begin is None:
                    if self.times[index] - self.times[anchor] > SEED_LEAD_US:
                        return None
                    if not passed:
                        continue
                    begin = index
                total_loss += loss
                if not passed:
                    if self.times[index + 1] - self.times[last_good] > self.max_gap:
                        return best
                    continue
                last_good = index + 1
                passing += 1
                good_us += self.durations[index]
                span = last_good - begin
                if passing + 1e-9 >= self.coverage * span:
                    best = (int(good_us), passing / span, -float(total_loss / span),
                            Segment(begin, last_good, source_id, offset))
        return best

    def proposals(self, start, end):
        options = []
        for source_id, position in self.seeds(start):
            source = self.sources[source_id]
            step = int(source.pts[position + 1] - source.pts[position]) if position + 1 < len(source.pts) else (
                source.duration - int(source.pts[position]))
            offset = int(source.pts[position] - self.times[start])
            interval = min(self.step, step)
            phases = (0,) if self.regular and source.regular and abs(self.step - source.step) <= 1 else (
                0, interval // 4, interval // 2, 3 * interval // 4)
            best = None
            for phase in dict.fromkeys(phases):
                self.stats['testedWalks'] += 1
                walked = self.walk(source_id, offset + phase, start, end)
                if walked is not None:
                    self.stats['passedWalks'] += 1
                    self.stats['maxWalkUs'] = max(self.stats['maxWalkUs'], int(
                        self.times[walked[3].stop] - self.times[walked[3].start]))
                    if best is None or self.rank(walked) > self.rank(best):
                        best = walked
            if best is not None:
                options.append(best)
        return options

    def verified(self, segment):
        if segment.stop <= segment.start:
            return False
        _, losses, good = self.evidence(segment.source, segment.offset, segment.start, segment.stop)
        if not (good[0] and good[-1]) or good.mean() + 1e-12 < self.coverage or not np.isfinite(losses).all():
            return False
        return all(self.times[segment.start + b] - self.times[segment.start + a] <= self.max_gap
                   for a, b in runs(~good))

    def recheck_points(self, block, after, shot_cuts):
        left, right = self.times[[block.start, block.stop]]
        periodic = np.searchsorted(self.times, np.arange(left + RECHECK_STEP_US, right, RECHECK_STEP_US))
        cuts = shot_cuts[(shot_cuts > block.start) & (shot_cuts < block.stop)]
        for point in np.union1d(periodic, cuts):
            if after < point < block.stop and self.informative[point]:
                yield int(point), point in cuts

    def strongest_challenger(self, block, proposals, point):
        options = []
        minimum_gain = max(3., min(6., self.limit * .1))
        for rank in proposals:
            other = rank[3]
            if (other.source == block.source
                    and abs(other.offset - block.offset) <= self.sources[block.source].step):
                continue
            begin = other.start
            stop = min(block.stop, other.stop, int(np.searchsorted(
                self.times, self.times[point] + RECHECK_EVIDENCE_US, side='right') - 1))
            if stop <= begin or self.times[stop] - self.times[begin] < MIN_SWITCH_SUPPORT_US:
                continue
            _, current_loss, current_good = self.evidence(block.source, block.offset, begin, stop)
            _, new_loss, new_good = self.evidence(other.source, other.offset, begin, stop)
            durations = self.durations[begin:stop]
            advances = new_good & (current_loss - new_loss >= minimum_gain)
            support = int(durations[advances].sum())
            if (support < MIN_SWITCH_SUPPORT_US or support * 4 < durations.sum() * 3
                    or durations[new_good].sum() < durations[current_good].sum()):
                continue
            gain = current_loss.mean() - new_loss.mean()
            if gain >= minimum_gain:
                options.append((support, float(gain), self.rank(rank), other))
        return max(options, key=lambda item: item[:3])[-1] if options else None

    def move_switch_back(self, block, other):
        first = max(block.start, int(np.searchsorted(self.times, self.times[other.start] - CUT_REVIEW_US)))
        _, current_loss, _ = self.evidence(block.source, block.offset, first, other.start)
        _, new_loss, new_good = self.evidence(other.source, other.offset, first, other.start)
        stronger = new_good & (np.minimum(current_loss, 256) - np.minimum(new_loss, 256) >= 3)
        failed = np.flatnonzero(~stronger)
        begin = first + int(failed[-1]) + 1 if len(failed) else first
        earlier = Segment(begin, other.stop, other.source, other.offset)
        if begin < other.start and self.verified(earlier):
            return earlier
        return other

    def recheck_block(self, block, end, search, shot_cuts, ambiguous):
        chosen = []
        checkpoint_floor = block.start
        while True:
            for point, cut in self.recheck_points(block, checkpoint_floor, shot_cuts):
                self.stats['midBlockChecks'] += 1
                stop = min(block.stop, int(np.searchsorted(self.times, self.times[point] + RECHECK_EVIDENCE_US)))
                _, losses, good = self.evidence(block.source, block.offset, point, stop)
                informative = self.informative[point:stop]
                weak = ((informative & ~good).any()
                        or losses[informative].mean() >= max(4., self.limit * .2))
                if not (weak or cut or ambiguous):
                    continue
                ambiguous = False
                self.stats['midBlockSearches'] += 1
                other = self.strongest_challenger(block, search(point, end), point)
                if other is None:
                    continue
                other = self.move_switch_back(block, other)
                if other.start > block.start:
                    # Retain only a verified prefix. The previous path can
                    # itself have an unmatched tail just before the switch.
                    _, _, good = self.evidence(block.source, block.offset, block.start, other.start)
                    last = int(np.flatnonzero(good)[-1]) + block.start + 1
                    prefix = Segment(block.start, last, block.source, block.offset)
                    if not self.verified(prefix):
                        continue
                    chosen.append(prefix)
                self.stats['midBlockSwitches'] += 1
                checkpoint_floor = point
                block = other
                break
            else:
                return [*chosen, block]

    def close_alternative(self, proposal, alternatives):
        support, _, loss, block = proposal
        return any(other != block
                   and (other.source != block.source
                        or abs(other.offset - block.offset) > self.sources[block.source].step)
                   and length >= support * .9 and abs(loss - quality) <= 3
                   for length, _, quality, other in alternatives)

    def reconcile(self, left, right):
        gap = self.times[right.start] - self.times[left.stop]
        if gap > max(CUT_REVIEW_US, self.max_gap):
            return left, right
        if left.source == right.source and abs(left.offset - right.offset) <= self.sources[left.source].step:
            # A shared alignment may span a weak interval under the user's coverage and gap rules.
            for offset in dict.fromkeys((left.offset, right.offset)):
                joined = Segment(left.start, right.stop, left.source, offset)
                if self.verified(joined):
                    self.stats['joins'] += 1
                    return (joined,)

        window_start = max(left.start + 1, int(np.searchsorted(self.times, self.times[left.stop] - CUT_REVIEW_US)))
        window_end = min(right.stop - 1, int(np.searchsorted(self.times, self.times[right.start] + CUT_REVIEW_US)))
        if window_start >= window_end:
            return left, right
        _, left_loss, left_good = self.evidence(left.source, left.offset, window_start, window_end)
        _, right_loss, right_good = self.evidence(right.source, right.offset, window_start, window_end)
        # Extend only along a contiguous run of passing frames. Do not hide a real gap.
        left_stop = left.stop
        while left_stop < window_end and left_good[left_stop - window_start]:
            left_stop += 1
        right_start = right.start
        while right_start > window_start and right_good[right_start - window_start - 1]:
            right_start -= 1
        if left_stop < right_start:
            proposed = Segment(left.start, left_stop, left.source, left.offset), Segment(
                right_start, right.stop, right.source, right.offset)
        else:
            good_left = np.r_[0, np.cumsum(left_good * self.durations[window_start:window_end])]
            good_right = np.r_[0, np.cumsum(right_good * self.durations[window_start:window_end])]
            bad_loss = 256
            loss_left = np.r_[0, np.cumsum(np.minimum(left_loss, bad_loss))]
            loss_right = np.r_[0, np.cumsum(np.minimum(right_loss, bad_loss))]
            choices = []
            for cut in range(max(right_start, window_start + 1), min(left_stop, window_end - 1) + 1):
                i = cut - window_start
                if left_good[i - 1] and right_good[i]:
                    support = good_left[i] + good_right[-1] - good_right[i]
                    loss = loss_left[i] + loss_right[-1] - loss_right[i]
                    choices.append((support, -loss, -abs(cut - left.stop), cut))
            if not choices:
                return left, right
            cut = max(choices)[-1]
            proposed = Segment(left.start, cut, left.source, left.offset), Segment(
                cut, right.stop, right.source, right.offset)
        if proposed != (left, right) and all(self.verified(block) for block in proposed):
            self.stats['shiftedCuts'] += 1
            return proposed
        return left, right

    def select(self, active, *, recheck=False, search=None):
        selected = []
        if recheck:
            from continuity_search import adaptive_shot_cuts

            means = self.query.reshape(len(self.query), 8, 8, 8, 8).mean(axis=(2, 4), dtype=np.float32)
            shot_cuts = adaptive_shot_cuts(means)
            search = search or lru_cache(maxsize=128)(self.proposals)
        else:
            search = search or self.proposals
        for start, stop in runs(active):
            interval = []
            pending = {}
            pos = start
            while pos < stop:
                alternatives = []
                if self.informative[pos]:
                    alternatives = search(pos, stop)
                    for proposal in alternatives:
                        begin = proposal[3].start
                        old = pending.get(begin)
                        if old is None or self.rank(proposal) > self.rank(old):
                            pending[begin] = proposal
                proposal = pending.pop(pos, None)
                if proposal is None:
                    pos += 1
                    continue
                block = proposal[3]
                self.stats['selectedBeforeCutReview'] += 1
                reviewed = self.recheck_block(block, stop, search, shot_cuts,
                                              self.close_alternative(proposal, alternatives)) if recheck else [block]
                if interval:
                    interval[-1:] = self.reconcile(interval[-1], reviewed[0])
                else:
                    interval.append(reviewed[0])
                interval.extend(reviewed[1:])
                pos = reviewed[-1].stop
                pending = {begin: item for begin, item in pending.items() if begin >= pos}
            selected.extend(interval)
        return selected

    def report(self, selected, job_id, *, diagnostics=False):
        blocks = []
        for i, block in enumerate(selected):
            begin, end, source_id, offset = block.start, block.stop, block.source, block.offset
            evidence = self.evidence(source_id, offset, begin, end)
            blocks.append(self.report_block(begin, end, source_id, int(self.times[begin]) + offset,
                                            int(self.times[end]) + offset, evidence, job_id, i,
                                            diagnostics=diagnostics))
        return blocks

    def report_block(self, begin, end, source_id, source_in, source_out, evidence, job_id, i, *,
                     diagnostics=False, retiming=None):
        source = self.sources[source_id]
        indices, losses, good = evidence
        frame_times = self.times[begin:end]
        a_start, a_end = int(self.times[begin]), int(self.times[end])
        stable_begin, stable_end = stable_range(good, frame_times, a_end, 0, len(good), self.coverage)
        bounds = self.times[begin:end + 1]
        result = dict(
            id=f'{job_id}-whole-segment{i}', matchRunId=job_id, sourceAssetId=source.asset_id,
            aStartUs=a_start, aEndUs=a_end, sourceInUs=source_in, sourceOutUs=source_out,
            mapping=[dict(aUs=int(t), sourceUs=int(source.pts[j])) for t, j in zip(frame_times, indices)],
            eligibleForDraft=retiming is None, reviewReasons=['coverage_unit_speed_verified'],
            stableRange=dict(aStartUs=int(bounds[stable_begin]), aEndUs=int(bounds[stable_end])),
            rawScores=dict(pixel_mae_mean=float(losses.mean()), pixel_p95=float(np.percentile(losses, 95)),
                           matched_frame_ratio=float(good.mean()), matched_frames=int(good.sum()),
                           total_frames=len(good)))
        if retiming is None:
            result['rawScores']['unit_offset_us'] = source_in - a_start
        else:
            result['playbackRate'] = retiming['rate']
            result['retiming'] = retiming
            result['reviewReasons'] = ['coverage_retimed_experimental']
        if diagnostics:
            result['passing'] = good.tolist()
        return result


def whole_segment_candidates(folder, reference, assets, aliases, job_id, settings, load_pts, ranges, *,
                             quality_weighted=False, recheck=False, compare_paths=False, path_only=None,
                             for_draft=False, progress=None, frame_features=builtin_features):
    query, hashes = load_inputs(folder, 'reference', frame_features)
    times, _, _ = clocks(load_pts(reference), reference['durationUs'])
    if len(query) + 1 != len(times):
        raise ValueError('A frame count differs from PTS')
    sources = []
    for alias, asset in zip(aliases, assets):
        if aliases[alias] != asset['id']:
            raise ValueError('B aliases do not match source order')
        pixels, source_hashes = load_inputs(folder, alias, frame_features)
        boundaries, step, regular = clocks(load_pts(asset), asset['durationUs'])
        if len(pixels) + 1 != len(boundaries):
            raise ValueError('B frame count differs from PTS')
        sources.append(Source(asset['id'], asset['durationUs'], boundaries[:-1], pixels, source_hashes, step, regular))
    active = np.zeros(len(query), dtype=bool)
    for span in ranges:
        active |= (times[:-1] >= span['aStartUs']) & (times[1:] <= span['aEndUs'])
    matcher = SegmentMatcher(query, hashes, times, sources, settings, quality_weighted=quality_weighted,
                             frame_features=frame_features)
    if for_draft:
        from whole_path_matching import draft_report

        return draft_report(matcher, active, job_id, folder, progress)
    if compare_paths:
        from whole_path_matching import compare_whole_paths

        return compare_whole_paths(matcher, active, job_id, folder, path_only=path_only)
    blocks = matcher.report(matcher.select(active, recheck=recheck), job_id)
    stats = dict(matcher.stats, quota=QUOTA, retainedHistogram=matcher.histogram, qualityWeighted=quality_weighted,
                 recheck=recheck, minimumSeedSimilarity=matcher.similarity * SEED_SIMILARITY_FACTOR)
    return blocks, stats
