"""Centralized white-label organization and catalog configuration."""
import copy
import json
import os
from pathlib import Path

try:
    from frozen_paths import data_file
except ImportError:
    try:
        from .frozen_paths import data_file
    except ImportError:
        def data_file(name):
            return Path(__file__).resolve().parent / name

_DEFAULTS = {
    'orgName': 'PI Planner',
    'orgShortName': 'Northstar',
    'sandboxOnly': True,
    'jiraBaseUrl': 'https://jira.example.com',
    'confluenceBaseUrl': 'https://confluence.example.com',
    'teamPrefix': 'team-',
    'lineOrder': ['Platform', 'Payments', 'Channels', 'Data'],
    'lineColors': {
        'Platform': '#0d9488',
        'Payments': '#2563eb',
        'Channels': '#059669',
        'Data': '#7c3aed',
    },
    'sharedStageTeams': ['BackOffice', 'WebPortal', 'ApiGateway', 'MobileApp'],
    'teamTechSplit': {
        'Framework': {'java': 0.7142857142857143, 'dotnet': 0.2857142857142857},
    },
    'defaultBasket': '2603',
    'defaultBasketLabel': '2603 (ASSET-1001)',
    'secondaryBasket': '2604',
    'secondaryBasketLabel': '2604 (ASSET-1002)',
    'scheduleFile': 'basket_schedule.json',
    'creatable': [['CHG', 'Change'], ['DEV', 'Story']],
    'defaultCustomer': 'ACME',
    'sampleBusinessService': 'Customer Accounts',
    'defaultOwners': ['alex.morgan'],
    'sampleUsers': [
        'alex.morgan',
        'jordan.lee',
        'sam.taylor',
        'maya.patel',
        'liam.chen',
        'nina.brooks',
    ],
    'customFields': {
        'Related Teams': 'customfield_10101',
        'Basket': 'customfield_10102',
        'Business Service': 'customfield_10103',
        'Dev Time': 'customfield_10104',
        'Dev Stage': 'customfield_10105',
        'Analysis Stage': 'customfield_10106',
        'Test Stage': 'customfield_10107',
        'UI UX Requirement': 'customfield_10108',
        'UI UX Time': 'customfield_10109',
        'Analysis Level': 'customfield_10110',
        'Test Time': 'customfield_10111',
        'Root Cause Description': 'customfield_10112',
        'Defected Release': 'customfield_10113',
        'Environment Defected': 'customfield_10114',
        'Severity': 'customfield_10115',
        'Customer': 'customfield_10116',
        'Candidate': 'customfield_10117',
        'ProductionGroup': 'customfield_10118',
        'Acceptance Criteria': 'customfield_10119',
        'UX Stage': 'customfield_10120',
        'TSRCapacity': 'customfield_10121',
        'Capacity': 'customfield_10122',
        'Plannable': 'customfield_10123',
        'BasketTsr': 'customfield_10124',
        'BasketBug': 'customfield_10125',
        'BugResource': 'customfield_10126',
        'BufferResource': 'customfield_10127',
        'BasketBugCapacity': 'customfield_10128',
        'BugCapacity': 'customfield_10129',
        'BufferCapacity': 'customfield_10130',
        'Analysis Time': 'customfield_10131',
        'Sprint': 'customfield_10132',
    },
}

_PUBLIC_KEYS = (
    'orgName',
    'orgShortName',
    'sandboxOnly',
    'jiraBaseUrl',
    'confluenceBaseUrl',
    'teamPrefix',
    'lineOrder',
    'lineColors',
    'sharedStageTeams',
    'defaultBasket',
    'defaultBasketLabel',
    'secondaryBasket',
    'secondaryBasketLabel',
    'creatable',
    'defaultCustomer',
    'sampleBusinessService',
    'sampleUsers',
)

_TRUTHY = {'1', 'true', 'yes'}
_FALSY = {'0', 'false', 'no'}


def config_path() -> Path:
    """Return the active org-config JSON path, respecting PI_PLANNER_ORG_CONFIG."""
    override = os.environ.get('PI_PLANNER_ORG_CONFIG', '').strip()
    if override:
        return Path(override)
    return data_file('org-config.json')


def _parse_bool(value, current: bool) -> bool:
    token = str(value or '').strip().lower()
    if token in _TRUTHY:
        return True
    if token in _FALSY:
        return False
    return current


