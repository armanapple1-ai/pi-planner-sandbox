#!/usr/bin/env python3
"""Export what the PI Planner stage suggestion engine needs from Jira, to one JSON file.

Read-only: it only searches Jira (POST /rest/api/2/search) and reads the field list (GET /rest/api/2/field).
Standard library only; Python 3.8 or later.

What the file contains
  stories   every Story of the basket (inBasket: true), plus the Stories they are linked to by a dependency
            link, followed through the chain (inBasket: false): key, status, Related Teams, the Java/.NET labels,
            Dev / Test / Analysis / UI UX Time, UI UX Requirement, Analysis Level, parent key, and every issue
            link with its direction and Jira's own wording.
  parents   each parent Change (or Epic): key, issue type and BacklogRank.
  teams     each Team issue of the basket: key, Related Teams and TSRCapacity.
  linkTypes every link type seen, with how PI Planner reads it by default.
What it leaves out
  Summaries and every other text field, Dev / Analysis / Test / UX Stage (unless --include-stages),
  assignees, customers, descriptions and comments. Your password or token is never written.

Usage (prompts for your Jira password):
  python export_stage_plan_input.py --user YOUR_JIRA_USERNAME
With a personal access token instead of a password:
  set JIRA_TOKEN=...    (PowerShell: $env:JIRA_TOKEN="...")
  python export_stage_plan_input.py
Options: --basket-label "2603 (ASSET-1001)"  --jql "..."  --out FILE  --base-url URL  --ca-file company-ca.pem
         --include-stages  --max-linked 5000
"""
import argparse
import base64
import getpass
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

def _load_org_config():
    """Load app/org-config.json with stdlib-only fallback so this script stays standalone."""
    cfg_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'app', 'org-config.json')
    try:
        with open(cfg_path, 'r', encoding='utf-8') as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


_ORG_CONFIG = _load_org_config()
_CUSTOM_FIELDS = _ORG_CONFIG.get('customFields') if isinstance(_ORG_CONFIG.get('customFields'), dict) else {}

FORMAT = 'pi-planner-stage-plan-input/1'
BASE_URL = str(_ORG_CONFIG.get('jiraBaseUrl') or 'https://jira.example.com').rstrip('/')
BASKET_LABEL = str(_ORG_CONFIG.get('defaultBasketLabel') or '2603 (ASSET-1001)')
# The ids PI Planner pins in app/org-config.json. A field Jira no longer has under its
# pinned id is looked up by name in Jira's field list instead.
FIELDS = {
    'Related Teams': (_CUSTOM_FIELDS.get('Related Teams', 'customfield_10101'), 'relatedteams'),
    'Basket': (_CUSTOM_FIELDS.get('Basket', 'customfield_10102'), 'basket'),
    'Dev Time': (_CUSTOM_FIELDS.get('Dev Time', 'customfield_10104'), 'devtime'),
    'Test Time': (_CUSTOM_FIELDS.get('Test Time', 'customfield_10111'), 'testtime'),
    'Analysis Time': (_CUSTOM_FIELDS.get('Analysis Time', 'customfield_10131'), 'analysistime'),
    'UI UX Time': (_CUSTOM_FIELDS.get('UI UX Time', 'customfield_10109'), 'uiuxtime'),
    'UI UX Requirement': (_CUSTOM_FIELDS.get('UI UX Requirement', 'customfield_10108'), 'uiuxrequirement'),
    'Analysis Level': (_CUSTOM_FIELDS.get('Analysis Level', 'customfield_10110'), 'analysislevel'),
    'BacklogRank': (_CUSTOM_FIELDS.get('BacklogRank'), 'backlogrank'),
    'TSRCapacity': (_CUSTOM_FIELDS.get('TSRCapacity', 'customfield_10121'), 'tsrcapacity'),
}
STAGE_FIELDS = {
    'Dev Stage': (_CUSTOM_FIELDS.get('Dev Stage', 'customfield_10105'), 'devstage'),
    'Analysis Stage': (_CUSTOM_FIELDS.get('Analysis Stage', 'customfield_10106'), 'analysisstage'),
    'Test Stage': (_CUSTOM_FIELDS.get('Test Stage', 'customfield_10107'), 'teststage'),
    'UX Stage': (_CUSTOM_FIELDS.get('UX Stage', 'customfield_10120'), 'uxstage'),
}
STORY_FIELDS = ['Related Teams', 'Basket', 'Dev Time', 'Test Time', 'Analysis Time', 'UI UX Time', 'UI UX Requirement', 'Analysis Level']
PARENT_TYPES = ('change', 'epic')
KEY = re.compile(r'[A-Za-z][A-Za-z0-9_]*-\d+')
PAGE = 500
BATCH = 100


