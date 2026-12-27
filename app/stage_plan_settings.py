"""Stage suggestion settings: the plan's CC and CF ranges, the weights and gap scores of the preferences, the overload
point of P06 and the default hour ranges of P02, P04 and P05.

One shared set for the whole planner; app/web/stage-plan-input.js hands it to the suggestion engine. Everyone who can
view reads it with the workspace; only admins (Manage access) change it. It is one metadata value, and nothing saved
means the defaults, so no database migration is involved. normalize() reads only the settings it knows, so a value
saved with settings that no longer exist (normalization, capacityScores before 30 Nov 2026) loads without them.
The ranges an admin froze for a basket are a second metadata value (read_ranges, save_ranges below).
"""
import copy
import json
import math
from datetime import datetime, timezone

KEY = 'stage_plan_settings'
CRITERIA = ('P01', 'P02', 'P03', 'P04', 'P05', 'P06')
RANGED = ('P02', 'P04', 'P05')  # scored against an hour range fixed for the PI
MAX_RANGE_HOURS = 10000
STAGES = 8  # sprints in a basket
STAGE_LABELS = {'devFirstStage': 'The first CC stage', 'devLastStage': 'The last CC stage',
                'testFirstStage': 'The first Test stage', 'testLastStage': 'The CF stage'}
OVERLOAD_LABEL = 'Overload costs one full weight at'
DEFAULTS = {
    # Rules R09 and R10: Dev Stage stays in the CC range, Test Stage between 02 and CF.
    # CC is 01 to 06 and CF is 07 unless an admin changes them.
    'devFirstStage': 1, 'devLastStage': 6, 'testFirstStage': 2, 'testLastStage': 7,
    # Every weight starts at 100, so no preference is favoured until an admin changes the weights.
    'criteria': {name: {'enabled': True, 'weight': 100} for name in CRITERIA},
    # P01: predecessor and dependent story in the same Dev Stage, one stage apart, further apart.
    'gapScores': {'same': 0, 'one': 1, 'more': 0.5},
    # P06: the load, in % of a pool's capacity in a stage, whose overload costs one full weight. Up to 100 % costs
    # nothing; above it the cost grows with the square of the overload (30 Nov 2026). The engine takes it as 1.1.
    'overloadFullAt': 110,
    # P02, P04 and P05 score 0 at lo hours and 1 at hi hours. These are used when a PI has too few stories to set them.
    'defaultRanges': {'P02': {'lo': 0, 'hi': 200}, 'P04': {'lo': 0, 'hi': 40}, 'P05': {'lo': 0, 'hi': 40}},
}


def _whole(value, label, low, high):
    # NaN and infinity get the same words as the browser: int() of them would raise its own error.
    number = isinstance(value, int) or isinstance(value, float) and math.isfinite(value)
    if isinstance(value, bool) or not number or value != int(value) or not low <= value <= high:
        raise ValueError(f'{label} must be a whole number from {low} to {high}.')
    return int(value)


def _score(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not -10 <= value <= 10:
        raise ValueError(f'The {label} score must be a number from -10 to 10.')
    return value


def _hours(value):
    return not isinstance(value, bool) and isinstance(value, (int, float)) and 0 <= value <= MAX_RANGE_HOURS  # NaN fails too


def _range(entry, name):
    """One default range; a bound that was not sent keeps its default. Hours need not be whole."""
    message = f'The {name} default range needs a low below its high, from 0 to {MAX_RANGE_HOURS} hours.'
    if not isinstance(entry, dict): raise ValueError(message)
    lo, hi = (entry.get(bound, DEFAULTS['defaultRanges'][name][bound]) for bound in ('lo', 'hi'))
    if not _hours(lo) or not _hours(hi) or lo >= hi: raise ValueError(message)
    return {'lo': lo, 'hi': hi}


def normalize(body):
    """Complete, valid settings from what was sent, with defaults for what was not; raises ValueError with the reason."""
    if not isinstance(body, dict): raise ValueError('The stage suggestion settings must be an object.')
    result = {name: _whole(body.get(name, DEFAULTS[name]), label, 2 if name == 'testFirstStage' else 1, STAGES) for name, label in STAGE_LABELS.items()}
    if result['devFirstStage'] > result['devLastStage']: raise ValueError('The first CC stage cannot be after the last CC stage.')
    if result['testFirstStage'] > result['testLastStage']: raise ValueError('The first Test stage cannot be after the CF stage.')
    if result['testLastStage'] < result['devFirstStage']: raise ValueError('The CF stage cannot be before the first CC stage.')
    given = body.get('criteria', {})
    if not isinstance(given, dict): raise ValueError('The criteria must be an object.')
    result['criteria'] = {}
    for name in CRITERIA:
        entry = given.get(name, {})
        if not isinstance(entry, dict): raise ValueError(f'{name} must be an object with a switch and a weight.')
        enabled = entry.get('enabled', DEFAULTS['criteria'][name]['enabled'])
        if not isinstance(enabled, bool): raise ValueError(f'{name} must be switched on or off.')
        result['criteria'][name] = {'enabled': enabled,
                                    'weight': _whole(entry.get('weight', DEFAULTS['criteria'][name]['weight']), f'The weight of {name}', 0, 100)}
    given = body.get('gapScores', {})
    if not isinstance(given, dict): raise ValueError('The gap scores must be an object.')
    result['gapScores'] = {name: _score(given.get(name, default), 'gap') for name, default in DEFAULTS['gapScores'].items()}
    result['overloadFullAt'] = _whole(body.get('overloadFullAt', DEFAULTS['overloadFullAt']), OVERLOAD_LABEL, 101, 300)
    given = body.get('defaultRanges', {})
    if not isinstance(given, dict): raise ValueError('The default ranges must be an object.')
    result['defaultRanges'] = {name: _range(given.get(name, {}), name) for name in RANGED}
    return result


def read(c):
    row = c.execute('SELECT value FROM metadata WHERE key=?', (KEY,)).fetchone()
    try:
        saved = json.loads(row[0]) if row else {}
        # normalize() completes a value saved before a setting existed; one that no longer validates gives the defaults.
        settings = saved.get('settings', {})
        if isinstance(settings, dict) and settings.get('testFirstStage') == 1:
            settings = {**settings, 'testFirstStage': 2}
        return {'settings': normalize(settings), 'updatedAt': saved.get('updatedAt'), 'updatedBy': saved.get('updatedBy')}
    except (ValueError, TypeError, AttributeError):
        return {'settings': copy.deepcopy(DEFAULTS), 'updatedAt': None, 'updatedBy': None}


def save(c, body, actor):
    new = normalize(body)
    at = datetime.now(timezone.utc).isoformat(timespec='seconds')
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (KEY, json.dumps({'settings': new, 'updatedAt': at, 'updatedBy': actor})))
    return read(c)


