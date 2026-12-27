"""Workspace reads: indexed joins, no process-wide or cross-user response cache."""
import json
from team_scope import canonical_team, in_scope

BASKET_EXPRESSION = "COALESCE(json_extract(data,'$.Basket'),'')"
EXPORT_SQL = ("SELECT s.key,s.data,d.description FROM stories s "
              "LEFT JOIN story_descriptions d ON d.key=s.key WHERE "
              "COALESCE(json_extract(s.data,'$.Basket'),'')=? ORDER BY s.key")


def add_read_indexes(c):
    """Schema migration 2. Additive indexes; issue JSON and custom fields stay intact."""
    c.execute('CREATE INDEX IF NOT EXISTS stories_basket_key ON stories (' + BASKET_EXPRESSION + ',key)')


def load_records(c, table, owner=None):
    if table not in ('stories', 'dependency_stories'):
        raise ValueError('Unsupported workspace table.')
    planned = table == 'stories'
    revision_sql = ',COALESCE(r.revision,0) AS revision' if planned else ''
    revision_join = ' LEFT JOIN story_revisions r ON r.key=s.key' if planned else ''
    rows = c.execute(f'SELECT s.key,s.data,COALESCE(d.description,\'\') AS description{revision_sql} '
                     f'FROM {table} s LEFT JOIN story_descriptions d ON d.key=s.key{revision_join} ORDER BY s.key')
    result = []
    for row in rows:
        story = json.loads(row['data'])
        if planned and not in_scope(story):
            continue
        issue_key = story['Issue Key']
        description = row['description']
        revision = row['revision'] if planned else None
        # Preserve the old lookup behavior even for legacy records with a mismatched SQL/JSON key.
        if issue_key != row['key']:
            found = c.execute('SELECT description FROM story_descriptions WHERE key=?', (issue_key,)).fetchone()
            description = found[0] if found else ''
            if planned:
                found = c.execute('SELECT revision FROM story_revisions WHERE key=?', (issue_key,)).fetchone()
                revision = found[0] if found else 0
        story['Description'] = description
        story['Team'] = canonical_team(story.get('Team'))
        if planned:
            story['Revision'] = revision
        result.append(story)
    if owner is not None:
        from private_drafts import overlay_rows
        result = overlay_rows(c, owner, result, with_revision=planned)
    return result


def export_rows(c, team, basket, owner=None, teams=None):
    """Read the selected basket once, including related teams for a Planning selection."""
    stories, descriptions = [], {}
    selected = set(teams) if teams is not None else {team}
    for row in c.execute(EXPORT_SQL, (basket,)):
        story = json.loads(row['data'])
        if not in_scope(story) or story.get('Basket', '') != basket:
            continue
        memberships = {canonical_team(story.get('Team'))}
        if teams is not None and isinstance(story.get('Teams'), list):
            memberships.update(canonical_team(t) for t in story['Teams'])
        if not memberships & selected:
            continue
        stories.append(story)
        description = row['description']
        if story['Issue Key'] != row['key']:
            found = c.execute('SELECT description FROM story_descriptions WHERE key=?', (story['Issue Key'],)).fetchone()
            description = found[0] if found else None
        if description is not None:
            descriptions[story['Issue Key']] = description
    if owner is not None:
        from private_drafts import overlay_rows
        stories = overlay_rows(c, owner, stories, with_revision=False, only_keys=True)
    return stories, descriptions
