"""Access rules in SQLite: roles, people, settings, and the history of every change.

Nothing here decides who may do what (access_control.evaluate) or which changes are allowed
(access_admin); this module stores, seeds on first start, and records each revision.
"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from access_control import ALL_IDS, DEFAULT_OWNERS
from jira_client import JiraError

SCREENS = [p for p in ALL_IDS if p.startswith('screen:')]
OLD_KEYS = ('mode', 'roles', 'users', 'defaultRole')
SCHEMA = '''
CREATE TABLE IF NOT EXISTS access_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    permissions TEXT NOT NULL, locked INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS access_people (key TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '',
    roles TEXT NOT NULL DEFAULT '[]', allow TEXT NOT NULL DEFAULT '[]', block TEXT NOT NULL DEFAULT '[]',
    managed INTEGER NOT NULL DEFAULT 0, first_seen TEXT, last_seen TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS access_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS access_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', before TEXT, after TEXT);
'''


class AccessConflict(JiraError):
    """Someone saved access changes after the revision this request was based on."""
    def __init__(self, changed_by, changed_at):
        super().__init__(f'Access was changed by {changed_by} at {changed_at}. Reload to see their changes.',
                         code='ACCESS_CONFLICT', status=409)
        self.changed_by = changed_by
        self.changed_at = changed_at

    def payload(self):
        return {**super().payload(), 'changedBy': self.changed_by, 'changedAt': self.changed_at}


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def slug(name, taken):
    base = re.sub(r'[^a-z0-9]+', '-', str(name).lower()).strip('-')[:40].strip('-') or 'role'
    candidate, n = base, 2
    while candidate in taken:
        candidate = f'{base}-{n}'
        n += 1
    return candidate


def admin_role():
    return {'id': 'admin', 'name': 'Admin', 'description': 'Every permission. Cannot be changed.',
            'permissions': list(ALL_IDS), 'locked': True}


def everyone_role(role_id='everyone'):
    return {'id': role_id, 'name': 'Everyone', 'description': 'Every feature except Manage access and Manage community.',
            'permissions': [p for p in ALL_IDS if p not in ('manage_access', 'manage_community')], 'locked': False}


def shared_roles():
    """The shared server's starting roles: read-only for everyone, planning and publishing for named people."""
    planning = ['view', 'edit', 'refresh', 'import', 'export', 'screen:basket_plan_change', 'screen:batch_creator',
                'screen:cto_approval', 'screen:mover', 'screen:performance', 'screen:polls', 'screen:community',
                'screen:combiner', 'manage_combiner', 'screen:trending']
    roles = [('viewer', 'Viewer', 'Read planning data, stories and bugs; use Polls and Community; fill Combiner tables. The default for new people.',
              ['view', 'screen:polls', 'screen:community', 'screen:combiner', 'screen:trending']),
             ('planner', 'Planner', 'Plan stories, refresh from Jira, import and export. Cannot write to Jira.', planning),
             ('publisher', 'Publisher', 'Everything a Planner does, plus Apply to Jira, batches and moves.', planning + ['publish'])]
    return [{'id': role_id, 'name': name, 'description': description, 'locked': False,
             'permissions': [p for p in ALL_IDS if p in permissions]} for role_id, name, description, permissions in roles]


def add_shared_roles(c):
    """Once, on the first shared-server start: add the shared roles a desktop database doesn't have yet.

    Nothing else changes: no one is given a role and the default stays, so the readiness check
    and the Server tab can point the admin at choosing Viewer as the default.
    """
    if not c.execute("INSERT OR IGNORE INTO access_settings VALUES ('shared_roles_added','1')").rowcount: return
    taken = {row[0] for row in c.execute('SELECT id FROM access_roles')}
    names = {row[0].casefold() for row in c.execute('SELECT name FROM access_roles')}
    added = [role for role in shared_roles() if role['id'] not in taken and role['name'].casefold() not in names]
    for role in added: put_role(c, role)
    if added: audit(c, now(), 'system', 'migrate', 'shared server', None, {'roles': [r['id'] for r in added]})


