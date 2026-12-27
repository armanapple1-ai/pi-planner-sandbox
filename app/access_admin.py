"""The Access screen's API: read the rules, change them safely, history, export and import.

Every change is checked against the revision it was based on first (a stale screen gets 409), then
validated, then tried on a copy of the rules so the safety rules can see the result before anything
is written. One change is one transaction, one revision and one history entry.
"""
import copy
import re
from urllib.parse import parse_qs, urlsplit

import access_store
from access_control import ALL_IDS, CATALOG, LABELS, evaluate_account as evaluate, load_owners, read_policy_file
from jira_client import JiraError

EXPORT_FORMAT = 'pi-planner-access'
OLD_EXPORT_FORMATS = {'story-planner-access'}  # files exported before the PI Planner rename
ROLE_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')


def refuse(message):
    raise JiraError(message, code='ACCESS_RULE', status=400)


def is_owner(username, owners):
    return username.casefold() in {o.casefold() for o in owners}


def ordered(permissions):
    return [p for p in ALL_IDS if p in permissions]


def rule_view(role):
    return {'id': role['id'], 'name': role['name'], 'description': role['description'],
            'permissions': ordered(role['permissions'])}


def person_rules(person):
    return {'roles': person['roles'], 'allow': person['allow'], 'block': person['block']}


def admin_state(c, owners, me):
    state = access_store.load_state(c)
    people = dict(state['people'])
    for owner in owners:
        people.setdefault(owner.casefold(), {'username': owner, 'displayName': '', 'roles': [], 'allow': [],
                                             'block': [], 'managed': False, 'firstSeen': None, 'lastSeen': None})
    listed = []
    for person in people.values():
        result = evaluate(person['username'], state, owners)
        listed.append({**person, 'owner': result['owner'], 'permissions': result['permissions'],
                       'planned': result['planned'], 'reasons': result['reasons']})
    listed.sort(key=lambda p: ((p['displayName'] or p['username']).casefold(), p['username'].casefold()))
    roles = [{**role, 'permissions': ordered(ALL_IDS if role['locked'] else role['permissions']),
              'people': sum(1 for p in state['people'].values() if p['managed'] and role['id'] in p['roles'])}
             for role in state['roles'].values()]
    mine = evaluate(me['username'], state, owners)
    return {'revision': state['revision'], 'applied': state['applied'], 'appliedByServer': state.get('appliedByServer', False),
            'defaultRole': state['defaultRole'],
            'publishForAllSignedIn': (read_policy_file() or {}).get('publishForAllSignedIn') is True,
            'catalog': CATALOG, 'roles': roles, 'people': listed, 'owners': list(owners),
            'me': {'username': me['username'], 'displayName': me.get('displayName', me['username']),
                   'owner': mine['owner'], 'permissions': mine['permissions'], 'planned': mine['planned']}}


def rules_snapshot(state, owners):
    """Everything an export carries (and an import replaces): roles, set-up people, default role, switch."""
    return {'applied': state['applied'], 'defaultRole': state['defaultRole'],
            'roles': sorted((rule_view(r) for r in state['roles'].values() if not r['locked']),
                            key=lambda r: r['name'].casefold()),
            'people': sorted(({'username': p['username'], 'displayName': p['displayName'], **person_rules(p)}
                              for p in state['people'].values() if p['managed'] and not is_owner(p['username'], owners)),
                             key=lambda p: p['username'].casefold())}


def export_payload(c, owners):
    return {'format': EXPORT_FORMAT, 'version': 1, 'exportedAt': access_store.now(),
            **rules_snapshot(access_store.load_state(c), owners)}


def handle_get(path, connection, access):
    owners = load_owners()
    parts = urlsplit(path)
    with connection() as c:
        if parts.path == '/api/access/admin': return 200, admin_state(c, owners, access)
        before = parse_qs(parts.query).get('before', [''])[0]
        if before and not before.isdigit(): refuse('The history page is invalid.')
        return 200, access_store.history(c, int(before) if before else None)


# ---- Validation -----------------------------------------------------------------------------------

def text(value, label, limit, required=False):
    if not isinstance(value, str): refuse(f'{label} must be text.')
    value = value.strip()
    if required and not value: refuse(f'{label} is required.')
    if len(value) > limit: refuse(f'{label} can be at most {limit} characters.')
    return value


def permission_list(value, where):
    if not isinstance(value, list) or not all(isinstance(p, str) for p in value): refuse(f'{where}: permissions must be a list.')
    unknown = sorted(set(value) - set(ALL_IDS))
    if unknown: refuse(f'Unknown permission in {where}: {", ".join(unknown)}.')
    return ordered(value)


def checked_role(body, roles, role_id):
    """A role from the request, against the other roles: name rules, permissions in catalog order."""
    name = text(body.get('name'), 'Role name', 60, required=True)
    description = text(body.get('description', ''), 'Description', 200)
    for other in roles.values():
        if other['id'] != role_id and other['name'].casefold() == name.casefold():
            refuse(f'Two roles have the same name: {name}.')
    return {'id': role_id, 'name': name, 'description': description, 'locked': False,
            'permissions': permission_list(body.get('permissions'), f'role {name}')}


