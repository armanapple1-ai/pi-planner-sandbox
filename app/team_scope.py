"""Team catalog shared by imports, planning and resource capacity."""
import json
from frozen_paths import data_file
import org_config
CATALOG = json.loads(data_file('resource_catalog.json').read_text(encoding='utf-8'))
TEAM_PREFIX = org_config.team_prefix()
def _strip_prefix(name):
    return org_config.strip_team_prefix(name)
TEAM_NAMES = {_strip_prefix(row['Related Teams']): row['Related Teams']
              for row in CATALOG if str(row.get('Related Teams') or '').strip()}
TEAMS = sorted(TEAM_NAMES, key=str.casefold)
SCOPE_ID = 'all-teams-selected-v1'
DEFAULT_JQL = f'Basket = "{org_config.default_basket_label()}"'

# Both names of every team (short name and prefixed name), any case, to its short name; the first team in TEAMS
# order wins, as a scan of TEAMS would. Looked up for every story on every workspace load, so not scanned.
CANONICAL = {}
for _team in TEAMS:
    for _name in (_team, TEAM_NAMES[_team]): CANONICAL.setdefault(_name.casefold(), _team)

# Each team's kind, from the catalog Type: the groups of the team lists (Analysis, Development, Test).
GROUP_OF_TYPE = {'analysis': 'Analysis', 'dev': 'Development', 'functional test': 'Test'}
TEAM_GROUPS = {_strip_prefix(row['Related Teams']): GROUP_OF_TYPE.get(str(row.get('Type', '')).strip().casefold(), 'Development')
               for row in CATALOG if str(row.get('Related Teams') or '').strip()}

# Delivery lines for grouping team pickers (from resource_catalog.json Line).
LINE_ORDER = org_config.line_order()
TEAM_LINES = {_strip_prefix(row['Related Teams']): str(row.get('Line', '')).strip() or 'Other'
              for row in CATALOG if str(row.get('Related Teams') or '').strip()}

def is_test_team(team):
    return TEAM_GROUPS.get(canonical_team(team)) == 'Test'

def canonical_team(value):
    text = str(value or '').strip()
    return CANONICAL.get(text.casefold(), text)

def team_filter(team):
    return '"Related Teams" = ' + json.dumps(TEAM_NAMES[team])

def in_scope(row):
    return canonical_team(row.get('Team')) in TEAMS

# Teams that plan together: any of them may set Dev Stages and edit the other columns of each
# other's Stories, including Stories they only see as dependencies or in full view.
SHARED_STAGE_TEAMS = org_config.shared_stage_teams()

def shares_stages(acting_team, story_team):
    acting, owner = canonical_team(acting_team), canonical_team(story_team)
    return acting == owner or (acting in SHARED_STAGE_TEAMS and owner in SHARED_STAGE_TEAMS)

def adopt_shared_story(connection, key, acting_team, validate):
    """Copy a dependency/full-view Story into the planned Stories so it can be edited (Dev Stage
    and the other columns). Only for Stories owned by a team in the acting team's shared group."""
    with connection() as c:
        if c.execute('SELECT 1 FROM stories WHERE key=?', (key,)).fetchone(): return False
        found = c.execute('SELECT data FROM dependency_stories WHERE key=?', (key,)).fetchone()
        if not found: raise ValueError('Story not found. Refresh Jira and try again.')
        record = json.loads(found['data'])
        if str(record.get('Issue Type') or 'Story').casefold() != 'story':
            raise ValueError('Only Stories can be added to story planning.')
        if not shares_stages(acting_team, record.get('Team')):
            raise ValueError(f"{org_config.format_team_name(canonical_team(acting_team))} can't edit {record.get('Team') or 'this team'}'s stories.")
        if record.get('Dependency Unavailable') or record.get('Dependency Warning'):
            raise ValueError(f"{key} can't be edited: its Jira data needs attention ({record.get('Dependency Warning') or 'details unavailable'}).")
        for extra in ('Dependency Warning', 'Dependency Unavailable', 'Context'): record.pop(extra, None)
        record = validate(record)
        c.execute('INSERT INTO stories VALUES (?,?)', (key, json.dumps(record)))
    return True

def require_story(connection, key):
    with connection() as c:
        row=c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()
    if not row or not in_scope(json.loads(row['data'])):
        raise ValueError('Choose a story belonging to a configured team.')
