"""Story revisions: every saved change to a story counts up its revision and records who made it.

The browser sends the revision it last loaded (baseRevision). If someone else has saved the story
since, the edit is refused with HTTP 409 instead of silently replacing their change.
"""
import sqlite3


class StoryChanged(ValueError):
    """The story was saved by someone else after this browser loaded it."""
    status = 409
    code = 'STORY_CHANGED'


def initialize(c):
    # A separate table, so the stories table keeps its two columns for existing inserts.
    # The triggers add a missing row with NOT EXISTS rather than INSERT OR IGNORE: an UPSERT on stories
    # (the Jira import) overrides a trigger's OR IGNORE, so a row that already exists would abort it.
    # Dropping first replaces the OR IGNORE triggers in databases created by earlier versions; one transaction,
    # so no story write happens between the drop and the new trigger.
    ensure = ('INSERT INTO story_revisions(key) SELECT NEW.key '
              'WHERE NOT EXISTS (SELECT 1 FROM story_revisions WHERE key=NEW.key);')
    outer = getattr(c, 'migration_transaction', False)
    begin = '' if outer else 'BEGIN IMMEDIATE;'
    commit = '' if outer else 'COMMIT;'
    c.executescript(f'''
      CREATE TABLE IF NOT EXISTS story_revisions (
        key TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '');
      {begin}
      DROP TRIGGER IF EXISTS story_revision_insert;
      DROP TRIGGER IF EXISTS story_revision_update;
      CREATE TRIGGER story_revision_insert AFTER INSERT ON stories BEGIN
        {ensure}
        UPDATE story_revisions SET revision=revision+1, updated_by=history_name(), updated_at=history_time()
          WHERE key=NEW.key; END;
      CREATE TRIGGER story_revision_update AFTER UPDATE OF data ON stories
        WHEN OLD.data IS NOT NEW.data BEGIN
        {ensure}
        UPDATE story_revisions SET revision=revision+1, updated_by=history_name(), updated_at=history_time()
          WHERE key=NEW.key; END;
      {commit}
    ''')


def all_revisions(c):
    try:
        return {r[0]: r[1] for r in c.execute('SELECT key,revision FROM story_revisions')}
    except sqlite3.OperationalError as error:
        if 'no such table' in str(error): return {}
        raise


def current(c, key):
    try:
        row = c.execute('SELECT revision,updated_by,updated_at FROM story_revisions WHERE key=?', (key,)).fetchone()
    except sqlite3.OperationalError as error:
        if 'no such table' in str(error): return None
        raise
    return (row[0], row[1], row[2]) if row else (0, '', '')


def bump(c, key):
    """Count a change that is stored outside the story record itself, such as its description."""
    try:
        c.execute('INSERT OR IGNORE INTO story_revisions(key) VALUES (?)', (key,))
        c.execute('UPDATE story_revisions SET revision=revision+1, updated_by=history_name(), updated_at=history_time() '
                  'WHERE key=?', (key,))
    except sqlite3.OperationalError as error:
        if 'no such table' not in str(error): raise


def check(c, key, base):
    """Refuse the edit when the story changed after the browser loaded it. No baseRevision: no check."""
    if base is None: return
    if isinstance(base, bool) or not isinstance(base, int):
        raise ValueError('baseRevision must be a whole number.')
    found = current(c, key)
    if found is None or found[0] == base: return
    revision, by, at = found
    who = by or 'Someone'
    when = f' at {at[11:16]} UTC' if len(at) >= 16 else ''
    raise StoryChanged(f'{who} changed {key}{when}, after you opened it. Your edit was not saved. '
                       'The page now shows their change; make your edit again if it still applies.')