def load_config(path=None) -> dict:
    """Return a fresh config dict combining defaults, JSON file, and env overrides."""
    cfg = copy.deepcopy(_DEFAULTS)
    target = Path(path) if path is not None else config_path()
    if target.exists():
        loaded = json.loads(target.read_text(encoding='utf-8'))
        if isinstance(loaded, dict):
            for key, value in loaded.items():
                if key == 'customFields' and isinstance(value, dict):
                    cfg['customFields'].update(value)
                else:
                    cfg[key] = copy.deepcopy(value)

    for env_key, cfg_key in (
        ('PI_PLANNER_JIRA_URL', 'jiraBaseUrl'),
        ('PI_PLANNER_CONFLUENCE_URL', 'confluenceBaseUrl'),
    ):
        raw = os.environ.get(env_key, '').strip()
        if raw:
            cfg[cfg_key] = raw.rstrip('/')

    for env_key, cfg_key in (
        ('PI_PLANNER_ORG_NAME', 'orgName'),
        ('PI_PLANNER_TEAM_PREFIX', 'teamPrefix'),
        ('PI_PLANNER_DEFAULT_BASKET', 'defaultBasket'),
        ('PI_PLANNER_DEFAULT_BASKET_LABEL', 'defaultBasketLabel'),
    ):
        raw = os.environ.get(env_key, '').strip()
        if raw:
            cfg[cfg_key] = raw

    if 'PI_PLANNER_SANDBOX_ONLY' in os.environ:
        cfg['sandboxOnly'] = _parse_bool(os.environ['PI_PLANNER_SANDBOX_ONLY'], bool(cfg.get('sandboxOnly', True)))

    cfg['jiraBaseUrl'] = str(cfg.get('jiraBaseUrl') or '').strip().rstrip('/')
    cfg['confluenceBaseUrl'] = str(cfg.get('confluenceBaseUrl') or '').strip().rstrip('/')
    cfg['sandboxOnly'] = bool(cfg.get('sandboxOnly', True))
    return cfg


def public_config(path=None) -> dict:
    """Return a JSON-serializable subset safe to expose to browsers."""
    cfg = load_config(path=path)
    return {key: copy.deepcopy(cfg.get(key)) for key in _PUBLIC_KEYS}


def get(key: str, default=None):
    """Read a top-level key from the active config."""
    return load_config().get(key, default)


def is_sandbox_only() -> bool:
    return bool(load_config().get('sandboxOnly', True))


def jira_base_url() -> str:
    return str(load_config().get('jiraBaseUrl') or '').rstrip('/')


def confluence_base_url() -> str:
    return str(load_config().get('confluenceBaseUrl') or '').rstrip('/')


def team_prefix() -> str:
    return str(load_config().get('teamPrefix') or '')


def line_order() -> tuple[str, ...]:
    return tuple(str(x) for x in (load_config().get('lineOrder') or ()))


def line_colors() -> dict[str, str]:
    raw = load_config().get('lineColors') or {}
    return {str(k): str(v) for k, v in raw.items()}


def shared_stage_teams() -> frozenset[str]:
    return frozenset(str(x) for x in (load_config().get('sharedStageTeams') or ()))


def team_tech_split() -> dict[str, dict[str, float]]:
    raw = load_config().get('teamTechSplit') or {}
    return {
        str(team): {str(tech): float(share) for tech, share in (splits or {}).items()}
        for team, splits in raw.items()
    }


def default_basket() -> str:
    return str(load_config().get('defaultBasket') or '')


def default_basket_label() -> str:
    return str(load_config().get('defaultBasketLabel') or '')


def schedule_file() -> str:
    return str(load_config().get('scheduleFile') or 'basket_schedule.json')


def creatable_types() -> set[tuple[str, str]]:
    pairs = load_config().get('creatable') or ()
    return {(str(pair[0]), str(pair[1])) for pair in pairs if isinstance(pair, (list, tuple)) and len(pair) >= 2}


def default_customer() -> str:
    return str(load_config().get('defaultCustomer') or '')


def default_owners() -> tuple[str, ...]:
    return tuple(str(x) for x in (load_config().get('defaultOwners') or ()))


def sample_users() -> tuple[str, ...]:
    return tuple(str(x) for x in (load_config().get('sampleUsers') or ()))


def custom_fields() -> dict[str, str]:
    raw = load_config().get('customFields') or {}
    return {str(k): str(v) for k, v in raw.items()}


def format_team_name(team: str) -> str:
    """Prefix a team name with team_prefix() if not already prefixed case-insensitively."""
    text = str(team or '').strip()
    if not text:
        return ''
    prefix = team_prefix()
    if prefix and text.casefold().startswith(prefix.casefold()):
        return text
    return f'{prefix}{text}'


def strip_team_prefix(value: str) -> str:
    """Remove a leading team_prefix() case-insensitively when present."""
    text = str(value or '').strip()
    prefix = team_prefix()
    if prefix and text.casefold().startswith(prefix.casefold()):
        return text[len(prefix):]
    return text