class ExportError(Exception):
    pass


# ---- Jira access -------------------------------------------------------------------------------------------
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None   # never send credentials on to a sign-in page


class Jira:
    def __init__(self, base_url, authorization, ca_file=None):
        self.base = base_url.rstrip('/') + '/rest/api/2'
        self.authorization = authorization
        context = ssl.create_default_context(cafile=ca_file) if ca_file else ssl.create_default_context()
        self.opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))
        self.requests = 0

    def call(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode('utf-8')
        request = urllib.request.Request(self.base + path, data=data, method=method, headers={
            'Authorization': self.authorization, 'Accept': 'application/json', 'Content-Type': 'application/json'})
        for attempt in range(4):
            try:
                self.requests += 1
                with self.opener.open(request, timeout=120) as response:
                    return json.loads(response.read().decode('utf-8'))
            except urllib.error.HTTPError as error:
                text = error.read().decode('utf-8', 'replace')[:500]
                if error.code in (429, 502, 503, 504) and attempt < 3:
                    time.sleep(int(error.headers.get('Retry-After') or 5 * (attempt + 1)))
                    continue
                if error.code == 401:
                    raise ExportError('Jira refused the sign-in (401). Check the username and password or token.')
                if error.code == 403:
                    raise ExportError('Jira refused access (403). The account may need a CAPTCHA sign-in in the browser first. ' + text)
                if 300 <= error.code < 400:
                    raise ExportError('Jira redirected the request, probably to a sign-in page; credentials were not sent on.')
                raise ExportError(f'Jira answered {error.code} to {path}: {text}')
            except urllib.error.URLError as error:
                if 'CERTIFICATE_VERIFY_FAILED' in str(error.reason):
                    raise ExportError('The Jira certificate could not be verified. Pass the company CA file with --ca-file.')
                if attempt < 3:
                    time.sleep(5 * (attempt + 1))
                    continue
                raise ExportError(f'Could not reach Jira: {error.reason}')
        raise ExportError('Jira did not answer after several tries.')

    def search(self, jql, fields, validate=True):
        issues, start = [], 0
        while True:
            page = self.call('POST', '/search', {'jql': jql, 'startAt': start, 'maxResults': PAGE, 'fields': fields,
                                                 'validateQuery': validate})
            batch = page.get('issues') or []
            issues.extend(batch)
            start += len(batch)
            if not batch or start >= int(page.get('total') or 0):
                return issues, page.get('warningMessages') or []


# ---- Reading Jira values -----------------------------------------------------------------------------------
def values(value):
    """Every text value inside a Jira field value: options, groups, users, CMDB objects or plain values."""
    if value is None:
        return []
    if isinstance(value, list):
        return [text for item in value for text in values(item)]
    if isinstance(value, dict):
        for name in ('value', 'name', 'label', 'objectKey', 'displayName'):
            if value.get(name) not in (None, ''):
                return values(value[name])
        return []
    text = str(value).strip()
    return [text] if text else []


def one(value):
    found = values(value)
    return found[0] if found else None


def number(value):
    if value is None or value == '':
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value) if float(value).is_integer() else value
    try:
        parsed = float(str(value).strip())
    except ValueError:
        return str(value).strip()   # kept as text: the planner reports it as an unreadable time
    return int(parsed) if parsed.is_integer() else parsed