def seed(policy):
    """First-start rules: the locked Admin role, plus the roles and users of an old-shape policy file."""
    old = policy if isinstance(policy, dict) else {}
    old_roles = old.get('roles') if isinstance(old.get('roles'), dict) else {}
    roles, mapping, taken, names = [admin_role()], {}, {'admin'}, {'admin'}
    for name, permissions in old_roles.items():
        if not isinstance(name, str) or not name.strip() or not isinstance(permissions, list): continue
        if '*' in permissions:
            mapping[name] = 'admin'
            continue
        role_id = slug(name, taken)
        taken.add(role_id)
        mapping[name] = role_id
        granted = [p for p in ALL_IDS if p in permissions or (p == 'export' and 'view' in permissions)]
        label = name.strip()[:60]
        label = label[:1].upper() + label[1:]
        while label.casefold() in names: label = f'{label[:57]} 2'
        names.add(label.casefold())
        roles.append({'id': role_id, 'name': label, 'description': '', 'locked': False,
                      'permissions': [p for p in ALL_IDS if p in granted or p in SCREENS]})
    people = []
    users = old.get('users') if isinstance(old.get('users'), dict) else {}
    for username, assigned in users.items():
        if not isinstance(username, str) or not username.strip() or not isinstance(assigned, list): continue
        ids = []
        for role in assigned:
            if isinstance(role, str) and role in mapping and mapping[role] not in ids: ids.append(mapping[role])
        people.append({'username': username.strip(), 'displayName': '', 'roles': ids, 'allow': [], 'block': []})
    applied = old.get('mode') == 'restricted'
    default = mapping.get(old.get('defaultRole')) if applied else None
    import hosting
    if hosting.ACTIVE and not old_roles:
        # A new shared server starts closed: rules applied and a read-only default role.
        roles += shared_roles()
        return {'roles': roles, 'people': people, 'defaultRole': 'viewer', 'applied': True}
    if default in (None, 'admin'):
        default = slug('everyone', taken)
        roles.append(everyone_role(default))
    return {'roles': roles, 'people': people, 'defaultRole': default, 'applied': applied}


def ensure(c, policy):
    """Version-1 baseline: create the tables, then seed rules once (see startup).

    Changes to saved rules after that are numbered migrations in database_upgrades.py (grant_new_screens)."""
    c.executescript(SCHEMA)
    startup(c, policy)


def startup(c, policy):
    """Every start: seed rules on a database that has none (with one 'migrate' entry), and add the shared
    roles the first time a desktop database starts as a shared server.

    Shared mode is chosen per start (--public-url), not by the schema version, so this is a startup step
    rather than a migration; add_shared_roles records that it ran and never runs twice."""
    if not c.execute('SELECT 1 FROM access_roles LIMIT 1').fetchone(): seed_rules(c, policy)
    import hosting
    if hosting.ACTIVE: add_shared_roles(c)


def grant_new_screens(c):
    """Database migration 8 (PI Planner 3: migration 7): roles saved before Community, Combiner and Trending existed get those screens.

    Until schema 8 these ran on every start. Each still records its own access_settings flag, so a database
    whose start already granted a screen is left as it is."""
    migrate_community_screen(c)
    migrate_combiner_screen(c)
    migrate_trending_screen(c)


def migrate_community_screen(c):
    """Once: roles that could use Polls also get Community, so applying rules doesn't hide the new tool."""
    if not c.execute("INSERT OR IGNORE INTO access_settings VALUES ('community_screen_migrated','1')").rowcount: return
    changed = []
    for role_id, permissions in c.execute('SELECT id,permissions FROM access_roles WHERE locked=0').fetchall():
        granted = json.loads(permissions)
        if 'screen:polls' in granted and 'screen:community' not in granted:
            c.execute('UPDATE access_roles SET permissions=? WHERE id=?', (json.dumps(granted + ['screen:community']), role_id))
            changed.append(role_id)
    if changed: audit(c, now(), 'system', 'migrate', 'screen:community', None, {'roles': changed})


def migrate_combiner_screen(c):
    """Once: roles that could use Community also get the Combiner screen (not Manage combiner), so teams can fill tables."""
    if not c.execute("INSERT OR IGNORE INTO access_settings VALUES ('combiner_screen_migrated','1')").rowcount: return
    changed = []
    for role_id, permissions in c.execute('SELECT id,permissions FROM access_roles WHERE locked=0').fetchall():
        granted = json.loads(permissions)
        if 'screen:community' in granted and 'screen:combiner' not in granted:
            c.execute('UPDATE access_roles SET permissions=? WHERE id=?', (json.dumps(granted + ['screen:combiner']), role_id))
            changed.append(role_id)
    if changed: audit(c, now(), 'system', 'migrate', 'screen:combiner', None, {'roles': changed})