def checked_person(body, roles, owners):
    username = text(body.get('username'), 'Username', 255, required=True)
    if is_owner(username, owners): refuse(f'{username} is an owner. Owners always have every permission.')
    assigned = body.get('roles')
    if not isinstance(assigned, list) or not all(isinstance(r, str) for r in assigned): refuse('Roles must be a list.')
    missing = [r for r in assigned if r not in roles]
    if missing: refuse(f'Unknown role: {", ".join(missing)}.')
    allow = permission_list(body.get('allow', []), f'allowed items for {username}')
    block = permission_list(body.get('block', []), f'blocked items for {username}')
    both = [LABELS[p] for p in allow if p in block]
    if both: refuse(f'{", ".join(both)} cannot be both allowed and blocked.')
    return {'username': username, 'displayName': text(body.get('displayName', ''), 'Display name', 200),
            'roles': list(dict.fromkeys(assigned)), 'allow': allow, 'block': block, 'managed': True}


def check_safety(state, actor, owners):
    default = state['roles'].get(state['defaultRole'])
    if default is None: refuse('The default role must exist.')
    if default['locked'] or 'manage_access' in default['permissions']:
        refuse("The default role can't include Manage access; anyone who signs in would become an admin.")
    if not is_owner(actor, owners) and 'manage_access' not in evaluate(actor, state, owners)['planned']:
        refuse('This change would remove your own Manage access.')


def parse_import(data, owners):
    """An export file, fully validated, as the rules it would put in place (owners left out)."""
    if not isinstance(data, dict) or data.get('format') not in {EXPORT_FORMAT, *OLD_EXPORT_FORMATS} or data.get('version') != 1:
        refuse('This file is not a PI Planner access export.')
    if not isinstance(data.get('roles'), list) or not isinstance(data.get('people'), list):
        refuse('The export file is incomplete.')
    roles = {}
    for entry in data['roles']:
        if not isinstance(entry, dict): refuse('The export file has an invalid role.')
        role_id = entry.get('id')
        if role_id == 'admin' or entry.get('locked'): continue
        if not isinstance(role_id, str) or not ROLE_ID.fullmatch(role_id) or len(role_id) > 60 or role_id in roles:
            refuse(f'The export file has an invalid or repeated role id: {role_id}.')
        roles[role_id] = checked_role(entry, roles, role_id)
    known = {**roles, 'admin': {'id': 'admin'}}
    people, seen = {}, set()
    for entry in data['people']:
        if not isinstance(entry, dict): refuse('The export file has an invalid person.')
        if isinstance(entry.get('username'), str) and is_owner(entry['username'].strip(), owners): continue
        person = checked_person(entry, known, owners)
        key = person['username'].casefold()
        if key in seen: refuse(f'{person["username"]} appears twice in the export file.')
        seen.add(key)
        people[key] = person
    default = data.get('defaultRole')
    if default not in roles: refuse('The default role in the export file is not one of its roles.')
    if not isinstance(data.get('applied'), bool): refuse('The export file does not say whether rules are applied.')
    # On the shared server rules always apply, so a file exported with them off still imports as applied.
    import hosting
    return {'roles': roles, 'people': people, 'defaultRole': default, 'applied': data['applied'] or hosting.ACTIVE}


def import_diff(current, incoming):
    def compare(old, new, view, label):
        return {'added': sorted(label(new[k]) for k in new if k not in old),
                'changed': sorted(label(new[k]) for k in new if k in old and view(old[k]) != view(new[k])),
                'removed': sorted(label(old[k]) for k in old if k not in new)}
    old_roles = {k: r for k, r in current['roles'].items() if not r['locked']}
    old_people = {k: p for k, p in current['people'].items() if p['managed']}
    setting = lambda key: [current[key], incoming[key]] if current[key] != incoming[key] else None
    return {'roles': compare(old_roles, incoming['roles'], rule_view, lambda r: r['name']),
            'people': compare(old_people, incoming['people'], person_rules, lambda p: p['username']),
            'settings': {'defaultRole': setting('defaultRole'), 'applied': setting('applied')}}


# ---- Changes ----------------------------------------------------------------------------------------
# Each takes (c, state, body, owners, actor), checks the rules on a copy, writes, and returns its
# history entries as (action, target, before, after).

def save_role(c, state, body, owners, actor):
    role_id = body.get('id')
    if role_id is None:
        role_id = access_store.slug(text(body.get('name'), 'Role name', 60, required=True), set(state['roles']))
        before = None
    else:
        old = state['roles'].get(role_id)
        if old is None: refuse('That role no longer exists.')
        if old['locked']: refuse('The Admin role always has every permission and cannot be changed.')
        before = rule_view(old)
    role = checked_role(body, state['roles'], role_id)
    after = copy.deepcopy(state)
    after['roles'][role_id] = role
    check_safety(after, actor, owners)
    access_store.put_role(c, role)
    return [('role.update' if before else 'role.create', role_id, before, rule_view(role))]