# Frozen ranges: the P02, P04 and P05 hour ranges an admin froze for a basket (PI), so its scores stay put during the PI.
# Without an entry the browser calculates them from the stories (app/web/stage-plan-ranges.js). One more metadata value,
# {basket: {'P02': {lo, hi, source, sample, baskets}, 'P04': ..., 'P05': ..., 'frozenAt', 'frozenBy'}}, so no database
# migration. Shared and read with the workspace by the admin only; it only ever holds what the admin froze.
RANGES_KEY = 'stage_plan_ranges'
RANGE_SOURCES = ('history', 'basket', 'default', 'admin')


def _frozen_range(entry, name):
    """One criterion of a basket entry: its hours and where they came from, nothing else."""
    if not isinstance(entry, dict) or not _hours(entry.get('lo')) or not _hours(entry.get('hi')) or entry['lo'] >= entry['hi']:
        raise ValueError(f'The {name} range needs a low below its high, from 0 to {MAX_RANGE_HOURS} hours.')
    if entry.get('source') not in RANGE_SOURCES:
        raise ValueError(f'The {name} range source must be history, basket, default or admin.')
    sample = entry.get('sample')
    number = isinstance(sample, int) or isinstance(sample, float) and math.isfinite(sample)
    if isinstance(sample, bool) or not number or sample != int(sample) or sample < 0:
        raise ValueError(f'The {name} range sample must be a whole number of 0 or more.')
    baskets = entry.get('baskets')
    if not isinstance(baskets, list) or not all(isinstance(b, str) for b in baskets):
        raise ValueError(f'The {name} range baskets must be a list of basket names.')
    return {'lo': entry['lo'], 'hi': entry['hi'], 'source': entry['source'], 'sample': int(sample), 'baskets': list(baskets)}


def _frozen_entry(ranges):
    """A complete basket entry, P02, P04 and P05 together; raises ValueError with the reason."""
    if not isinstance(ranges, dict) or any(ranges.get(name) is None for name in RANGED):
        raise ValueError('Ranges must include P02, P04 and P05.')
    return {name: _frozen_range(ranges[name], name) for name in RANGED}


def read_ranges(c):
    """Every basket's frozen ranges; {} when nothing is saved or the value is unreadable. A basket entry that no longer
    validates is left out, so that basket's ranges are calculated again."""
    row = c.execute('SELECT value FROM metadata WHERE key=?', (RANGES_KEY,)).fetchone()
    try:
        saved = json.loads(row[0]) if row else {}
    except (ValueError, TypeError):
        return {}
    if not isinstance(saved, dict):
        return {}
    result = {}
    for basket, entry in saved.items():
        try:
            result[basket] = {**_frozen_entry(entry), 'frozenAt': entry.get('frozenAt'), 'frozenBy': entry.get('frozenBy')}
        except ValueError:
            continue
    return result


def save_ranges(c, body, actor):
    """Freeze body['ranges'] for body['basket'], or with ranges None remove that basket's entry (overrides included).
    Other baskets are kept. The caller holds the write lock, so two freezes cannot lose each other's basket."""
    body = body if isinstance(body, dict) else {}
    basket = body.get('basket')
    if not isinstance(basket, str) or not basket.strip():
        raise ValueError('Choose a basket first.')
    basket = basket.strip()
    # Only an explicit null clears; a request that forgot the ranges is refused rather than taken as Recalculate.
    if 'ranges' in body and body['ranges'] is None:
        entry = None
    else:
        entry = _frozen_entry(body.get('ranges'))
    saved = read_ranges(c)
    if entry is None:
        saved.pop(basket, None)
    else:
        saved[basket] = {**entry, 'frozenAt': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'frozenBy': actor}
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (RANGES_KEY, json.dumps(saved)))
    return read_ranges(c)
