"""Read-only local companion bridge exposing shared PI Planner snapshot data over loopback HTTP.

Strict isolation guarantees:
- Disabled whenever hosting.ACTIVE is True (shared-server mode).
- Refuses Origin and Referer headers and non-loopback peers/hosts; never emits CORS headers.
- Requires Authorization: Bearer <token> checked via hmac.compare_digest (fails closed if unset).
- Reads SQLite shared snapshot tables only (owner=None); never queries private_story_drafts,
  legacy_draft_quarantine, issue_write_state, admin suggestion settings, or Jira sessions.
- Never performs any Jira HTTP call.
"""
from datetime import datetime, timezone
import hmac
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, unquote, urlsplit

import desktop_status
import hosting
from jira_client import ISSUE_KEY_RE
from jira_routes import refreshed_times
import resource_capacity
from team_scope import TEAM_GROUPS, TEAM_LINES, TEAMS, canonical_team
import workspace_store

import org_config
FRESHNESS_HOURS = 24
DEFAULT_BASKET = org_config.default_basket()
CANCELLED = frozenset(('cancelled', 'canceled'))
DEFAULT_LIMIT = 10
MAX_LIMIT = 50
PREFIX = '/api/local-bridge/'

_BASKET_RE = re.compile(r'^\d+$')
_ISSUE_KEY_PATTERN = re.compile(ISSUE_KEY_RE)
_KEY_TOKEN_PATTERN = re.compile(r'(?<![A-Za-z0-9_])' + ISSUE_KEY_RE + r'(?![A-Za-z0-9_-])')
_DEPS_ROUTE = re.compile(r'^/api/local-bridge/stories/([^/]+)/dependencies$')
_REF_FIELDS = (
    ('Predecessor', 'predecessor'),
    ('Successor', 'successor'),
    ('Relates', 'relates'),
    ('Finish Together', 'finish_together'),
)
_REVERSE_RELATION = {
    'predecessor': 'successor',
    'successor': 'predecessor',
    'relates': 'relates',
    'finish_together': 'finish_together',
}
_FORBIDDEN_WIN_GROUPS = frozenset((
    'everyone',
    'users',
    'builtin\\users',
    'authenticated users',
    'nt authority\\authenticated users',
    'anonymous logon',
    'nt authority\\anonymous logon',
))
_FORBIDDEN_WIN_SIDS = frozenset(('S-1-1-0', 'S-1-5-7', 'S-1-5-11', 'S-1-5-32-545'))


def default_token_file(db_path: Path, env=None) -> Path:
    """Path for the local bridge discovery token file under the desktop state folder."""
    environ = os.environ if env is None else env
    state_override = environ.get('PI_PLANNER_DESKTOP_STATE')
    if state_override:
        state_dir = Path(state_override)
    else:
        local_app_data = environ.get('LOCALAPPDATA') or str(Path.home() / 'AppData' / 'Local')
        state_dir = Path(local_app_data) / 'PI Planner 5 Desktop'
    return state_dir / f'bridge-{desktop_status.database_id(db_path)}.json'


def _restrict_windows_win32(path: Path) -> None:
    import ntsecuritycon
    import win32api
    import win32con
    import win32security

    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    try:
        user_sid = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    finally:
        win32api.CloseHandle(token)

    dacl = win32security.ACL()
    dacl.AddAccessAllowedAce(win32security.ACL_REVISION, ntsecuritycon.FILE_ALL_ACCESS, user_sid)
    win32security.SetNamedSecurityInfo(
        str(path),
        win32security.SE_FILE_OBJECT,
        win32security.DACL_SECURITY_INFORMATION | win32security.PROTECTED_DACL_SECURITY_INFORMATION,
        None,
        None,
        dacl,
        None,
    )

    sd = win32security.GetNamedSecurityInfo(
        str(path),
        win32security.SE_FILE_OBJECT,
        win32security.DACL_SECURITY_INFORMATION,
    )
    applied = sd.GetSecurityDescriptorDacl()
    if applied is None or applied.GetAceCount() != 1:
        raise OSError('Failed to enforce owner-only ACL on local bridge token file.')
    if applied.GetAce(0)[2] != user_sid:
        raise OSError('Unexpected ACE left on local bridge token file.')


