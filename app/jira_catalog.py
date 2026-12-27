"""Jira's field catalog and the custom field ids configured in org-config.json.

jira_field_catalog.json stores the bundled /rest/api/2/field entries (id, name and schema of every
field; Jira's search flags and clause names left out). The app still reads Jira's live list once per
sign-in: a pinned id is used whenever Jira still has that field, and anything else, including fields
created later, is found in the live list by name. A pinned field Jira no longer has falls back to its
name too, so a Jira change never leaves the app pointing at a field that is gone.
"""
from functools import lru_cache
import json
from pathlib import Path
import org_config

CATALOG_PATH = Path(__file__).with_name('jira_field_catalog.json')
# The app's name for a field -> its configured id in Jira. Pinning settles duplicate or varied field names.
PINNED = org_config.custom_fields()


@lru_cache(maxsize=1)
def _catalog():
    return tuple(json.loads(CATALOG_PATH.read_text(encoding='utf-8')))


def catalog():
    """Bundled Jira field catalog entries: [{'id', 'name', 'custom', 'schema'}]."""
    return [dict(field) for field in _catalog()]


def resolve(fields, label, matches):
    """Id of the field `label` names in Jira's live `fields`: the pinned id when Jira still has it,
    else the only field whose name `matches`, else '' (missing, or two candidates: chosen in Settings)."""
    pinned = PINNED.get(label)
    if pinned and any(str(f.get('id')) == pinned for f in fields or []): return pinned
    found = [str(f['id']) for f in fields or [] if 'id' in f and matches(str(f.get('name', '')))]
    return found[0] if len(found) == 1 else ''
