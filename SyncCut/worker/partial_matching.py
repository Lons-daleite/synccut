"""Translate coarse matches into timestamped hypotheses within the selected A ranges."""
import csv
import json
import numpy as np


def active_indices(ap,ranges):
    active=np.zeros(len(ap),dtype=bool)
    for r in ranges:active|=(ap>=r['aStartUs'])&(ap<r['aEndUs'])
    return np.flatnonzero(active)


def seeds_from_coarse(file,a,sources,aliases,ranges,load_pts):
    ap=load_pts(a);bp={s['id']:load_pts(s) for s in sources}
    mappings={s['id']:[] for s in sources}
    with file.open(encoding='utf-8-sig',newline='') as stream:
        for row in csv.DictReader(stream):
            frame=int(row['edited_frame_number'])
            if not 0<=frame<len(ap):raise ValueError('Partial query frame outside imported PTS')
            if not any(r['aStartUs']<=ap[frame]<r['aEndUs'] for r in ranges):continue
            for hit in json.loads(row['top_n_matches']):
                source=aliases.get(hit['original_video_name']);index=int(hit['original_frame_number'])
                if source is None or not 0<=index<len(bp[source]):raise ValueError('Partial source outside imported PTS')
                mappings[source].append(dict(aUs=ap[frame],sourceUs=bp[source][index]))
    return dict(candidates=[dict(sourceAssetId=source,mapping=points) for source,points in mappings.items() if points],gaps=[],hypothesisLimit=128)