def _parse_icacls_principals(stdout: str, path: Path) -> list[str]:
    """Extract normalized ACE principal tokens from `icacls <path>` output, ignoring the path and summary line."""
    path_prefix = str(path).casefold()
    principals = []
    for raw_line in (stdout or '').splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        folded = stripped.casefold()
        if folded.startswith('successfully processed ') or folded.startswith('failed processing '):
            continue
        if folded.startswith(path_prefix) and (
            len(stripped) == len(path_prefix) or stripped[len(path_prefix)].isspace()
        ):
            entry = stripped[len(path_prefix):].strip()
            if not entry:
                continue
        else:
            entry = stripped
        principal, sep, _ = entry.partition(':')
        if not sep:
            raise OSError('Could not parse ACL entry for local bridge token file.')
        principals.append(principal.strip().lstrip('*').casefold())
    if not principals:
        raise OSError('Could not parse ACL entries for local bridge token file.')
    return principals


def _restrict_windows_icacls(path: Path) -> None:
    flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    who = subprocess.run(
        ['whoami', '/user', '/fo', 'csv', '/nh'],
        capture_output=True, text=True, check=True, creationflags=flags,
    )
    line = (who.stdout or '').strip().splitlines()[0]
    sid = line.split(',')[-1].strip().strip('"')
    if not re.fullmatch(r'S-1-[0-9-]+', sid):
        raise OSError('Could not determine current Windows user SID.')

    subprocess.run(
        ['icacls', str(path), '/inheritance:r', '/grant:r', f'*{sid}:F'],
        capture_output=True, text=True, check=True, creationflags=flags,
    )
    verify = subprocess.run(
        ['icacls', str(path)],
        capture_output=True, text=True, check=True, creationflags=flags,
    )
    forbidden = _FORBIDDEN_WIN_GROUPS | {s.casefold() for s in _FORBIDDEN_WIN_SIDS}
    for principal in _parse_icacls_principals(verify.stdout, path):
        short_name = principal.rsplit('\\', 1)[-1]
        if principal in forbidden or short_name in forbidden:
            raise OSError('Broad principal ACE remains on local bridge token file.')


def _restrict_owner_only(path: Path) -> None:
    if sys.platform == 'win32':
        try:
            _restrict_windows_win32(path)
        except ImportError:
            _restrict_windows_icacls(path)
    else:
        os.chmod(path, 0o600)


