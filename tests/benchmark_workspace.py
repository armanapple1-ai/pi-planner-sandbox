"""Synthetic local SQLite read benchmark. Creates only disposable temporary data.

py -B tests/benchmark_workspace.py --sizes 1000 10000 50000
Timing excludes dataset creation, schema migration, HTTP/Jira and browser rendering.
"""
import argparse
import json
import sqlite3
import statistics
import sys
import tempfile
import time
import tracemalloc
from contextlib import closing
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from workspace_store import add_read_indexes,load_records,export_rows
from team_scope import in_scope,canonical_team


def measure(read):
    read()
    samples=[]
    for _ in range(3):
        started=time.perf_counter();result=read();samples.append((time.perf_counter()-started)*1000)
        del result
    tracemalloc.start();result=read();_,peak=tracemalloc.get_traced_memory();tracemalloc.stop()
    return {'medianMs':round(statistics.median(samples),2),'peakPythonMb':round(peak/1024**2,2)}


def benchmark(size):
    with tempfile.TemporaryDirectory() as folder,closing(sqlite3.connect(Path(folder)/'benchmark.sqlite3')) as c:
        c.row_factory=sqlite3.Row
        c.executescript('CREATE TABLE stories(key TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE story_descriptions(key TEXT PRIMARY KEY,description TEXT NOT NULL); CREATE TABLE story_revisions(key TEXT PRIMARY KEY,revision INTEGER NOT NULL);')
        active=min(100,size)
        c.executemany('INSERT INTO stories VALUES (?,?)',((f'P-{i:07}',json.dumps({'Issue Key':f'P-{i:07}','Team':'Framework','Basket':'2603' if i<active else str(2000+i//500),
                        'Dev Stage':'2603-01','Dev Time':10,**{f'customfield_{n}':'example-value-'+str(i) for n in range(20)}})) for i in range(size)))
        c.executemany('INSERT INTO story_descriptions VALUES (?,?)',((f'P-{i:07}','saved description '*30) for i in range(size*3)))
        c.executemany('INSERT INTO story_revisions VALUES (?,?)',((f'P-{i:07}',i%10) for i in range(size*3)))
        c.commit()
        def old_export():
            stories=[json.loads(r['data']) for r in c.execute('SELECT data FROM stories ORDER BY key')]
            stories=[s for s in stories if in_scope(s) and canonical_team(s.get('Team'))=='Framework' and s.get('Basket','')=='2603']
            descriptions={r['key']:r['description'] for r in c.execute('SELECT * FROM story_descriptions')}
            return stories,descriptions
        def old_workspace():
            descriptions={r['key']:r['description'] for r in c.execute('SELECT * FROM story_descriptions')}
            revisions={r['key']:r['revision'] for r in c.execute('SELECT key,revision FROM story_revisions')}
            saved=[json.loads(r['data']) for r in c.execute('SELECT data FROM stories ORDER BY key')]
            stories=[]
            for s in saved:
                if in_scope(s):
                    s.update(Description=descriptions.get(s['Issue Key'],''),Team=canonical_team(s.get('Team')),Revision=revisions.get(s['Issue Key'],0))
                    stories.append(s)
            return stories
        before_export=measure(old_export);before_workspace=measure(old_workspace)
        pages_before=c.execute('PRAGMA page_count').fetchone()[0]
        add_read_indexes(c);c.commit()
        index_bytes=(c.execute('PRAGMA page_count').fetchone()[0]-pages_before)*c.execute('PRAGMA page_size').fetchone()[0]
        assert load_records(c,'stories')==old_workspace()
        new_stories,new_notes=export_rows(c,'Framework','2603');old_stories,old_notes=old_export()
        assert new_stories==old_stories and all(new_notes[s['Issue Key']]==old_notes[s['Issue Key']] for s in new_stories)
        return {'savedStories':size,'activeBasketStories':active,'descriptionRows':size*3,
                'basketIndexBytes':index_bytes,'exportBefore':before_export,'exportAfter':measure(lambda:export_rows(c,'Framework','2603')),
                'workspaceBefore':before_workspace,'workspaceAfter':measure(lambda:load_records(c,'stories'))}


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--sizes',type=int,nargs='+',default=[1000,10000,50000]);args=parser.parse_args()
    print(json.dumps({'python':sys.version.split()[0],'sqlite':sqlite3.sqlite_version,'measurements':[benchmark(size) for size in args.sizes]},indent=2))
