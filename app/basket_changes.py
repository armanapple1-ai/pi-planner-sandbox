"""Isolated Basket Plan Change persistence; never changes Jira/basket membership."""
import base64
import binascii
import json
import re
import uuid
from urllib.parse import parse_qs, urlsplit

PREFIX = '/api/basket-plan-change'

def initialize(c):
    c.executescript('''
    CREATE TABLE IF NOT EXISTS basket_plan_changes (
      basket TEXT NOT NULL, story TEXT NOT NULL, status TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(basket, story));
    CREATE TABLE IF NOT EXISTS basket_plan_emails (
      id TEXT PRIMARY KEY, basket TEXT NOT NULL, story TEXT NOT NULL,
      name TEXT NOT NULL, content BLOB NOT NULL);
    ''')

def identity(basket, story):
    if not isinstance(basket,str) or not re.fullmatch(r'\d+',basket):
        raise ValueError('Select a numbered basket before saving changes.')
    if not isinstance(story,str) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',story):
        raise ValueError('Invalid story key.')

def get(handler, connection):
    parts=urlsplit(handler.path)
    params=parse_qs(parts.query)
    with connection() as c:
        if parts.path == PREFIX+'/email':
            row=c.execute('SELECT name,content FROM basket_plan_emails WHERE id=?',(params.get('id',[''])[0],)).fetchone()
            if not row: return handler.reply(404,{'error':'Email not found.'})
            content=row['content']
            handler.send_response(200)
            handler.send_header('Content-Type','application/octet-stream')
            handler.send_header('Content-Length',str(len(content)))
            handler.end_headers();handler.wfile.write(content)
            return
        if parts.path != PREFIX: return handler.reply(404,{'error':'Not found'})
        basket=params.get('basket',[''])[0];story=params.get('story',[''])[0]
        try: identity(basket,story)
        except ValueError as e: return handler.reply(400,{'error':str(e)})
        row=c.execute('SELECT status,revision FROM basket_plan_changes WHERE basket=? AND story=?',(basket,story)).fetchone()
        desc=c.execute('SELECT description FROM story_descriptions WHERE key=?',(story,)).fetchone()
        attachments=[dict(r) for r in c.execute('SELECT id,name FROM basket_plan_emails WHERE basket=? AND story=? ORDER BY rowid',(basket,story))]
        return handler.reply(200,{'description':desc['description'] if desc else '', 'status':row['status'] if row else '',
                                  'revision':row['revision'] if row else 0,'attachments':attachments})

def save(c, body):
    basket=body.get('basket');story=body.get('story');identity(basket,story)
    source=c.execute('SELECT data FROM stories WHERE key=?',(story,)).fetchone()
    if not source or str(json.loads(source['data']).get('Basket',''))!=basket:
        raise ValueError('Story is no longer in this basket. Refresh the view.')
    description=body.get('description');status=body.get('status')
    if not isinstance(description,str) or len(description)>20000: raise ValueError('Description must be text up to 20,000 characters.')
    if status not in ('','in','out'): raise ValueError('Invalid entry/exit status.')
    row=c.execute('SELECT revision FROM basket_plan_changes WHERE basket=? AND story=?',(basket,story)).fetchone()
    revision=row['revision'] if row else 0
    if body.get('revision')!=revision: raise ValueError('This record changed in another tab. Reopen the view before saving.')
    emails=body.get('attachments',[])
    if not isinstance(emails,list): raise ValueError('Invalid attachments.')
    new=[]
    for email in emails:
        if not isinstance(email,dict): raise ValueError('Invalid attachment.')
        if email.get('id'):
            if not c.execute('SELECT 1 FROM basket_plan_emails WHERE id=? AND basket=? AND story=?',(email['id'],basket,story)).fetchone():
                raise ValueError('Attachment does not belong to this story.')
            continue
        name=email.get('name','')
        if not isinstance(name,str) or len(name)>255 or not name.lower().endswith('.msg') or '/' in name or '\\' in name:
            raise ValueError('Choose an Outlook .msg file.')
        try: content=base64.b64decode(email.get('content',''),validate=True)
        except (ValueError,TypeError,binascii.Error): raise ValueError('Invalid email data.')
        if not 8<=len(content)<=10*1024*1024 or content[:8]!=bytes.fromhex('d0cf11e0a1b11ae1'):
            raise ValueError('Choose a valid .msg file up to 10 MB.')
        new.append((uuid.uuid4().hex,basket,story,name,content))
    c.execute('INSERT INTO basket_plan_changes VALUES (?,?,?,?) ON CONFLICT(basket,story) DO UPDATE SET status=excluded.status,revision=excluded.revision',(basket,story,status,revision+1))
    c.execute('INSERT INTO story_descriptions VALUES (?,?) ON CONFLICT(key) DO UPDATE SET description=excluded.description',(story,description))
    c.executemany('INSERT INTO basket_plan_emails VALUES (?,?,?,?,?)',new)
    # Emails are append-only so a stale client cannot remove a previously saved file.
    return {'revision':revision+1,'attachments':[dict(r) for r in c.execute('SELECT id,name FROM basket_plan_emails WHERE basket=? AND story=? ORDER BY rowid',(basket,story))]}