def link_rule(kind):
    """How PI Planner reads a link type by default (app/jira_client.py default_link_rule)."""
    outward = str(kind.get('outward', '')).strip().casefold()
    if str(kind.get('id', '')) == '10600' or str(kind.get('name', '')).casefold() == 'parent-child':
        return 'parent-child'
    if 'finished by' in outward or 'finished by' in str(kind.get('inward', '')).casefold():
        return 'finish-together'
    if outward in ('predecessor', 'depends on'):
        return 'predecessor'
    if outward in ('successor', 'blocks'):
        return 'successor'
    return 'relates'


def relation(rule, direction):
    """What the linked issue is to this one."""
    if rule in ('predecessor', 'successor'):
        flipped = {'predecessor': 'successor', 'successor': 'predecessor'}
        return rule if direction == 'outward' else flipped[rule]
    return rule


def resolve_fields(jira, include_stages):
    """The field id used for each name: the pinned id when Jira still has it, else the only field with that name."""
    listed = jira.call('GET', '/field')
    ids = {str(f.get('id')) for f in listed}
    squash = lambda name: re.sub(r'[^a-z0-9]', '', str(name).casefold())
    wanted = dict(FIELDS, **(STAGE_FIELDS if include_stages else {}))
    found, warnings = {}, []
    for name, (pinned, squashed) in wanted.items():
        if pinned and pinned in ids:
            found[name] = pinned
            continue
        matches = [str(f['id']) for f in listed if squash(f.get('name', '')) == squashed]
        if len(matches) == 1:
            found[name] = matches[0]
        else:
            warnings.append(f'{name}: {"no field" if not matches else str(len(matches)) + " fields"} with this name in Jira; left out.')
    return found, warnings


# ---- Export ------------------------------------------------------------------------------------------------
def story_record(issue, ids, include_stages, in_basket, link_types):
    f = issue.get('fields') or {}
    record = {'key': issue.get('key'), 'inBasket': in_basket,
              'issueType': (f.get('issuetype') or {}).get('name'),
              'status': (f.get('status') or {}).get('name'),
              'statusCategory': ((f.get('status') or {}).get('statusCategory') or {}).get('key'),
              'relatedTeams': values(f.get(ids.get('Related Teams'))),
              'basket': one(f.get(ids.get('Basket'))),
              # Only the labels the planner reads (a Framework story's Java or .NET pool).
              'labels': [label for label in (f.get('labels') or []) if str(label).casefold() in ('java', 'dotnet')],
              'devTime': number(f.get(ids.get('Dev Time'))),
              'testTime': number(f.get(ids.get('Test Time'))),
              'analysisTime': number(f.get(ids.get('Analysis Time'))),
              'uxTime': number(f.get(ids.get('UI UX Time'))),
              'uxRequirement': one(f.get(ids.get('UI UX Requirement'))),
              'analysisLevel': one(f.get(ids.get('Analysis Level'))),
              'parent': None, 'links': []}
    if include_stages:
        for name, field in (('Dev Stage', 'devStage'), ('Analysis Stage', 'analysisStage'), ('Test Stage', 'testStage'), ('UX Stage', 'uxStage')):
            record[field] = one(f.get(ids[name])) if ids.get(name) else None
    parents = set()
    for link in f.get('issuelinks') or []:
        kind = link.get('type') or {}
        direction = 'outward' if link.get('outwardIssue') else 'inward'
        other = link.get(direction + 'Issue') or {}
        other_key = other.get('key')
        if not other_key or not KEY.fullmatch(other_key):
            continue
        rule = link_rule(kind)
        type_id = str(kind.get('id', ''))
        seen = link_types.setdefault(type_id, {'id': type_id, 'name': kind.get('name'), 'outward': kind.get('outward'),
                                               'inward': kind.get('inward'), 'plannerReadsAs': rule, 'count': 0})
        seen['count'] += 1
        if rule == 'parent-child':
            other_type = str(((other.get('fields') or {}).get('issuetype') or {}).get('name', '')).casefold()
            if str(kind.get(direction, '')).strip().casefold() == 'parent' and other_type in PARENT_TYPES:
                parents.add(other_key)
            continue
        # The linked issue's own fields (summary included) are not copied; it is read separately when needed.
        record['links'].append({'key': other_key, 'typeId': type_id, 'type': kind.get('name'), 'direction': direction,
                                'words': kind.get(direction), 'relation': relation(rule, direction)})
    if len(parents) > 1:
        record['parentWarning'] = 'Several parents: ' + ', '.join(sorted(parents))
    record['parent'] = sorted(parents)[0] if parents else None
    return record


