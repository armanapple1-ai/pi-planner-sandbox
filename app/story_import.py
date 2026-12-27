"""Import new/shared local source records; edit saved Jira issues through personal drafts.

Only the caller's existing pending edits cause a row to be kept. Other accounts'
drafts are never inspected or replaced. Jira-owned structural metadata requires
a Jira refresh; a file cannot replace it or change a saved issue's source identity.
"""
import json

LISTED = 10


def pending(row):
    return bool(row.get('Local Dev Stage') or row.get('Jira Values'))


def merged(existing, incoming, headers, fields):
    """The saved story with only the file's columns replaced."""
    result = dict(existing)
    present = set(headers)
    for field in fields:
        if field != 'Issue Key' and field in present: result[field] = incoming[field]
    if 'Labels' in present: result['Labels'] = incoming.get('Labels', [])
    if 'Basket' in present or 'Dev Stage' in present: result['Basket'] = incoming.get('Basket', '')
    # Optional fields that validate() copies only when the file has them.
    for field, value in incoming.items():
        if field not in fields and field not in ('Labels', 'Basket'): result[field] = value
    return result


def merge(c, rows, headers, fields, validate, owner):
    added = updated = unchanged = 0
    kept = []
    drafted = 0
    for row in rows:
        key = row['Issue Key']
        found = c.execute('SELECT data FROM stories WHERE key=?', (key,)).fetchone()
        if not found:
            c.execute('INSERT INTO stories VALUES (?,?)', (key, json.dumps(row)))
            added += 1
            continue
        existing = json.loads(found[0])
        candidate = merged(existing, row, headers, fields)
        if existing.get('Source')=='Jira' and 'Basket' not in headers:
            candidate['Basket']=existing.get('Basket','')
        # Checked as a whole (for example Dev Stage against Basket), but stored as merged, so fields
        # the import does not know about, such as Jira's Customer, are kept.
        try: validate(dict(candidate))
        except ValueError as error: raise ValueError(f'{key}: {error}') from None
        if existing.get('Source') == 'Jira':
            from private_drafts import read, stage, save, STAGES
            from jira_fields import EDITABLE, save_edit, comparable, current
            personal = read(c, owner, key)
            if pending(personal):
                kept.append(key)
                continue
            editable = set(EDITABLE) | set(STAGES) | {'Assignee ID', 'Planning Locked'}
            structural = [label for label in set(existing) | set(candidate)
                          if label not in editable and existing.get(label) != candidate.get(label)]
            if structural:
                raise ValueError(f'{key}: refresh Jira to change shared metadata ({", ".join(sorted(structural))}). File edits of Jira stories create personal drafts only.')
            changed = False
            if 'Dev Stage' in headers and candidate.get('Dev Stage','') != existing.get('Dev Stage',''):
                stage(c,owner,{'key':key,'stage':candidate.get('Dev Stage','')},validate)
                changed = True
            for label in EDITABLE:
                if label not in headers: continue
                now = read(c,owner,key)
                if comparable(label,current(now,label)) == comparable(label,current(candidate,label)): continue
                save_edit(c,{'key':key,'field':label,'value':current(candidate,label)},validate,owner)
                changed = True
            if 'Planning Locked' in headers:
                value = candidate.get('Planning Locked')
                if isinstance(value,str) and value.casefold() in ('true','false'): value=value.casefold()=='true'
                if not isinstance(value,bool): raise ValueError(f'{key}: Planning Locked must be true or false.')
                now=read(c,owner,key)
                if now.get('Planning Locked',False)!=value:
                    now['Planning Locked']=value;save(c,owner,now);changed=True
            if changed: drafted+=1
            else: unchanged+=1
            continue
        if candidate == existing:
            unchanged += 1
        elif pending(existing):
            kept.append(key)
        else:
            c.execute('UPDATE stories SET data=? WHERE key=?', (json.dumps(candidate), key))
            updated += 1
    message = f'Imported the file: {added} added, {updated} shared updates, {drafted} personal drafts, {unchanged} unchanged. Jira has not changed.'
    if kept:
        names = ', '.join(kept[:LISTED]) + (f' and {len(kept) - LISTED} more' if len(kept) > LISTED else '')
        noun = 'story has' if len(kept) == 1 else 'stories have'
        message += (f' {len(kept)} {noun} unpublished changes and {"was" if len(kept) == 1 else "were"} kept as '
                    f'{"it was" if len(kept) == 1 else "they were"}: {names}. Apply or cancel those changes, then import again.')
    return {'message': message, 'added': added, 'updated': updated, 'drafted': drafted, 'unchanged': unchanged, 'kept': kept}
