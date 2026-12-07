"""Experimental replay and whole-interval selection over original and retimed paths."""
from dataclasses import asdict, replace
from hashlib import sha256
import json

import numpy as np

from global_selection import equivalent_positions, runs, select_global
from time_drift import diagnose_time_drift, retimed_evidence, search_fragmented_rates, source_times
from whole_segment_matching import CUT_REVIEW_US, QUOTA, Segment


def collect_paths(matcher, active, original, search):
    """Keep the incumbent and every distinct projected path returned by a seed."""
    for start, stop in runs(active):
        covered = np.zeros(stop - start, dtype=bool)
        for block in original:
            if not start <= block.start < stop:
                continue
            covered[block.start - start:block.stop - start] = True
            _, loss, good = matcher.evidence(block.source, block.offset, block.start, block.stop)
            informative = matcher.informative[block.start:block.stop]
            unusual = informative & (~good | (loss >= max(4., matcher.limit * .2)))
            for first, last in runs(unusual):
                # Include a point inside brief departures between periodic checks.
                for i in {first, (first + last - 1) // 2}:
                    search(block.start + i, stop)
        for left, right in runs(~covered):
            for i in range(start + left, start + right):
                if matcher.informative[i]:
                    search(i, stop)


def make_pool(matcher, start, stop, original, snapshot):
    ranges = {}
    for block in original:
        if start <= block.start < stop:
            ranges.setdefault((block.source, block.offset), []).append((block.start, block.stop))
    for (point, end), proposals in snapshot.items():
        if not start <= point < stop or end != stop:
            continue
        for _, _, _, block in proposals:
            first = max(start, int(np.searchsorted(matcher.times, matcher.times[block.start] - CUT_REVIEW_US)))
            _, _, good = matcher.evidence(block.source, block.offset, first, block.start)
            failures = np.flatnonzero(~good)
            begin = first + int(failures[-1]) + 1 if len(failures) else first
            ranges.setdefault((block.source, block.offset), []).append((begin, block.stop))
    hypotheses = []
    source_ids = [source.asset_id for source in matcher.sources]
    for (source_id, offset), spans in ranges.items():
        source = matcher.sources[source_id]
        supported = np.zeros(stop - start, dtype=bool)
        for first, last in spans:
            supported[first - start:last - start] = True
        for left, right in runs(supported):
            indices, loss, good = matcher.evidence(source_id, offset, start + left, start + right)
            position = np.full(stop - start, -1, dtype=np.int64)
            errors = np.full(stop - start, np.inf)
            passing = np.zeros(stop - start, dtype=bool)
            position[left:right], errors[left:right], passing[left:right] = indices, loss, good
            hypotheses.append(dict(begin=left, end=right, source={'id': source_ids[source_id]},
                                   source_id=source_id, offset=offset, bp=source.pts, pixels=source.pixels,
                                   indices=position, losses=errors, good=passing))
    return hypotheses


def reconsider_group(matcher, group, offsets):
    start, stop, source = group[0].start, group[-1].stop, group[0].source
    choices = []
    for offset in sorted(offsets):
        joined = Segment(start, stop, source, offset)
        if not matcher.verified(joined):
            continue
        index, errors, passing = matcher.evidence(source, offset, start, stop)
        acceptable = True
        for block in group:
            part = slice(block.start - start, block.stop - start)
            old_index, _, old_good = matcher.evidence(block.source, block.offset, block.start, block.stop)
            # This step only combines blocks. A change to an established frame
            # belongs in the path selection step, where all alternatives compete.
            unchanged = index[part] == old_index if block.source == source else np.zeros_like(old_good)
            acceptable = np.all(~old_good | (unchanged & passing[part]))
            if not acceptable:
                break
        if not acceptable:
            continue
        # Reject unsupported material between the original clips, even if a long
        # surrounding block could absorb it under the aggregate coverage limit.
        for left, right in zip(group, group[1:]):
            part = slice(left.stop - start, right.start - start)
            if right.start > left.stop and (
                    passing[part].mean() < .5 or np.any(errors[part] > matcher.limit + 12)):
                acceptable = False
                break
        if acceptable:
            choices.append((int(matcher.durations[start:stop][~passing].sum()),
                            float(errors.mean()), abs(offset - group[0].offset), offset, joined))
    return min(choices)[-1] if choices else None


def merge_short_groups(matcher, selected, offsets):
    # Every proposal is checked against the original blocks, without chaining
    # accepted offsets. The suffix DP resolves overlapping proposals.
    count = len(selected)
    best = [0] * (count + 1)
    ends = list(range(1, count + 1))
    take = dict()
    notes = []
    for i in reversed(range(count)):
        best[i] = best[i + 1]
        left = selected[i]
        has_short = matcher.times[left.stop] - matcher.times[left.start] < 1_000_000
        for j in range(i + 1, count):
            previous, right = selected[j - 1:j + 1]
            if matcher.times[right.start] - matcher.times[previous.stop] > matcher.max_gap:
                break
            has_short |= matcher.times[right.stop] - matcher.times[right.start] < 1_000_000
            if has_short and left.source == right.source:
                step = matcher.sources[left.source].step
                group = selected[i:j + 1]
                choices = {v for v in offsets.get(left.source, set()) | {left.offset, right.offset}
                           if abs(v - left.offset) <= step and abs(v - right.offset) <= step}
                joined = reconsider_group(matcher, group, choices) if choices else None
                notes.append(dict(start=int(left.start), stop=int(right.stop), cuts=j-i,
                                  offsets=sorted(map(int, choices)),
                                  chosen={k: int(v) for k, v in asdict(joined).items()} if joined else None))
                if joined and j - i + best[j + 1] > best[i]:
                    best[i], ends[i], take[i] = j - i + best[j + 1], j + 1, joined
            if matcher.times[right.stop] - matcher.times[right.start] >= 1_000_000:
                break
    result = []
    i = 0
    while i < count:
        result.append(take.get(i, selected[i]))
        i = ends[i]
    return result, notes


def select_retimed_path(matcher, start, stop, unit_pool, fits, job_id, first_index=0, *, for_draft=False,
                        preserve_passing=None):
    """Run the same whole-window selector over fixed-rate and fitted candidates."""
    pool = list(unit_pool)
    source_ids = {source.asset_id: i for i, source in enumerate(matcher.sources)}
    for fit in fits:
        if for_draft and not .5 <= fit['rate'] <= 2:
            continue
        source_id = source_ids[fit['sourceAssetId']]
        first, last = np.searchsorted(matcher.times, [fit['aStartUs'], fit['aEndUs']])
        if not start <= first < last <= stop:
            continue
        evidence = retimed_evidence(matcher, source_id, fit, first, last)
        if evidence is None:
            continue
        positions, losses, passing = evidence
        if (not passing[0] or not passing[-1] or passing.mean() + 1e-12 < matcher.coverage
                or (preserve_passing is not None and np.any(preserve_passing[first-start:last-start] & ~passing))
                or any(matcher.times[first+b] - matcher.times[first+a] > matcher.max_gap
                       for a, b in runs(~passing))):
            continue
        errors = np.full(stop - start, np.inf)
        good = np.zeros(stop - start, dtype=bool)
        indices = np.full(stop - start, -1, dtype=np.int64)
        errors[first-start:last-start], good[first-start:last-start] = losses, passing
        indices[first-start:last-start] = positions
        source = matcher.sources[source_id]
        pool.append(dict(begin=first-start, end=last-start, source_id=source_id,
                         source={'id': source.asset_id}, pixels=source.pixels,
                         retiming=fit, indices=indices, good=good, losses=errors))

    chosen = select_global(pool, matcher.times[start:stop], matcher.times[stop],
                           np.ones(stop-start, dtype=bool), matcher.coverage, matcher.max_gap,
                           matcher.limit, whole_path=True)
    blocks = []
    for number, (left, right, row) in enumerate(chosen, first_index):
        first, last = start + left, start + right
        h = pool[row]
        source_id = h['source_id']
        fit = h.get('retiming')
        if fit is None:
            source_in, source_out = matcher.times[[first, last]] + h['offset']
            evidence = matcher.evidence(source_id, h['offset'], first, last)
        else:
            source_in, source_out = source_times(matcher.times[[first, last]], fit['aStartUs'],
                                                 fit['sourceInUs'], fit['rate'])
            if for_draft:
                # Store the same clip-relative origin used by draft playback.
                duration = int(matcher.times[last] - matcher.times[first])
                rate = min(fit['rate'], (matcher.sources[source_id].duration - source_in) / duration) if (
                    source_in + int(np.floor(duration * fit['rate'] + .5)) > matcher.sources[source_id].duration
                ) else fit['rate']
                fit = {**fit, 'rate': rate, 'sourceInUs': int(source_in), 'aStartUs': int(matcher.times[first])}
                source_out = source_in + int(np.floor(duration * rate + .5))
            evidence = retimed_evidence(matcher, source_id, fit, first, last)
        if evidence is None:
            raise RuntimeError('Whole path unexpectedly left its verified source range')
        block = matcher.report_block(first, last, source_id, int(source_in), int(source_out),
                                     evidence, job_id, number, diagnostics=not for_draft, retiming=fit)
        blocks.append(block)
        if for_draft:
            if fit:
                block.update(eligibleForDraft=True, reviewReasons=['coverage_retimed_verified'])
                del block['retiming']
            alternatives, primary = (unit_pool + [h], len(unit_pool)) if fit else (unit_pool, row)
            counter = 0
            for other in equivalent_positions(alternatives, left, right, primary, matcher.coverage):
                alt = unit_pool[other]
                segment = Segment(first, last, alt['source_id'], alt['offset'])
                if not matcher.verified(segment):
                    continue
                alternative = matcher.report([segment], job_id)[0]
                alternative.update(id=f"{block['id']}-alt{counter}", alternativeFor=block['id'])
                alternative['reviewReasons'].extend(['alternative_candidate', 'ambiguous_source_or_position'])
                blocks.append(alternative)
                counter += 1
                if counter == 3:
                    break
            if blocks[-1] is not block:
                block['reviewReasons'].append('ambiguous_source_or_position')
    return blocks, len(pool) - len(unit_pool)


def compare_whole_paths(matcher, active, job_id, folder, *, path_only=None, for_draft=False, first_index=0):
    snapshot = {}
    matcher.seed_trace = {} if path_only is None else None

    def search(point, end):
        key = (point, end)
        if key not in snapshot:
            snapshot[key] = matcher.proposals(point, end)
        return snapshot[key]

    original = matcher.select(active, search=search)
    old = matcher.select(active, recheck=True, search=search)
    legacy_points = set(snapshot)
    collect_paths(matcher, active, original, search)
    collect_paths(matcher, active, old, search)
    replay = old if for_draft else matcher.select(active, recheck=True, search=lambda point, end: snapshot[point, end])
    if replay != old:
        raise RuntimeError('Fixed-candidate replay changed legacy output')

    result, merged, retimed, alternatives, notes, drift = [], [], [], [], [], []
    rate_candidate_count = 0
    encoded = [
        (point, end, [(support, ratio, loss, asdict(block)) for support, ratio, loss, block in proposals])
        for (point, end), proposals in sorted(snapshot.items())
    ] if path_only is None else []
    evidence = {}
    for start, stop in runs(active):
        pool = make_pool(matcher, start, stop, [*original, *old], snapshot)
        if path_only is None:
            for row, h in enumerate(pool):
                key = f'{start}_{row}'
                for field in ('indices', 'losses', 'good'):
                    evidence[f'{key}_{field}'] = h[field]
                evidence[f'{key}_descriptor'] = np.asarray(
                    [start, stop, h['begin'], h['end'], h['source_id'], h['offset']], dtype=np.int64)
        chosen = select_global(pool, matcher.times[start:stop], matcher.times[stop],
                               np.ones(stop-start, dtype=bool), matcher.coverage, matcher.max_gap,
                               matcher.limit, whole_path=True)
        blocks = []
        for left, right, row in chosen:
            h = pool[row]
            block = Segment(start + left, start + right, h['source_id'], h['offset'])
            if not matcher.verified(block):
                raise RuntimeError(f'Invalid whole-path selection {block}')
            blocks.append(block)
            if path_only is None:
                for other in equivalent_positions(pool, left, right, row, matcher.coverage):
                    candidate = pool[other]
                    alternative = replace(block, source=candidate['source_id'], offset=candidate['offset'])
                    if matcher.verified(alternative):
                        alternatives.append(alternative)
        result.extend(blocks)
        if path_only in (None, 'wholePathRetimed'):
            fits = diagnose_time_drift(matcher, blocks)
            drift.extend(fits)
            mixed, candidate_count = select_retimed_path(matcher, start, stop, pool, fits, job_id,
                                                         first_index + len(retimed), for_draft=for_draft)
            rate_candidate_count += candidate_count
            retimed.extend(mixed)
        if path_only in (None, 'wholePathMerged'):
            offsets = {}
            for h in pool:
                offsets.setdefault(h['source_id'], set()).add(h['offset'])
            after, reviews = merge_short_groups(matcher, blocks, offsets)
            merged.extend(after)
            notes.extend(reviews)

    if path_only is None:
        rows = json.dumps(dict(proposals=encoded, seeds=matcher.seed_trace,
                               sources=[s.asset_id for s in matcher.sources],
                               legacyPoints=sorted(legacy_points)), sort_keys=True, default=int).encode()
        digest = sha256(rows)
        for key, value in evidence.items():
            digest.update(key.encode())
            digest.update(value.tobytes())
        (folder / 'whole-path-candidates.json').write_bytes(rows)
        np.savez_compressed(folder / 'whole-path-evidence.npz', **evidence)
    variants = dict(fixed250ms=replay, wholePath=result, wholePathMerged=merged)
    if path_only != 'wholePathRetimed':
        if path_only:
            variants = {path_only: variants[path_only]}
        blocks = {key: matcher.report(value, job_id, diagnostics=True) for key, value in variants.items()}
    else:
        blocks = {}
    if path_only in (None, 'wholePathRetimed'):
        blocks['wholePathRetimed'] = retimed
    return blocks, dict(candidateDigest=digest.hexdigest() if path_only is None else None,
                        legacyPoints=len(legacy_points), totalPoints=len(snapshot), merges=notes,
                        timeDrift=drift,
                        retimedCandidateCount=rate_candidate_count,
                        selectedRetimedBlocks=sum('playbackRate' in block for block in retimed),
                        equivalents=matcher.report(sorted(set(alternatives), key=lambda b: (
                            b.start, b.stop, b.source, b.offset)), job_id, diagnostics=True),
                        quota=10, retainedHistogram=matcher.histogram)


def fragmented_groups(matcher, primaries, active=None):
    """Allow context around frequent short blocks without counting it as fragmentation."""
    group = []
    backwards = short_count = 0
    for block in [*primaries, None]:
        duration = block['aEndUs'] - block['aStartUs'] if block and 'playbackRate' not in block else np.inf
        bridge = duration <= 2_000_000
        if group:
            prev = group[-1]
            jump = block['sourceInUs'] - prev['sourceOutUs'] if duration <= 3_000_000 else 0
            connected = (duration <= 3_000_000 and block['sourceAssetId'] == prev['sourceAssetId']
                         and 0 <= block['aStartUs'] - prev['aEndUs'] <= min(120_000, matcher.max_gap)
                         and abs(jump) <= 4_000_000 and block['aEndUs'] - group[0]['aStartUs'] <= 12_000_000)
            if connected and active is not None and block['aStartUs'] > prev['aEndUs']:
                left, right = np.searchsorted(matcher.times, [prev['aEndUs'], block['aStartUs']])
                connected = bool(active[left:right].all())
            if connected and bridge:
                if jump < -100_000:
                    backwards += 1
            else:
                if short_count >= 4 and backwards >= 2 and prev['aEndUs'] - group[0]['aStartUs'] >= 2_000_000:
                    yield [*group, block] if connected else group
                group, backwards, short_count = [], 0, 0
        if bridge:
            group.append(block)
            short_count += duration < 1_000_000


def review_fragmented_edges(matcher, blocks, first_short, preserve):
    """Fit away from uncertain cuts, then walk the same B path back to a verified edge."""
    times = matcher.times
    start, stop = blocks[0].start, blocks[-1].stop
    source_id = blocks[0].source
    inset = CUT_REVIEW_US // 2
    left, right = np.searchsorted(times, [times[first_short] + inset, times[stop] - inset])
    if left >= right or times[right] - times[left] < 2_000_000:
        return []
    core = [replace(block, start=max(left, block.start), stop=min(right, block.stop))
            for block in blocks if block.start < right and block.stop > left]
    if not core:
        return []
    left, right = core[0].start, core[-1].stop
    scan_start = max(start, int(np.searchsorted(times, times[first_short] - CUT_REVIEW_US)))
    source = matcher.sources[source_id]
    extended = []
    for fit in search_fragmented_rates(matcher, core, quota=QUOTA):
        targets = source_times(times[scan_start:stop + 1], fit['aStartUs'], fit['sourceInUs'], fit['rate'])
        first = scan_start + int(np.searchsorted(targets, source.pts[0]))
        last = scan_start + int(np.searchsorted(targets, source.duration, side='right')) - 1
        if not first <= left < right <= last:
            continue
        _, _, good = retimed_evidence(matcher, source_id, fit, first, last)
        if np.any(preserve[left-start:right-start] & ~good[left-first:right-first]):
            continue
        before = np.flatnonzero(~good[:left-first])
        after = np.flatnonzero(~good[right-first:])
        begin = first + int(before[-1]) + 1 if len(before) else first
        end = right + int(after[0]) if len(after) else last
        origin = int(source_times(times[begin], fit['aStartUs'], fit['sourceInUs'], fit['rate']))
        extended.append({**fit, 'aStartUs': int(times[begin]), 'aEndUs': int(times[end]), 'sourceInUs': origin})
    return extended


def recover_fragmented_paths(matcher, candidates, job_id, active=None):
    primaries = [c for c in candidates if not c.get('alternativeFor')]
    alternatives = {}
    for c in candidates:
        if c.get('alternativeFor'):
            alternatives.setdefault(c['alternativeFor'], []).append(c)
    source_ids = {source.asset_id: i for i, source in enumerate(matcher.sources)}

    def segment(block):
        left, right = np.searchsorted(matcher.times, [block['aStartUs'], block['aEndUs']])
        return Segment(int(left), int(right), source_ids[block['sourceAssetId']],
                       block['sourceInUs'] - block['aStartUs'])

    def restore_edges(group, old, chosen):
        # The whole-path score can prefer dropping a one-frame remainder over
        # opening a block. After moving a cut, keep those original passing frames.
        first, stop = old[0].start, old[-1].stop
        occupied = np.zeros(stop - first, dtype=bool)
        for candidate in chosen:
            if not candidate.get('alternativeFor'):
                s = segment(candidate)
                occupied[s.start-first:s.stop-first] = True
        restored = []
        for block, s in zip(group, old):
            for left, right in runs(~occupied[s.start-first:s.stop-first]):
                begin, end = s.start + left, s.start + right
                original = [block, *alternatives.get(block['id'], ())]
                if (begin, end) == (s.start, s.stop):
                    restored.extend(original)
                    continue
                _, _, good = matcher.evidence(s.source, s.offset, begin, end)
                passing = np.flatnonzero(good)
                if not len(passing):
                    continue
                edge = replace(s, start=begin + int(passing[0]), stop=begin + int(passing[-1]) + 1)
                if not matcher.verified(edge):
                    return []
                clipped = matcher.report([edge], job_id)[0]
                clipped['id'] = f"{block['id']}-cut-{edge.start}"
                restored.append(clipped)
                for other in original[1:]:
                    if 'playbackRate' in other:
                        continue
                    alternate = replace(segment(other), start=edge.start, stop=edge.stop)
                    if matcher.verified(alternate):
                        alt = matcher.report([alternate], job_id)[0]
                        alt.update(id=f"{other['id']}-cut-{edge.start}", alternativeFor=clipped['id'])
                        alt['reviewReasons'].extend(['alternative_candidate', 'ambiguous_source_or_position'])
                        restored.append(alt)
                if restored[-1] is not clipped:
                    clipped['reviewReasons'].append('ambiguous_source_or_position')
        return sorted([*chosen, *restored], key=lambda c: c['aStartUs'])

    def attempt(group, first_id, *, review_edges=False):
        old = [segment(c) for c in group]
        first, stop = old[0].start, old[-1].stop

        def passing(blocks):
            keep = np.zeros(stop - first, dtype=bool)
            for c in blocks:
                s = segment(c)
                if 'playbackRate' in c:
                    fit = {**c, 'rate': c['playbackRate']}
                    evidence = retimed_evidence(matcher, s.source, fit, s.start, s.stop)
                else:
                    evidence = matcher.evidence(s.source, s.offset, s.start, s.stop)
                keep[s.start-first:s.stop-first] |= evidence[2]
            return keep

        if review_edges:
            preserve = passing(group)
            first_short = next(s.start for s in old if matcher.times[s.stop] - matcher.times[s.start] < 1_000_000)
            fits = review_fragmented_edges(matcher, old, first_short, preserve)
        else:
            fits = search_fragmented_rates(matcher, old, quota=QUOTA)
        if not fits:
            return []
        if not review_edges:
            preserve = passing(group)
        reserved = [segment(alt) for c in group for alt in alternatives.get(c['id'], ())
                    if 'playbackRate' not in alt]
        pool = make_pool(matcher, first, stop, [*old, *reserved], {})
        chosen, _ = select_retimed_path(matcher, first, stop, pool, fits, job_id, first_id,
                                       for_draft=True, preserve_passing=preserve)
        if review_edges:
            chosen = restore_edges(group, old, chosen)
        preferred = [c for c in chosen if not c.get('alternativeFor')]
        if (len(preferred) >= len(group) or not any('playbackRate' in c for c in preferred)
                or np.any(preserve & ~passing(preferred))):
            return []
        return chosen

    replaced = {}
    next_id = len(candidates)
    for group in fragmented_groups(matcher, primaries, active):
        chosen = attempt(group, next_id)
        if not chosen:
            chosen = attempt(group, next_id, review_edges=True)
        if not chosen:
            short_indices = [i for i,c in enumerate(group) if c['aEndUs'] - c['aStartUs'] < 1_000_000]
            # If a longer boundary block fails verification, retry the short run
            # with any internal bridges and keep the boundary edits as they were.
            if short_indices[0] or short_indices[-1] != len(group) - 1:
                group = group[short_indices[0]:short_indices[-1] + 1]
                chosen = attempt(group, next_id)
        if not chosen:
            continue
        for c in group:
            replaced[c['id']] = []
        replaced[group[0]['id']] = chosen
        next_id += len(chosen)
    if not replaced:
        return candidates
    result = []
    for c in candidates:
        if c.get('alternativeFor') not in replaced:
            result.extend(replaced.get(c['id'], [c]))
    return result


def stitch_window_seams(matcher, candidates, seams):
    """Remove internal window cuts when one fixed offset reproduces both sides."""
    if not seams:
        return candidates
    ambiguous = {c['alternativeFor'] for c in candidates if c.get('alternativeFor')}
    sources = {source.asset_id: i for i, source in enumerate(matcher.sources)}

    def offset_bounds(block, source):
        first, stop = map(int, np.searchsorted(matcher.times, [block['aStartUs'], block['aEndUs']]))
        a_times = matcher.times[first:stop]
        mapped = np.fromiter((frame['sourceUs'] for frame in block['mapping']), dtype=np.int64)
        next_positions = np.searchsorted(source.pts, mapped, side='right')
        ends = np.where(next_positions < len(source.pts),
                        source.pts[np.minimum(next_positions, len(source.pts) - 1)], source.duration)
        return first, stop, int((mapped - a_times).max()), min(int((ends - a_times - 1).min()),
                                                               source.duration - int(matcher.times[stop]))

    def close_chain(chain, ranges, lower, upper):
        left = chain[0]
        if len(chain) == 1:
            return left
        first, stop = ranges[0][0], ranges[-1][1]
        offset = min(upper, max(lower, left['sourceInUs'] - left['aStartUs']))
        source_id = sources[left['sourceAssetId']]
        # Keep pixel comparisons bounded by the original memory windows, even
        # when a long run of them collapses into a single clip.
        parts = [matcher.evidence(source_id, offset, begin, end) for begin, end, _, _ in ranges]
        evidence = tuple(np.concatenate(field) for field in zip(*parts))
        merged = matcher.report_block(first, stop, source_id, int(matcher.times[first]) + offset,
                                      int(matcher.times[stop]) + offset, evidence, left['matchRunId'], 0)
        merged['id'] = left['id']
        return merged

    result, chain, ranges = [], [], []
    lower, upper = -np.inf, np.inf
    for right in candidates:
        if chain:
            left = chain[-1]
            if (right['aStartUs'] in seams and left['aEndUs'] == right['aStartUs']
                    and left['sourceAssetId'] == right['sourceAssetId']
                    and all('playbackRate' not in b and not b.get('alternativeFor') and b['id'] not in ambiguous
                            for b in (left, right))):
                source = matcher.sources[sources[left['sourceAssetId']]]
                if not ranges:
                    ranges.append(offset_bounds(left, source))
                    lower, upper = ranges[0][2:]
                right_span = offset_bounds(right, source)
                new_lower, new_upper = max(lower, right_span[2]), min(upper, right_span[3])
                if new_lower <= new_upper:
                    chain.append(right)
                    ranges.append(right_span)
                    lower, upper = new_lower, new_upper
                    continue
            result.append(close_chain(chain, ranges, lower, upper))
        chain, ranges = [right], []
    if chain:
        result.append(close_chain(chain, ranges, lower, upper))
    return result


def draft_report(matcher, active, job_id, folder, progress=None):
    """Bound working memory on long A timelines while honoring every active range."""
    candidates = []
    seams = set()
    mask = np.zeros_like(active)
    done, total = 0, int(matcher.durations[active].sum())
    for first, stop in runs(active):
        while first < stop:
            # Use the longest window exercised in the time-holdout benchmarks.
            end = int(np.searchsorted(matcher.times, matcher.times[first] + 24_000_000, side='right')) - 1
            end = min(stop, first + 1440, max(first + 1, end))
            if end < stop:
                seams.add(int(matcher.times[end]))
            mask[first:end] = True
            blocks, _ = compare_whole_paths(
                matcher, mask, job_id, folder, path_only='wholePathRetimed',
                for_draft=True, first_index=len(candidates))
            candidates.extend(blocks['wholePathRetimed'])
            mask[first:end] = False
            done += int(matcher.times[end] - matcher.times[first])
            if progress:
                progress(done, total)
            first = end
    candidates = recover_fragmented_paths(matcher, candidates, job_id, active)
    candidates = stitch_window_seams(matcher, candidates, seams)
    occupied = np.zeros_like(active)
    for c in candidates:
        if not c.get('alternativeFor'):
            left, right = np.searchsorted(matcher.times, [c['aStartUs'], c['aEndUs']])
            occupied[left:right] = True
    gaps = [dict(aStartUs=int(matcher.times[left]), aEndUs=int(matcher.times[right]),
                 reason='below_matching_threshold') for left, right in runs(active & ~occupied)]
    return {'candidates': candidates, 'gaps': gaps}, matcher.stats['searchedFrames']