def keys_jql(keys):
    return 'key in (' + ','.join(keys) + ')'


def export(jira, jql, basket_label, include_stages, max_linked, log=None):
    log = log or print
    ids, warnings = resolve_fields(jira, include_stages)
    story_fields = ['issuetype', 'status', 'labels', 'issuelinks'] + [ids[n] for n in STORY_FIELDS if n in ids] \
        + ([ids[n] for n in STAGE_FIELDS if n in ids] if include_stages else [])
    link_types, stories, other_types = {}, {}, {}
    log(f'Reading the basket stories: {jql}')
    issues, notes = jira.search(jql, story_fields)
    warnings.extend(notes)
    for issue in issues:
        if str(((issue.get('fields') or {}).get('issuetype') or {}).get('name', '')).casefold() != 'story':
            other_types[issue['key']] = ((issue.get('fields') or {}).get('issuetype') or {}).get('name')
            continue
        stories[issue['key']] = story_record(issue, ids, include_stages, True, link_types)
    log(f'  {len(stories)} stories')
    # Follow dependency links (not "relates") outside the basket, like the planner does.
    follow = lambda record: {l['key'] for l in record['links'] if l['relation'] in ('predecessor', 'successor', 'finish-together')}
    pending = set().union(*[follow(r) for r in stories.values()]) - set(stories) - set(other_types) if stories else set()
    linked = 0
    while pending:
        if linked >= max_linked:
            warnings.append(f'Stopped following links after {max_linked} linked issues; {len(pending)} keys not read.')
            break
        batch = sorted(pending)[:BATCH]
        pending.difference_update(batch)
        found, notes = jira.search(keys_jql(batch), story_fields, validate=False)
        warnings.extend(notes)
        returned = set()
        for issue in found:
            returned.add(issue['key'])
            if str(((issue.get('fields') or {}).get('issuetype') or {}).get('name', '')).casefold() != 'story':
                other_types[issue['key']] = ((issue.get('fields') or {}).get('issuetype') or {}).get('name')
                continue
            record = story_record(issue, ids, include_stages, False, link_types)
            stories[issue['key']] = record
            linked += 1
            pending |= follow(record) - set(stories) - set(other_types)
        for key in set(batch) - returned:
            warnings.append(f'{key}: linked, but Jira did not return it (missing or not permitted).')
            other_types[key] = None
        log(f'  linked stories read so far: {linked}')
    parent_keys = sorted({r['parent'] for r in stories.values() if r['parent']})
    parents = []
    if 'BacklogRank' not in ids:
        warnings.append('BacklogRank field not found; parent ranks are left out.')
    for start in range(0, len(parent_keys), BATCH):
        found, notes = jira.search(keys_jql(parent_keys[start:start + BATCH]), ['issuetype'] + ([ids['BacklogRank']] if 'BacklogRank' in ids else []), validate=False)
        warnings.extend(notes)
        for issue in found:
            f = issue.get('fields') or {}
            rank = f.get(ids['BacklogRank']) if 'BacklogRank' in ids else None
            parents.append({'key': issue['key'], 'issueType': (f.get('issuetype') or {}).get('name'),
                            'backlogRank': number(one(rank)) if isinstance(rank, (dict, list)) else number(rank)})
    log(f'  {len(parents)} parents')
    teams = []
    team_jql = 'issuetype = Team AND Basket = ' + json.dumps(basket_label, ensure_ascii=False)
    found, notes = jira.search(team_jql, [ids[n] for n in ('Related Teams', 'TSRCapacity', 'Basket') if n in ids])
    warnings.extend(notes)
    for issue in found:
        f = issue.get('fields') or {}
        teams.append({'key': issue['key'], 'relatedTeams': values(f.get(ids.get('Related Teams'))),
                      'tsrCapacity': number(f.get(ids.get('TSRCapacity'))), 'basket': one(f.get(ids.get('Basket')))})
    log(f'  {len(teams)} team issues')
    return {'format': FORMAT, 'exportedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
            'jql': jql, 'basketLabel': basket_label, 'includesStages': include_stages, 'fieldIds': ids,
            'counts': {'basketStories': sum(1 for r in stories.values() if r['inBasket']),
                       'linkedStories': sum(1 for r in stories.values() if not r['inBasket']),
                       'linkedNotStories': len(other_types), 'parents': len(parents), 'teams': len(teams),
                       'jiraRequests': jira.requests},
            'linkTypes': sorted(link_types.values(), key=lambda t: -t['count']),
            'notStories': [{'key': k, 'issueType': v} for k, v in sorted(other_types.items())],
            'stories': sorted(stories.values(), key=lambda r: (not r['inBasket'], r['key'])),
            'parents': parents, 'teams': teams, 'warnings': warnings}


