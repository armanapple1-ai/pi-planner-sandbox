"""Request-local planning data. Model tools never accept or execute SQL."""
import json
import re
import sqlite3

FIELDS = ('key', 'summary', 'stage', 'hours', 'status', 'assignee', 'change',
          'service', 'predecessors', 'successors', 'cancelled')
MAX_STORIES = 10000
MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024


class Snapshot:
    def __init__(self, snapshot):
        if not isinstance(snapshot, dict) or not isinstance(snapshot.get('stories'), list):
            raise ValueError('Send planning stories as a structured snapshot.')
        if len(snapshot['stories']) > MAX_STORIES or len(json.dumps(snapshot).encode()) > MAX_SNAPSHOT_BYTES:
            raise ValueError('Planning snapshot is too large; filter the plan before asking AI.')
        self.c = sqlite3.connect(':memory:')
        try:
            self.evidence = {}
            self.lookup_mode = 'overview'
            self.lookup_limited = False
            self.capacities = snapshot.get('capacities', [])
            self.stage_order = snapshot.get('stageOrder', [])
            if not isinstance(self.stage_order, list) or len(self.stage_order) > 100 or any(not isinstance(s, str) or len(s) > 200 for s in self.stage_order) or len(set(self.stage_order)) != len(self.stage_order):
                raise ValueError('Send up to 100 unique ordered planning stages.')
            if not isinstance(self.capacities, list) or len(self.capacities) > 100:
                raise ValueError('Send up to 100 sprint capacity records.')
            for capacity in self.capacities:
                if not isinstance(capacity, dict): raise ValueError('Capacity must be an object.')
                for field in ('stage', 'technology'):
                    if not isinstance(capacity.get(field), str) or len(capacity[field]) > 200:
                        raise ValueError('Capacity identifiers must be text.')
                for field in ('plannedHours', 'capacityHours', 'missingEstimates'):
                    value = capacity.get(field)
                    if field == 'capacityHours' and value is None: continue
                    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 1e9:
                        raise ValueError('Capacity figures must be finite non-negative numbers; unknown capacity is null.')
                if capacity['missingEstimates'] != int(capacity['missingEstimates']): raise ValueError('Missing estimates must be a count.')
            self.c.execute('CREATE TABLE stories (key TEXT PRIMARY KEY, summary TEXT, stage TEXT, hours REAL, status TEXT, assignee TEXT, change_key TEXT, service TEXT, data TEXT)')
            for item in snapshot['stories']:
                if not isinstance(item, dict): raise ValueError('Each planning story must be an object.')
                row = {field: item.get(field) for field in FIELDS}
                row['technology'] = item.get('technology', '')
                if not isinstance(row['technology'], str) or len(row['technology']) > 200:
                    raise ValueError('Story technology must be text.')
                for field in FIELDS:
                    if field in ('hours', 'cancelled'): continue
                    if not isinstance(row[field], str) or len(row[field]) > 4000:
                        raise ValueError('Planning story fields must be text up to 4,000 characters.')
                    if field in ('key', 'stage', 'status', 'assignee', 'change', 'service') and len(row[field]) > 200:
                        raise ValueError('Planning identifiers must be text up to 200 characters.')
                hours = row['hours']
                if hours is not None and (isinstance(hours, bool) or not isinstance(hours, (int, float)) or not 0 <= hours <= 100000):
                    raise ValueError('Planning hours must be a finite non-negative number or null.')
                if not isinstance(row['cancelled'], bool): raise ValueError('Send the story cancellation flag.')
                if len(json.dumps(row, ensure_ascii=False)) > 11000:
                    raise ValueError('A planning story is too large for AI lookups.')
                if self.c.execute('SELECT 1 FROM stories WHERE key=?', (row['key'],)).fetchone():
                    raise ValueError('Planning story keys must be unique.')
                self.c.execute('INSERT INTO stories VALUES (?,?,?,?,?,?,?,?,?)',
                               (row['key'], row['summary'], row['stage'], hours, row['status'], row['assignee'], row['change'], row['service'], json.dumps(row, ensure_ascii=False)))
            self.c.execute('PRAGMA query_only = ON')
            self.calculated = self.calculate()
        except BaseException:
            self.c.close()
            raise

    def close(self):
        self.c.close()

    def overview(self):
        groups = self.c.execute("SELECT stage, count(*), sum(CASE WHEN json_extract(data,'$.cancelled')=0 THEN hours ELSE 0 END), sum(hours IS NULL AND json_extract(data,'$.cancelled')=0) FROM stories GROUP BY stage ORDER BY stage").fetchall()
        return {'visibleStories': self.c.execute('SELECT count(*) FROM stories').fetchone()[0],
                'omittedStageGroups': max(0, len(groups) - 50),
                'stages': [{'stage': stage, 'stories': count, 'activeKnownHours': hours or 0, 'missingHours': missing}
                           for stage, count, hours, missing in groups[:50]]}

    def for_question(self, question):
        for key in re.findall(r'[A-Za-z][A-Za-z0-9_]*-\d+', question):
            if self.c.execute('SELECT 1 FROM stories WHERE key=?', (key,)).fetchone():
                return self.query({'key': key})
        return self.query({})

    def query(self, args):
        if not isinstance(args, dict): return {'error': 'Tool arguments must be an object.'}
        if set(args) - {'key', 'stage', 'assignee', 'change', 'search', 'offset'}:
            return {'error': 'Only key, stage, assignee, change, search and offset are supported.'}
        clauses, values = [], []
        for name, column in (('key', 'key'), ('stage', 'stage'), ('assignee', 'assignee'), ('change', 'change_key')):
            if name in args:
                if not isinstance(args[name], str): return {'error': 'Filters must be text.'}
                clauses.append(column + ' = ?'); values.append(args[name])
        if args.get('search'):
            if not isinstance(args['search'], str): return {'error': 'Search must be text.'}
            clauses.append('(instr(lower(summary),lower(?))>0 OR instr(lower(key),lower(?))>0)')
            values.extend([args['search']] * 2)
        offset = args.get('offset', 0)
        if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= MAX_STORIES:
            return {'error': 'Offset must be a non-negative integer up to 10,000.'}
        where = ' WHERE ' + ' AND '.join(clauses) if clauses else ''
        total = self.c.execute('SELECT count(*) FROM stories' + where, values).fetchone()[0]
        # Bound both record count and serialized size, including long summaries/links.
        rows, size = [], 0
        for (raw,) in self.c.execute('SELECT data FROM stories' + where + ' ORDER BY key LIMIT 25 OFFSET ?', values + [offset]):
            if rows and size + len(raw) > 12000: break
            rows.append(json.loads(raw)); size += len(raw)
        return {'totalMatches': total, 'stories': rows,
                'nextOffset': offset + len(rows) if offset + len(rows) < total else None,
                'scope': 'Visible snapshot only. Links outside it have no details here.'}

    def calculate(self):
        rows = [json.loads(raw) for (raw,) in self.c.execute('SELECT data FROM stories ORDER BY key')]
        active = [row for row in rows if not row['cancelled']]
        by_key = {row['key']: row for row in rows}
        results = {kind: [] for kind in ('capacity', 'estimates', 'dependencies', 'workload')}

        def add(kind, fact, keys, **figures):
            identifier = f'EV-{kind.upper()}-{len(results[kind])+1:04d}'
            results[kind].append({'id': identifier, 'citation': f'[{identifier}]', 'fact': fact,
                                  'keys': keys[:25], 'omittedKeys': max(0, len(keys)-25), **figures})

        for capacity in self.capacities:
            stage, tech = capacity['stage'], capacity['technology']
            visible = [r for r in active if r['stage'] == stage and (not tech or r['technology'] == tech)]
            planned, limit = capacity['plannedHours'], capacity['capacityHours']
            excess = None if limit is None else max(0, round(planned-limit, 6))
            status = 'unknown' if limit is None else 'overloaded' if excess > 0 else 'within capacity'
            fact = f"{stage}{' '+tech if tech else ''}: {planned:g} planned hours / {'unknown' if limit is None else format(limit, 'g')} capacity hours; {status}{' ('+format(excess, 'g')+' hours over)' if excess else ''}; {capacity['missingEstimates']:g} missing estimates."
            add('capacity', fact, [r['key'] for r in visible], **capacity, excessHours=excess,
                status=status, visibleKnownHours=sum(r['hours'] or 0 for r in visible),
                scope='Team/basket capacity totals. Listed contributors cover visible stories only.')
        for row in active:
            if row['hours'] is None:
                add('estimates', f"{row['key']}: missing Dev Time; its effort is excluded from known-hour totals.", [row['key']], stage=row['stage'])
        # Normalize successor-only links to the same predecessor -> successor edge.
        edges = set()
        for row in active:
            for k in re.findall(r'[A-Za-z][A-Za-z0-9_]*-\d+', row['predecessors']): edges.add((k, row['key']))
            for k in re.findall(r'[A-Za-z][A-Za-z0-9_]*-\d+', row['successors']): edges.add((row['key'], k))
            if len(edges) > 50000: raise ValueError('Too many planning dependency links; filter the plan before asking AI.')
        order = {stage: i for i, stage in enumerate(self.stage_order)}
        for predecessor, successor in sorted(edges):
            before, after = by_key.get(predecessor), by_key.get(successor)
            if any(r and r['cancelled'] for r in (before, after)): continue
            if before is None or after is None: reason = 'linked story is outside the visible snapshot; timing is unknown'
            elif not before['stage'] or not after['stage']: reason = 'at least one story has no Dev Stage; timing is unknown'
            elif before['stage'] not in order or after['stage'] not in order: reason = 'stage order is unavailable for this link; timing is unknown'
            elif order[before['stage']] > order[after['stage']]: reason = 'predecessor is scheduled after its successor'
            else: continue
            add('dependencies', f'{predecessor} → {successor}: {reason}.', [predecessor, successor],
                predecessor=predecessor, successor=successor, predecessorStage=before['stage'] if before else None,
                successorStage=after['stage'] if after else None, status='conflict' if reason=='predecessor is scheduled after its successor' else 'unknown')
        groups = {}
        for row in active:
            groups.setdefault((row['assignee'], row['stage']), []).append(row)
        for (assignee, stage), members in sorted(groups.items()):
            known = sum(r['hours'] or 0 for r in members)
            missing = sum(r['hours'] is None for r in members)
            add('workload', f"{assignee or 'Unassigned'} / {stage or 'Unplanned'}: {known:g} known hours, {len(members)} stories, {missing} missing estimates. Individual capacity is unavailable.",
                [r['key'] for r in members], assignee=assignee, stage=stage, knownHours=known, stories=len(members), missingEstimates=missing,
                scope='Visible active stories only; workload does not establish individual overload.')
        return results

    def metrics(self, args):
        if not isinstance(args, dict) or set(args)-{'kind', 'offset'} or args.get('kind') not in self.calculated:
            return {'error': 'Choose capacity, estimates, dependencies or workload; optional offset.'}
        offset = args.get('offset', 0)
        if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= 100000:
            return {'error': 'Offset must be a non-negative integer up to 100,000.'}
        entries, selected, size = self.calculated[args['kind']], [], 0
        for entry in entries[offset:offset+25]:
            length = len(json.dumps(entry, ensure_ascii=False))
            if selected and size+length > 11000: break
            selected.append(entry); size += length
        return {'kind': args['kind'], 'totalMatches': len(entries), 'evidence': selected,
                'nextOffset': offset+len(selected) if offset+len(selected)<len(entries) else None}

    def remember(self, result):
        for entry in result.get('evidence', []): self.evidence[entry['id']] = entry

    def brief(self):
        evidence = []
        for kind, entries in self.calculated.items():
            selected = sorted(entries, key=lambda e: e.get('status') != 'overloaded')[:2] if kind == 'capacity' else entries[:2]
            evidence.extend({**e, 'keys': e['keys'][:5], 'omittedKeys': e['omittedKeys']+max(0,len(e['keys'])-5)} for e in selected)
        result = {'counts': {kind: len(entries) for kind, entries in self.calculated.items()}, 'evidence': evidence,
                  'scope': 'Limited evidence preview; use metrics tool for remaining records. Capacity is team-wide; other calculations use visible active stories.'}
        while len(json.dumps(result, ensure_ascii=False)) > 6000 and result['evidence']:
            result['evidence'].pop()
        self.remember(result)
        return result

    def cited(self, text):
        return [self.evidence[k] for k in dict.fromkeys(re.findall(r'\[(EV-[A-Z]+-\d+)\]', text)) if k in self.evidence]

    def dispatch(self, name, args):
        if name == 'search_planning_stories': return self.query(args)
        if name == 'get_planning_metrics': return self.metrics(args)
        return {'error': 'Unknown tool. Use search_planning_stories or get_planning_metrics.'}


TOOLS = [{'type': 'function', 'function': {
    'name': 'search_planning_stories',
    'description': 'Read visible planning stories and their dependency keys. Filter by exact key, stage (empty string means unplanned), assignee or change, or search summary/key. Page using nextOffset. No edits.',
    'parameters': {'type': 'object', 'properties': {
        **{name: {'type': 'string'} for name in ('key', 'stage', 'assignee', 'change', 'search')},
        'offset': {'type': 'integer', 'minimum': 0}}, 'additionalProperties': False}}},
    {'type': 'function', 'function': {'name': 'get_planning_metrics',
     'description': 'Get calculated sprint capacity/overload, missing estimates, dependency timing conflicts or unknowns, and assignee workload. Cite returned evidence IDs and exact figures. Page with nextOffset. Same-sprint links are allowed; workload is not individual capacity.',
     'parameters': {'type': 'object', 'properties': {'kind': {'type': 'string', 'enum': ['capacity', 'estimates', 'dependencies', 'workload']}, 'offset': {'type': 'integer', 'minimum': 0}}, 'required': ['kind'], 'additionalProperties': False}}}]