def migrate_trending_screen(c):
    """Once: existing viewers can see daily priorities; supervision remains line-specific."""
    if not c.execute("INSERT OR IGNORE INTO access_settings VALUES ('trending_screen_migrated','1')").rowcount: return
    changed = []
    for role_id, permissions in c.execute('SELECT id,permissions FROM access_roles WHERE locked=0').fetchall():
        granted = json.loads(permissions)
        if 'view' in granted and 'screen:trending' not in granted:
            c.execute('UPDATE access_roles SET permissions=? WHERE id=?', (json.dumps(granted + ['screen:trending']), role_id))
            changed.append(role_id)
    if changed: audit(c, now(), 'system', 'migrate', 'screen:trending', None, {'roles': changed})


def seed_rules(c, policy):
    rules = seed(policy)
    stamp = now()
    for role in rules['roles']:
        c.execute('INSERT OR IGNORE INTO access_roles VALUES (?,?,?,?,?,?)',
                  (role['id'], role['name'], role['description'], json.dumps(role['permissions']),
                   int(role['locked']), stamp))
    for person in rules['people']:
        c.execute('INSERT OR IGNORE INTO access_people (key,username,display_name,roles,allow,block,managed,updated_at) '
                  'VALUES (?,?,?,?,?,?,1,?)', (person['username'].casefold(), person['username'], '',
                                              json.dumps(person['roles']), '[]', '[]', stamp))
    for key, value in [('default_role', rules['defaultRole']), ('applied', '1' if rules['applied'] else '0'),
                       ('revision_by', 'system'), ('revision_at', stamp)]:
        c.execute('INSERT OR IGNORE INTO access_settings VALUES (?,?)', (key, value))
    if c.execute("INSERT OR IGNORE INTO access_settings VALUES ('revision','1')").rowcount:
        audit(c, stamp, 'system', 'migrate', 'access-policy.json', None,
              {'roles': [r['id'] for r in rules['roles']], 'people': [p['username'] for p in rules['people']],
               'defaultRole': rules['defaultRole'], 'applied': rules['applied']})


def load_state(c):
    roles = {}
    for role_id, name, description, permissions, locked in c.execute(
            'SELECT id,name,description,permissions,locked FROM access_roles ORDER BY locked DESC, name COLLATE NOCASE'):
        roles[role_id] = {'id': role_id, 'name': name, 'description': description,
                          'permissions': json.loads(permissions), 'locked': bool(locked)}
    people = {}
    for key, username, display, assigned, allow, block, managed, first, last in c.execute(
            'SELECT key,username,display_name,roles,allow,block,managed,first_seen,last_seen FROM access_people ORDER BY key'):
        people[key] = {'username': username, 'displayName': display, 'roles': json.loads(assigned),
                       'allow': json.loads(allow), 'block': json.loads(block), 'managed': bool(managed),
                       'firstSeen': first, 'lastSeen': last}
    settings = dict(c.execute('SELECT key,value FROM access_settings').fetchall())
    # On the shared server rules always apply, whatever the saved switch says (it is kept for desktop use).
    import hosting
    return {'revision': int(settings.get('revision', 0)), 'revisionBy': settings.get('revision_by', ''),
            'revisionAt': settings.get('revision_at', ''), 'applied': settings.get('applied') == '1' or hosting.ACTIVE,
            'appliedByServer': hosting.ACTIVE,
            'defaultRole': settings.get('default_role', ''), 'roles': roles, 'people': people}


def record_sign_in(c, username, display_name):
    """Remember who has signed in. Never changes anyone's access, so no revision and no history entry."""
    stamp = now()
    c.execute('INSERT INTO access_people (key,username,display_name,first_seen,last_seen) VALUES (?,?,?,?,?) '
              'ON CONFLICT(key) DO UPDATE SET username=excluded.username, '
              "display_name=CASE WHEN excluded.display_name<>'' THEN excluded.display_name ELSE display_name END, "
              'first_seen=COALESCE(first_seen,excluded.first_seen), last_seen=excluded.last_seen',
              (username.casefold(), username, display_name or '', stamp, stamp))


def put_role(c, role):
    c.execute('INSERT INTO access_roles VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, '
              'description=excluded.description, permissions=excluded.permissions, locked=excluded.locked, '
              'updated_at=excluded.updated_at',
              (role['id'], role['name'], role.get('description', ''), json.dumps(role['permissions']),
               int(role.get('locked', False)), now()))


def drop_role(c, role_id):
    """Delete an unlocked role and take it away from everyone who had it. Returns those usernames."""
    c.execute('DELETE FROM access_roles WHERE id=? AND locked=0', (role_id,))
    affected = []
    for key, username, assigned in c.execute('SELECT key,username,roles FROM access_people').fetchall():
        roles = json.loads(assigned)
        if role_id in roles:
            c.execute('UPDATE access_people SET roles=?, updated_at=? WHERE key=?',
                      (json.dumps([r for r in roles if r != role_id]), now(), key))
            affected.append(username)
    return affected


