"""Content-verified, cross-job caches for frames, features and match results."""
from pathlib import Path
import hashlib
import json
import os
import shutil
import sys
import uuid


def digest(file):
    h=hashlib.sha256()
    with open(file,'rb') as stream:
        for block in iter(lambda:stream.read(4*1024*1024),b''):h.update(block)
    return h.hexdigest()


def token(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':')).encode()).hexdigest()


def copy_atomic(source,target):
    target=Path(target);target.parent.mkdir(parents=True,exist_ok=True)
    temp=target.with_name(target.name+'.'+uuid.uuid4().hex+'.tmp')
    try:shutil.copyfile(source,temp);os.replace(temp,target)
    finally:temp.unlink(missing_ok=True)


def json_atomic(file,value):
    file=Path(file);file.parent.mkdir(parents=True,exist_ok=True)
    temp=file.with_name(file.name+'.'+uuid.uuid4().hex+'.tmp')
    try:temp.write_text(json.dumps(value,ensure_ascii=False),encoding='utf-8');os.replace(temp,file)
    finally:temp.unlink(missing_ok=True)


class CacheReferences:
    def __init__(self, file):
        self.file=Path(file) if file else None
        self.keys=set()
        if self.file and self.file.is_file():
            self.keys.update(json.loads(self.file.read_text(encoding='utf-8')))

    def add(self, key):
        if self.file and key not in self.keys:
            self.keys.add(key)
            json_atomic(self.file,sorted(self.keys))


class MatchCache:
    def __init__(self, root, frame_version, engine_hash, decoder, inputs, clocks, refs):
        self.root = Path(root)
        self.refs = CacheReferences(refs)
        self.stats = dict(frameHits=0, frameMisses=0, featureHits=0, featureMisses=0,
                          analysisHit=False, legacyImports=0, searchedFrames=0)
        self.keys = {}
        for alias, asset in inputs.items():
            self.keys[alias] = token({
                'format': 'independent-frames-v1', 'engine': frame_version, 'ffmpeg': decoder,
                'media': asset['sha256'], 'pts': token(clocks[asset['id']]),
                'stream': asset.get('videoStreamIndex'), 'start': asset.get('sourceStartUs'),
            })
        self.analysis_key = token({
            'engine': engine_hash,
            'inputs': [(self.keys[alias], asset['durationUs']) for alias, asset in inputs.items()],
        })

    def valid(self, folder, names):
        try:
            receipt = json.loads((folder / 'complete.json').read_bytes())
            valid = all(receipt['files'][name] == digest(folder / name) for name in names)
        except (OSError, ValueError, KeyError, TypeError):
            return False
        if valid:
            self.refs.add('matching/' + folder.relative_to(self.root).as_posix())
        return valid

    def store(self, folder, files):
        try:
            checks = {}
            for name, source in files.items():
                copy_atomic(source, folder / name)
                checks[name] = digest(folder / name)
            json_atomic(folder / 'complete.json', {'files': checks})
        except OSError as error:
            print(f'Matching cache could not be saved: {error}', file=sys.stderr)
        else:
            self.refs.add('matching/' + folder.relative_to(self.root).as_posix())

    def materialize(self, group, alias, destination, populate):
        filename, counter = {
            'frames': ('compact_frames.npy', 'frame'),
            'features': ('gradient.npy', 'feature'),
        }[group]
        folder = self.root / group / self.keys[alias]
        if self.valid(folder, [filename]):
            copy_atomic(folder / filename, destination / filename)
            self.stats[counter + 'Hits'] += 1
        else:
            populate()
            self.store(folder, {filename: destination / filename})
            self.stats[counter + 'Misses'] += 1
