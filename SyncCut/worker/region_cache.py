"""Region feature identities and completed per-region/range search results."""
from pathlib import Path
import json
import cv2
from match_cache import token, digest, json_atomic

# Bump when ORB extraction, mask erosion or coordinate scaling changes.
FEATURE_VERSION = 'orb-mask-2'
LEGACY_WORKER = 'eb885228fd19b54ffcae9b034b2e386d64c7fb3fa95620290559e2ae08fded2a'
# Last revision that changed search-result identity or rehydration.
RESULT_VERSION = '8f65c576a9d1e594617eed23ea9be7b4bb59c978ca7103bb71dfdd77aa0fc605'


def geometry_key(region):
    # Labels and task-local IDs do not change the pixels being matched.
    return region['keyframes'] if region else None


def feature_key(asset, region, width, features):
    return token(dict(version=FEATURE_VERSION, sha=asset['sha256'],
                      pts=digest(asset['ptsPath']), size=[asset['width'], asset['height']],
                      opencv=cv2.__version__, width=width, features=features,
                      geometry=geometry_key(region)))


def legacy_b_folder(root, asset, width, features):
    # 0.6.5 used identical unmasked ORB extraction. Only B can be migrated:
    # its descriptors are independent of timestamps and selection keyframes.
    key = token_legacy(dict(sha=asset['sha256'], version=LEGACY_WORKER,
                            opencv=cv2.__version__, width=width, features=features,
                            region=None, start=0, end=None))
    return Path(root) / key


def token_legacy(value):
    import hashlib
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


class RegionResults:
    def __init__(self, root, reference, sources, settings, width, features, worker, worker_version=None):
        self.root = Path(root) / 'results-v1'
        self.sources = sources
        self.aliases = {a['id']: str(i) for i, a in enumerate(sources)}
        self.reference = reference
        self.width, self.features = width, features
        self.context = dict(worker=worker_version or digest(worker), helper=RESULT_VERSION,
                            coverage=digest(Path(worker).with_name('coverage_matching.py')),
                            settings=settings,
                            sources=[dict(features=feature_key(a, None, width, features),
                                          duration=a['durationUs']) for a in sources])

    def file(self, region, span, strictness):
        key = token(dict(context=self.context,
                         reference=feature_key(self.reference, region, self.width, self.features),
                         duration=self.reference['durationUs'], span=span, strictness=strictness))
        return self.root / (key + '.json')

    def restore(self, file):
        try:
            value = json.loads(file.read_text(encoding='utf-8'))
            data = value['data']
            if value['format'] != 1 or token(data) != value['sha256']:
                return None
            for c in data['candidates']:
                c['sourceAssetId'] = self.sources[int(c['sourceAssetId'])]['id']
            return data
        except (OSError, ValueError, KeyError, TypeError, IndexError):
            return None

    def save(self, file, candidates, gaps):
        # Store algorithm output only. Rehydration always assigns fresh report,
        # candidate and region IDs, and leaves manual review pending.
        data = json.loads(json.dumps(dict(candidates=candidates, gaps=gaps)))
        for c in data['candidates']:
            c['sourceAssetId'] = self.aliases[c['sourceAssetId']]
            for field in ['id', 'matchRunId', 'regionId', 'reviewState']:
                c.pop(field, None)
        for gap in data['gaps']:
            gap.pop('reason', None)
        json_atomic(file, dict(format=1, data=data, sha256=token(data)))