def put_person(c, person):
    c.execute('INSERT INTO access_people (key,username,display_name,roles,allow,block,managed,updated_at) '
              'VALUES (?,?,?,?,?,?,1,?) ON CONFLICT(key) DO UPDATE SET username=excluded.username, '
              "display_name=CASE WHEN excluded.display_name<>'' THEN excluded.display_name ELSE display_name END, "
              'roles=excluded.roles, allow=excluded.allow, block=excluded.block, managed=1, updated_at=excluded.updated_at',
              (person['username'].casefold(), person['username'], person.get('displayName') or '',
               json.dumps(person['roles']), json.dumps(person['allow']), json.dumps(person['block']), now()))


def unmanage_person(c, username):
    c.execute("UPDATE access_people SET roles='[]', allow='[]', block='[]', managed=0, updated_at=? WHERE key=?",
              (now(), username.casefold()))


def put_setting(c, key, value):
    c.execute('INSERT OR REPLACE INTO access_settings VALUES (?,?)', (key, value))


def replace_all(c, roles, people, default_role, applied):
    """Import: every unlocked role and every managed person replaced at once (the Admin role stays)."""
    c.execute('DELETE FROM access_roles WHERE locked=0')
    c.execute("UPDATE access_people SET roles='[]', allow='[]', block='[]', managed=0")
    for role in roles:
        if not role.get('locked'): put_role(c, role)
    for person in people: put_person(c, person)
    put_setting(c, 'default_role', default_role)
    put_setting(c, 'applied', '1' if applied else '0')


def audit(c, stamp, actor, action, target, before, after):
    c.execute('INSERT INTO access_audit (at,actor,action,target,before,after) VALUES (?,?,?,?,?,?)',
              (stamp, actor, action, target,
               None if before is None else json.dumps(before, ensure_ascii=False),
               None if after is None else json.dumps(after, ensure_ascii=False)))


def commit_revision(c, actor, expected, entries):
    """Record one saved change: refuse a stale revision, write its history entries, move the revision on."""
    settings = dict(c.execute("SELECT key,value FROM access_settings WHERE key LIKE 'revision%'").fetchall())
    current = int(settings.get('revision', 0))
    if expected != current: raise AccessConflict(settings.get('revision_by', ''), settings.get('revision_at', ''))
    stamp = now()
    for action, target, before, after in entries: audit(c, stamp, actor, action, target, before, after)
    put_setting(c, 'revision', str(current + 1))
    put_setting(c, 'revision_by', actor)
    put_setting(c, 'revision_at', stamp)
    return current + 1


def history(c, before=None, limit=50):
    rows = c.execute('SELECT id,at,actor,action,target,before,after FROM access_audit WHERE id<? ORDER BY id DESC LIMIT ?',
                     (before if isinstance(before, int) else 2 ** 62, limit + 1)).fetchall()
    entries = [{'id': row[0], 'at': row[1], 'actor': row[2], 'action': row[3], 'target': row[4],
                'before': None if row[5] is None else json.loads(row[5]),
                'after': None if row[6] is None else json.loads(row[6])} for row in rows[:limit]]
    return {'entries': entries, 'next': entries[-1]['id'] if len(rows) > limit else None}


def upgrade_policy_file(path):
    """Rewrite an old-shape policy file to the owners-only form, keeping the old one as .bak."""
    path = Path(path)
    try:
        if not path.exists(): return False
        text = path.read_text(encoding='utf-8')
        try: policy = json.loads(text)
        except ValueError: return False
        if not isinstance(policy, dict) or not any(key in policy for key in OLD_KEYS): return False
        owners = policy.get('owners')
        if not isinstance(owners, list) or not all(isinstance(o, str) and o.strip() for o in owners):
            owners = list(DEFAULT_OWNERS)
        shutil.copyfile(path, str(path) + '.bak')
        handle, temp = tempfile.mkstemp(dir=path.parent, prefix='.access-policy-', suffix='.tmp')
        try:
            with os.fdopen(handle, 'w', encoding='utf-8') as out: json.dump({'owners': owners}, out, indent=2)
            os.replace(temp, path)
        except OSError:
            if os.path.exists(temp): os.remove(temp)
            raise
        return True
    except OSError:
        print('Access policy file could not be upgraded; old keys are ignored.', flush=True)
        return False