def delete_role(c, state, body, owners, actor):
    role = state['roles'].get(body.get('id'))
    if role is None: refuse('That role no longer exists.')
    if role['locked']: refuse('The Admin role cannot be deleted.')
    if role['id'] == state['defaultRole']: refuse('This role is the default role. Choose another default first.')
    after = copy.deepcopy(state)
    del after['roles'][role['id']]
    for person in after['people'].values(): person['roles'] = [r for r in person['roles'] if r != role['id']]
    check_safety(after, actor, owners)
    removed = access_store.drop_role(c, role['id'])
    return [('role.delete', role['id'], rule_view(role), {'removedFrom': removed})]


def save_person(c, state, body, owners, actor):
    person = checked_person(body, state['roles'], owners)
    key = person['username'].casefold()
    old = state['people'].get(key)
    after = copy.deepcopy(state)
    after['people'][key] = {**(old or {}), **person}
    check_safety(after, actor, owners)
    access_store.put_person(c, person)
    managed = old is not None and old['managed']
    return [('person.update' if managed else 'person.add', person['username'],
             person_rules(old) if managed else None, {'displayName': person['displayName'], **person_rules(person)})]


def remove_person(c, state, body, owners, actor):
    username = text(body.get('username'), 'Username', 255, required=True)
    if is_owner(username, owners): refuse(f'{username} is an owner and cannot be removed here.')
    old = state['people'].get(username.casefold())
    if old is None or not old['managed']: refuse(f'{username} has no access set up.')
    after = copy.deepcopy(state)
    after['people'][username.casefold()].update(roles=[], allow=[], block=[], managed=False)
    check_safety(after, actor, owners)
    access_store.unmanage_person(c, username)
    return [('person.remove', old['username'], person_rules(old), None)]


def save_settings(c, state, body, owners, actor):
    changes = {}
    if 'defaultRole' in body:
        if body['defaultRole'] not in state['roles']: refuse('Choose an existing role as the default.')
        changes['defaultRole'] = body['defaultRole']
    if 'applied' in body:
        if not isinstance(body['applied'], bool): refuse('Applied must be true or false.')
        import hosting
        if hosting.ACTIVE and not body['applied']: refuse('On the shared server access rules always apply.')
        changes['applied'] = body['applied']
    if not changes: refuse('Nothing to change.')
    after = {**copy.deepcopy(state), **changes}
    check_safety(after, actor, owners)
    if 'defaultRole' in changes: access_store.put_setting(c, 'default_role', changes['defaultRole'])
    if 'applied' in changes: access_store.put_setting(c, 'applied', '1' if changes['applied'] else '0')
    before = {key: state[key] for key in changes}
    return [('settings.update', '', before, changes)]


def incoming_state(state, incoming):
    after = copy.deepcopy(state)
    after['roles'] = {**{k: r for k, r in state['roles'].items() if r['locked']}, **incoming['roles']}
    for person in after['people'].values(): person.update(roles=[], allow=[], block=[], managed=False)
    for key, person in incoming['people'].items(): after['people'][key] = {**after['people'].get(key, {}), **person}
    after.update(defaultRole=incoming['defaultRole'], applied=incoming['applied'])
    return after


def run_import(c, state, body, owners, actor):
    incoming = parse_import(body.get('data'), owners)
    check_safety(incoming_state(state, incoming), actor, owners)
    access_store.replace_all(c, list(incoming['roles'].values()), list(incoming['people'].values()),
                             incoming['defaultRole'], incoming['applied'])
    return [('import', '', rules_snapshot(state, owners), import_diff(state, incoming))]


CHANGES = {'role': save_role, 'role/delete': delete_role, 'person': save_person, 'person/remove': remove_person,
           'settings': save_settings, 'import': run_import}


def handle_post(path, body, connection, access):
    name = urlsplit(path).path[len('/api/access/admin/'):]
    if name not in CHANGES and name != 'import/preview':
        raise JiraError('Unknown or unsupported API operation.', code='API_NOT_FOUND', status=404)
    if not isinstance(body, dict): refuse('The request is invalid.')
    owners = load_owners()
    actor = access['username']
    with connection() as c:
        state = access_store.load_state(c)
        revision = body.get('revision')
        if type(revision) is not int or revision != state['revision']:
            raise access_store.AccessConflict(state['revisionBy'], state['revisionAt'])
        if name == 'import/preview':
            incoming = parse_import(body.get('data'), owners)
            check_safety(incoming_state(state, incoming), actor, owners)
            return 200, {'diff': import_diff(state, incoming)}
        entries = CHANGES[name](c, state, body, owners, actor)
        access_store.commit_revision(c, actor, revision, entries)
        return 200, admin_state(c, owners, access)