def write_token_file(path: Path, *, port: int, database_id: str, token: str, pid: int) -> Path:
    """Atomically write the bridge connection JSON with owner-only permissions."""
    if not isinstance(token, str) or not token:
        raise ValueError('Bridge token must be a non-empty string.')
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        'port': int(port),
        'databaseId': str(database_id),
        'token': token,
        'pid': int(pid),
    }
    fd, tmp_name = tempfile.mkstemp(prefix='.bridge-', suffix='.tmp', dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        os.close(fd)
        _restrict_owner_only(tmp_path)
        with open(tmp_path, 'w', encoding='utf-8') as handle:
            json.dump(payload, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
    except Exception:
        remove_token_file(tmp_path)
        raise
    return target


def remove_token_file(path: Path | None) -> None:
    """Remove the bridge token file if present."""
    if path is None:
        return
    try:
        Path(path).unlink(missing_ok=True)
    except OSError:
        pass


def _header_present(headers, name: str) -> bool:
    target = name.casefold()
    return any(str(key).casefold() == target for key in headers.keys())


def _header_value(headers, name: str) -> str:
    target = name.casefold()
    for key, value in headers.items():
        if str(key).casefold() == target:
            return str(value)
    return ''


def authorize(handler, expected_token: str) -> tuple[int, dict] | None:
    """Validate local-only, header-hardened bearer auth; return (status, payload) to deny or None."""
    if hosting.ACTIVE:
        return 403, {'error': 'Local bridge is disabled on shared servers.', 'code': 'LOCAL_BRIDGE_DISABLED'}

    peer = (getattr(handler, 'client_address', None) or ('',))[0]
    if peer not in hosting.LOOPBACK:
        return 403, {'error': 'Local bridge accepts loopback requests only.', 'code': 'LOCAL_BRIDGE_FORBIDDEN'}

    headers = getattr(handler, 'headers', None) or {}
    server_obj = getattr(handler, 'server', None)
    server_port = getattr(server_obj, 'server_port', None)
    if server_port is not None:
        host = _header_value(headers, 'Host')
        if not hosting.allowed_host(host, server_port):
            return 403, {'error': 'Invalid local host.', 'code': 'LOCAL_BRIDGE_FORBIDDEN'}

    if _header_present(headers, 'Origin') or _header_present(headers, 'Referer'):
        return 403, {
            'error': 'Browser cross-origin or referred requests are not allowed on the local bridge.',
            'code': 'LOCAL_BRIDGE_ORIGIN_REJECTED',
        }

    if not isinstance(expected_token, str) or not expected_token:
        return 401, {'error': 'Missing or invalid local bridge token.', 'code': 'LOCAL_BRIDGE_UNAUTHORIZED'}

    auth = _header_value(headers, 'Authorization')
    scheme, sep, provided = auth.strip().partition(' ')
    provided = provided.strip()
    if not sep or scheme.lower() != 'bearer' or not provided or any(ch.isspace() for ch in provided):
        return 401, {'error': 'Missing or invalid local bridge token.', 'code': 'LOCAL_BRIDGE_UNAUTHORIZED'}

    if not hmac.compare_digest(provided.encode('utf-8'), expected_token.encode('utf-8')):
        return 401, {'error': 'Missing or invalid local bridge token.', 'code': 'LOCAL_BRIDGE_UNAUTHORIZED'}

    return None


def _parse_timestamp(value) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith('Z'):
        text = text[:-1] + '+00:00'
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    # Naive timestamps (e.g., resource_capacity.importedAt from time.strftime) are local time;
    # explicit-offset ISO timestamps preserve their own offset and convert to UTC.
    return parsed.astimezone(timezone.utc)


def _format_utc(dt: datetime | None) -> str | None:
    return dt.astimezone(timezone.utc).isoformat(timespec='seconds') if dt is not None else None


def _freshness(
    fetched_dt: datetime | None,
    *,
    now: datetime,
    reason_missing: str = 'No saved Jira refresh timestamp found.',
) -> dict:
    if fetched_dt is None:
        return {'fetched_at_utc': None, 'fresh': False, 'stale_reason': reason_missing}
    age_hours = (now - fetched_dt).total_seconds() / 3600.0
    stamp = _format_utc(fetched_dt)
    if age_hours <= FRESHNESS_HOURS:
        return {'fetched_at_utc': stamp, 'fresh': True}
    return {
        'fetched_at_utc': stamp,
        'fresh': False,
        'stale_reason': f'Last refresh was {age_hours:.1f} hours ago (limit {FRESHNESS_HOURS} hours).',
    }


def _number(value) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            num = float(text)
        except ValueError:
            return None
    else:
        return None
    if not math.isfinite(num) or num < 0:
        return None
    return num


def _is_cancelled(story: dict) -> bool:
    return str(story.get('Status') or '').strip().casefold() in CANCELLED


def _split_keys(raw) -> list[str]:
    if not raw:
        return []
    text = '\n'.join(str(x) for x in raw) if isinstance(raw, list) else str(raw)
    seen = []
    seen_set = set()
    for match in _KEY_TOKEN_PATTERN.findall(text):
        key = match.upper()
        if key not in seen_set:
            seen_set.add(key)
            seen.append(key)
    return seen


def _refreshed_map(refreshed: dict) -> dict[tuple[str, str], datetime]:
    out = {}
    for scope, raw_ts in refreshed.items():
        team, sep, basket = str(scope).partition('|')
        if not sep:
            continue
        parsed = _parse_timestamp(raw_ts)
        if parsed is None:
            continue
        key = (canonical_team(team), basket.strip())
        prev = out.get(key)
        if prev is None or parsed > prev:
            out[key] = parsed
    return out


def _latest_timestamp(refreshed: dict, resources: dict) -> datetime | None:
    candidates = [dt for raw in refreshed.values() if (dt := _parse_timestamp(raw)) is not None]
    if candidates:
        return max(candidates)
    for basket_state in resources.values():
        for snap in (basket_state.get('teams') or {}).values():
            dt = _parse_timestamp((snap or {}).get('importedAt'))
            if dt is not None:
                candidates.append(dt)
    return max(candidates) if candidates else None


def _team_basket_timestamp(
    team: str,
    basket: str,
    refreshed_by_scope: dict[tuple[str, str], datetime],
    resources: dict,
) -> datetime | None:
    team_name = canonical_team(team)
    # Prefer the exact Team|Basket Jira refresh timestamp so a newer snapshot metadata timestamp cannot mask staleness.
    exact = refreshed_by_scope.get((team_name, basket))
    if exact is not None:
        return exact
    team_wide = refreshed_by_scope.get((team_name, 'all'))
    if team_wide is not None:
        return team_wide
    snap = ((resources.get(basket) or {}).get('teams') or {}).get(team_name)
    if isinstance(snap, dict):
        snap_dt = _parse_timestamp(snap.get('importedAt'))
        if snap_dt is not None:
            return snap_dt
    return None


def _collect_baskets(stories: list[dict], resources: dict, refreshed: dict) -> tuple[list[str], str]:
    baskets = set()
    for story in stories:
        basket = str(story.get('Basket') or '').strip()
        if _BASKET_RE.fullmatch(basket):
            baskets.add(basket)
    for scope in refreshed:
        _, sep, basket = str(scope).partition('|')
        if sep and _BASKET_RE.fullmatch(basket.strip()):
            baskets.add(basket.strip())
    for basket, state in resources.items():
        if _BASKET_RE.fullmatch(str(basket)) and (state.get('teams') or {}):
            baskets.add(str(basket))

    latest_basket = None
    latest_dt = None
    for scope, raw_ts in refreshed.items():
        _, sep, basket = str(scope).partition('|')
        basket = basket.strip()
        if not sep or not _BASKET_RE.fullmatch(basket):
            continue
        dt = _parse_timestamp(raw_ts)
        if dt is None:
            continue
        if latest_dt is None or dt > latest_dt or (dt == latest_dt and int(basket) > int(latest_basket or '0')):
            latest_dt = dt
            latest_basket = basket

    ordered = sorted(baskets, key=int, reverse=True)
    active = latest_basket or (ordered[0] if ordered else DEFAULT_BASKET)
    return ordered, active


def _story_fields(row: dict) -> dict:
    return {
        'key': str(row.get('Issue Key') or ''),
        'summary': str(row.get('Summary') or ''),
        'team': canonical_team(row.get('Team')),
        'basket': str(row.get('Basket') or ''),
        'status': str(row.get('Status') or ''),
        'dev_stage': str(row.get('Dev Stage') or ''),
        'dev_time': _number(row.get('Dev Time')),
    }


def _story_teams(story: dict) -> set[str]:
    result = set()
    owner = canonical_team(story.get('Team'))
    if owner:
        result.add(owner)
    shared = story.get('Teams')
    if isinstance(shared, list):
        for team in shared:
            name = canonical_team(team)
            if name:
                result.add(name)
    return result


def _status_payload(c, *, version: str, database_id: str, now: datetime) -> tuple[int, dict]:
    stories = workspace_store.load_records(c, 'stories', owner=None)
    deps = workspace_store.load_records(c, 'dependency_stories', owner=None)
    resources = resource_capacity.all_state(c)
    refreshed = refreshed_times(c)
    baskets, active_basket = _collect_baskets(stories, resources, refreshed)
    overall = _freshness(_latest_timestamp(refreshed, resources), now=now)
    return 200, {
        'ok': True,
        'version': version,
        'databaseId': database_id,
        'baskets': baskets,
        'activeBasket': active_basket,
        'teamCount': len(TEAMS),
        'storyCount': len(stories),
        'dependencyCount': len(deps),
        'refreshed': refreshed,
        **overall,
    }


def _teams_payload(c, *, now: datetime) -> tuple[int, dict]:
    stories = workspace_store.load_records(c, 'stories', owner=None)
    resources = resource_capacity.all_state(c)
    refreshed = refreshed_times(c)
    refreshed_by_scope = _refreshed_map(refreshed)
    _, default_active = _collect_baskets(stories, resources, refreshed)

    story_baskets: dict[str, set[str]] = {team: set() for team in TEAMS}
    for story in stories:
        basket = str(story.get('Basket') or '').strip()
        if not _BASKET_RE.fullmatch(basket):
            continue
        for team in _story_teams(story):
            if team in story_baskets:
                story_baskets[team].add(basket)

    items = []
    for team in TEAMS:
        saved = set(story_baskets[team])
        team_refreshes = []
        for (ref_team, ref_basket), dt in refreshed_by_scope.items():
            if ref_team == team and _BASKET_RE.fullmatch(ref_basket):
                saved.add(ref_basket)
                team_refreshes.append((dt, ref_basket))
        for basket, state in resources.items():
            if _BASKET_RE.fullmatch(str(basket)) and team in (state.get('teams') or {}):
                saved.add(str(basket))

        ordered = sorted(saved, key=int, reverse=True)
        if team_refreshes:
            team_refreshes.sort(key=lambda pair: (pair[0], int(pair[1])), reverse=True)
            team_active = team_refreshes[0][1]
        else:
            team_active = ordered[0] if ordered else default_active

        snap = ((resources.get(team_active) or {}).get('teams') or {}).get(team)
        if snap is None:
            for basket in ordered:
                candidate = ((resources.get(basket) or {}).get('teams') or {}).get(team)
                if candidate is not None:
                    snap = candidate
                    break
        capacity_hours = _number(snap.get('tsrCapacity')) if isinstance(snap, dict) else None
        team_fresh = _freshness(
            _team_basket_timestamp(team, team_active, refreshed_by_scope, resources),
            now=now,
        )
        items.append({
            'id': team,
            'name': team,
            'group': TEAM_GROUPS.get(team, 'Development'),
            'line': TEAM_LINES.get(team, 'Other'),
            'baskets_saved': ordered,
            'capacity_hours': capacity_hours,
            'active_basket': team_active,
            'refreshed_at_utc': team_fresh['fetched_at_utc'],
            **team_fresh,
        })

    overall = _freshness(_latest_timestamp(refreshed, resources), now=now)
    return 200, {'teams': items, **overall}


def _capacity_payload(c, query: dict, *, now: datetime) -> tuple[int, dict]:
    requested = (query.get('basket') or query.get('pi_name') or [''])[0].strip()
    if requested and not _BASKET_RE.fullmatch(requested):
        return 400, {'error': 'Basket must be numeric.', 'code': 'INVALID_BASKET'}

    stories = workspace_store.load_records(c, 'stories', owner=None)
    resources = resource_capacity.all_state(c)
    refreshed = refreshed_times(c)
    refreshed_by_scope = _refreshed_map(refreshed)
    _, active_basket = _collect_baskets(stories, resources, refreshed)
    basket = requested or active_basket

    sprint_rows = resource_capacity.effective([], resources)
    sprints_by_team: dict[str, list[dict]] = {}
    for row in sprint_rows:
        if str(row.get('basket') or '') != basket:
            continue
        team = canonical_team(row.get('team'))
        sprints_by_team.setdefault(team, []).append({
            'sprint': row.get('sprint'),
            'technology': row.get('technology'),
            'hours': row.get('hours'),
            'status': row.get('status'),
        })

    stats: dict[str, dict] = {}
    for story in stories:
        if str(story.get('Basket') or '').strip() != basket:
            continue
        if _is_cancelled(story):
            continue
        team = canonical_team(story.get('Team'))
        if not team:
            continue
        bucket = stats.setdefault(team, {'committed': 0.0, 'story_count': 0, 'missing_dev_time': 0})
        bucket['story_count'] += 1
        effort = _number(story.get('Dev Time'))
        if effort is None:
            bucket['missing_dev_time'] += 1
        else:
            bucket['committed'] += effort

    basket_teams = ((resources.get(basket) or {}).get('teams') or {})
    relevant = set(stats) | set(basket_teams) | {
        team for team, ref_basket in refreshed_by_scope if ref_basket == basket
    }
    ordered_teams = [team for team in TEAMS if team in relevant] + sorted(relevant - set(TEAMS))

    teams_out = {}
    timestamped = []
    stale_teams = []
    for team in ordered_teams:
        snap = basket_teams.get(team)
        available = _number(snap.get('tsrCapacity')) if isinstance(snap, dict) else None
        bucket = stats.get(team, {'committed': 0.0, 'story_count': 0, 'missing_dev_time': 0})
        committed = round(bucket['committed'], 4)
        capacity_pct = round((committed / available) * 100.0, 1) if available is not None and available > 0 else None
        team_dt = _team_basket_timestamp(team, basket, refreshed_by_scope, resources)
        team_fresh = _freshness(team_dt, now=now)
        if team_dt is not None:
            timestamped.append(team_dt)
        if not team_fresh['fresh']:
            stale_teams.append((team, team_fresh['stale_reason']))
        teams_out[team] = {
            'available': available,
            'committed': committed,
            'capacity_pct': capacity_pct,
            'story_count': bucket['story_count'],
            'missing_dev_time': bucket['missing_dev_time'],
            'sprints': sprints_by_team.get(team, []),
            **team_fresh,
        }

    if not timestamped:
        overall = _freshness(None, now=now, reason_missing=f'No saved Jira refresh timestamp for basket {basket}.')
    elif stale_teams:
        names = ', '.join(f'{team} ({reason})' for team, reason in stale_teams)
        overall = {
            'fetched_at_utc': _format_utc(max(timestamped)),
            'fresh': False,
            'stale_reason': f'Stale data for: {names}',
        }
    else:
        overall = _freshness(max(timestamped), now=now)

    return 200, {
        'supported': True,
        'pi_name': basket,
        'basket': basket,
        'teams': teams_out,
        **overall,
    }


def _dependencies_payload(c, raw_key: str, *, now: datetime) -> tuple[int, dict]:
    decoded_key = unquote(raw_key)
    if not _ISSUE_KEY_PATTERN.fullmatch(decoded_key):
        return 400, {'error': 'Invalid issue key.', 'code': 'INVALID_ISSUE_KEY'}
    target_key = decoded_key.upper()

    stories = workspace_store.load_records(c, 'stories', owner=None)
    deps = workspace_store.load_records(c, 'dependency_stories', owner=None)
    resources = resource_capacity.all_state(c)
    refreshed = refreshed_times(c)
    refreshed_by_scope = _refreshed_map(refreshed)
    fallback_dt = _latest_timestamp(refreshed, resources)

    by_key: dict[str, dict] = {}
    for row in deps:
        key = str(row.get('Issue Key') or '').upper()
        if key:
            by_key[key] = row
    for row in stories:
        key = str(row.get('Issue Key') or '').upper()
        if key:
            by_key[key] = row

    target = by_key.get(target_key)
    edges: list[tuple[str, str, str]] = []
    seen_edges: set[tuple[str, str, str]] = set()

    def add_edge(other_key: str, relation: str, direction: str) -> None:
        if not other_key or other_key == target_key:
            return
        triple = (other_key, relation, direction)
        if triple not in seen_edges:
            seen_edges.add(triple)
            edges.append(triple)

    if target is not None:
        for field, relation in _REF_FIELDS:
            for linked in _split_keys(target.get(field)):
                add_edge(linked, relation, 'outgoing')

    for other in (*stories, *deps):
        other_key = str(other.get('Issue Key') or '').upper()
        if not other_key or other_key == target_key:
            continue
        for field, relation in _REF_FIELDS:
            if target_key in _split_keys(other.get(field)):
                add_edge(other_key, _REVERSE_RELATION[relation], 'reverse')

    def freshness_for(row: dict | None) -> dict:
        if row is not None:
            dt = _team_basket_timestamp(
                str(row.get('Team') or ''), str(row.get('Basket') or ''), refreshed_by_scope, resources
            )
            if dt is not None:
                return _freshness(dt, now=now)
        return _freshness(fallback_dt, now=now)

    dep_items = []
    for dep_key, relation, direction in edges:
        item = by_key.get(dep_key)
        dep_items.append({
            'key': str(item.get('Issue Key')) if item is not None else dep_key,
            'relation': relation,
            'direction': direction,
            'team': canonical_team(item.get('Team')) if item is not None else '',
            'summary': str(item.get('Summary') or '') if item is not None else '',
            'status': str(item.get('Status') or '') if item is not None else '',
            'dev_stage': str(item.get('Dev Stage') or '') if item is not None else '',
            'basket': str(item.get('Basket') or '') if item is not None else '',
            **freshness_for(item),
        })

    return 200, {
        'story_key': str(target.get('Issue Key')) if target is not None else target_key,
        'found': target is not None,
        'story': _story_fields(target) if target is not None else None,
        'dependencies': dep_items,
        **freshness_for(target),
    }


def _key_sort_tuple(key: str) -> tuple[str, int, str]:
    project, _, number = str(key).partition('-')
    return (project, int(number) if number.isdigit() else 0, str(key))


def _stories_payload(c, query: dict, *, now: datetime) -> tuple[int, dict]:
    text = ' '.join((query.get('q') or [''])[0].split())[:60]
    team_raw = (query.get('team') or [''])[0].strip()
    team_filter = canonical_team(team_raw) if team_raw else ''
    basket_filter = (query.get('basket') or [''])[0].strip()
    if basket_filter and not _BASKET_RE.fullmatch(basket_filter):
        return 400, {'error': 'Basket must be numeric.', 'code': 'INVALID_BASKET'}

    limit_raw = (query.get('limit') or [''])[0].strip()
    if limit_raw:
        try:
            limit = max(1, min(MAX_LIMIT, int(limit_raw)))
        except ValueError:
            return 400, {'error': 'Limit must be an integer between 1 and 50.', 'code': 'INVALID_LIMIT'}
    else:
        limit = DEFAULT_LIMIT

    rows = desktop_status.saved_stories(c)
    resources = resource_capacity.all_state(c)
    refreshed = refreshed_times(c)
    refreshed_by_scope = _refreshed_map(refreshed)
    fallback_dt = _latest_timestamp(refreshed, resources)

    wanted = text.casefold()
    ranked = []
    for row in rows:
        if team_filter and team_filter not in _story_teams(row):
            continue
        if basket_filter and str(row.get('Basket') or '').strip() != basket_filter:
            continue
        key = str(row.get('Issue Key') or '')
        summary = str(row.get('Summary') or '')
        if not wanted:
            rank = 0
        elif key.casefold().startswith(wanted):
            rank = 0
        elif wanted in key.casefold():
            rank = 1
        elif wanted in summary.casefold():
            rank = 2
        else:
            continue
        ranked.append((rank, _key_sort_tuple(key), row))
    ranked.sort(key=lambda item: (item[0], item[1]))

    items = []
    for _, _, row in ranked[:limit]:
        dt = _team_basket_timestamp(
            str(row.get('Team') or ''), str(row.get('Basket') or ''), refreshed_by_scope, resources
        )
        items.append({
            **_story_fields(row),
            'type': str(row.get('Issue Type') or ''),
            **_freshness(dt if dt is not None else fallback_dt, now=now),
        })

    return 200, {'stories': items, **_freshness(fallback_dt, now=now)}


def dispatch(handler, connection, *, version: str, database_id: str) -> tuple[int, dict]:
    """Dispatch an already-authorized GET /api/local-bridge/* request using SQLite only."""
    parts = urlsplit(handler.path)
    path = parts.path
    query = parse_qs(parts.query, keep_blank_values=True)
    now = datetime.now(timezone.utc)

    with connection() as c:
        if path == '/api/local-bridge/status':
            return _status_payload(c, version=version, database_id=database_id, now=now)
        if path == '/api/local-bridge/teams':
            return _teams_payload(c, now=now)
        if path == '/api/local-bridge/capacity':
            return _capacity_payload(c, query, now=now)
        deps_match = _DEPS_ROUTE.fullmatch(path)
        if deps_match:
            return _dependencies_payload(c, deps_match.group(1), now=now)
        if path == '/api/local-bridge/stories':
            return _stories_payload(c, query, now=now)

    return 404, {'error': 'Unknown local bridge endpoint.', 'code': 'LOCAL_BRIDGE_NOT_FOUND'}