def main(argv=None):
    parser = argparse.ArgumentParser(description='Export the input of the PI Planner stage suggestions from Jira (read-only).')
    parser.add_argument('--user', help='Jira username (asks for the password). Leave out when JIRA_TOKEN is set.')
    parser.add_argument('--base-url', default=BASE_URL)
    parser.add_argument('--basket-label', default=BASKET_LABEL, help='The Basket value as Jira shows it.')
    parser.add_argument('--jql', help='Which stories to export. Default: issuetype = Story in the basket.')
    parser.add_argument('--out', help='Output file. Default: stage-plan-input-<basket>.json in this folder.')
    parser.add_argument('--ca-file', help='Company CA certificate (PEM) when Python does not trust Jira’s certificate.')
    parser.add_argument('--include-stages', action='store_true', help='Also export Dev, Analysis, Test and UX Stage.')
    parser.add_argument('--max-linked', type=int, default=5000, help='Most linked stories outside the basket to read.')
    args = parser.parse_args(argv)
    token = os.environ.get('JIRA_TOKEN')
    if token:
        authorization = 'Bearer ' + token.strip()
    else:
        user = args.user or input('Jira username: ').strip()
        password = os.environ.get('JIRA_PASSWORD') or getpass.getpass(f'Jira password for {user}: ')
        authorization = 'Basic ' + base64.b64encode(f'{user}:{password}'.encode('utf-8')).decode('ascii')
    jql = args.jql or 'issuetype = Story AND Basket = ' + json.dumps(args.basket_label, ensure_ascii=False)
    basket = re.match(r'\d+', args.basket_label)
    out = args.out or os.path.join(os.path.dirname(os.path.abspath(__file__)), f'stage-plan-input-{basket.group(0) if basket else "basket"}.json')
    started = time.monotonic()
    try:
        result = export(Jira(args.base_url, authorization, args.ca_file), jql, args.basket_label, args.include_stages, args.max_linked)
    except ExportError as error:
        print('Export failed: ' + str(error), file=sys.stderr)
        return 1
    with open(out, 'w', encoding='utf-8') as handle:
        json.dump(result, handle, ensure_ascii=False, indent=1)
    c = result['counts']
    print(f'Wrote {out}: {c["basketStories"]} basket stories, {c["linkedStories"]} linked stories outside it, '
          f'{c["parents"]} parents, {c["teams"]} team issues, {len(result["warnings"])} warnings, '
          f'{c["jiraRequests"]} Jira requests, {time.monotonic() - started:.0f} s.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
