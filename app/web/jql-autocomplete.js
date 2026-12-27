/* Jira-style JQL autocomplete: suggests fields, operators, values and keywords in JQL order
   (field, operator, value, then AND / OR / ORDER BY), narrowing as more is typed. */
(() => {
  'use strict';
  const OPERATORS = ['=', '!=', '~', '!~', '>', '>=', '<', '<=', 'in', 'not in', 'is', 'is not', 'was', 'was not', 'was in', 'was not in', 'changed'];
  const LIST_OPERATORS = new Set(['in', 'not in', 'was in', 'was not in']);
  const EMPTY_OPERATORS = new Set(['is', 'is not']);
  const HISTORY_OPERATORS = new Set(['was', 'was not', 'was in', 'was not in', 'changed']);
  const PREDICATES = ['after', 'before', 'by', 'during', 'on', 'from', 'to'];
  const RESERVED = new Set(['and', 'or', 'not', 'empty', 'null', 'order', 'by', 'asc', 'desc', 'in', 'is', 'was', 'changed']);
  // Functions used without arguments; any other function (ScriptRunner's included) gets the cursor between its brackets.
  const NO_ARGS = /^(currentUser|currentLogin|lastLogin|now|startOf\w+|endOf\w+|openSprints|closedSprints|futureSprints|issueHistory|votedIssues|watchedIssues|releasedVersions|unreleasedVersions|standardIssueTypes|subTaskIssueTypes|myProjects|recentProjects|hasComments|hasAttachments|hasSubtasks|myApproval|myPending)\(\)$/i;
  // ScriptRunner's issueFunction searches, for when Jira's own list can't be read. Most take a quoted JQL subquery.
  const SCRIPTRUNNER = ['addedAfterSprintStart', 'aggregateExpression', 'commented', 'completeInSprint', 'dateCompare', 'epicsOf',
    'expression', 'fileAttached', 'hasLinkType', 'hasLinks', 'inactiveUsers', 'incompleteInSprint', 'issueFieldExactMatch', 'issueFieldMatch',
    'issuePickerField', 'issuesInEpics', 'jiraUserPropertyEquals', 'lastComment', 'lastUpdated', 'linkedIssuesOf', 'linkedIssuesOfAll',
    'linkedIssuesOfAllRecursive', 'linkedIssuesOfRecursive', 'linkedIssuesOfRecursiveLimited', 'nextSprint', 'parentsOf', 'previousSprint',
    'projectMatch', 'componentMatch', 'versionMatch', 'removedAfterSprintStart', 'subtasksOf', 'workLogged']
    .map(name => [name + '("")', 'issuefunction', true]).concat([['hasComments()', 'issuefunction', true], ['hasAttachments()', 'issuefunction', true], ['hasSubtasks()', 'issuefunction', true]]);

  // Used when Jira's own autocomplete data can't be read (offline, sandbox): common system fields and functions.
  const op = {
    text: ['~', '!~', 'is', 'is not'],
    user: ['=', '!=', 'in', 'not in', 'is', 'is not', 'was', 'was in', 'was not', 'was not in', 'changed'],
    date: ['=', '!=', '>', '>=', '<', '<=', 'in', 'not in', 'is', 'is not', 'was', 'was in', 'was not', 'was not in', 'changed'],
    status: ['=', '!=', 'in', 'not in', 'was', 'was in', 'was not', 'was not in', 'changed'],
    ranked: ['=', '!=', '>', '>=', '<', '<=', 'in', 'not in', 'is', 'is not', 'was', 'was in', 'was not', 'was not in', 'changed'],
    list: ['=', '!=', 'in', 'not in', 'is', 'is not'],
    key: ['=', '!=', '>', '>=', '<', '<=', 'in', 'not in'],
    number: ['=', '!=', '>', '>=', '<', '<=', 'in', 'not in', 'is', 'is not'],
    function: ['in', 'not in'],
  };
  const f = (value, type, operators, orderable = true) => ({ value, label: value, types: [type], operators: op[operators], orderable });
  const FALLBACK = {
    fields: [
      f('affectedVersion', 'version', 'ranked'), f('assignee', 'user', 'user'), f('category', 'category', 'list'),
      f('comment', 'text', 'text', false), f('component', 'component', 'list'), f('created', 'date', 'date'),
      f('creator', 'user', 'user'), f('description', 'text', 'text'), f('due', 'date', 'date'), f('duedate', 'date', 'date'),
      f('environment', 'text', 'text'), f('fixVersion', 'version', 'ranked'), f('issue', 'key', 'key'), f('issuekey', 'key', 'key'),
      f('issueFunction', 'issuefunction', 'function', false), f('issuetype', 'issuetype', 'list'), f('key', 'key', 'key'), f('labels', 'label', 'list'), f('lastViewed', 'date', 'date'),
      f('parent', 'key', 'list', false), f('priority', 'priority', 'ranked'), f('project', 'project', 'list'), f('reporter', 'user', 'user'),
      f('resolution', 'resolution', 'ranked'), f('resolutiondate', 'date', 'date'), f('resolved', 'date', 'date'),
      f('sprint', 'sprint', 'list'), f('status', 'status', 'status'), f('statusCategory', 'statuscategory', 'list', false),
      f('summary', 'text', 'text'), f('text', 'text', 'text', false), f('type', 'issuetype', 'list'), f('updated', 'date', 'date'),
      f('voter', 'user', 'list', false), f('votes', 'number', 'number'), f('watcher', 'user', 'list', false), f('watchers', 'number', 'number'),
    ],
    functions: [
      ['currentUser()', 'user'], ['currentLogin()', 'date'], ['lastLogin()', 'date'], ['now()', 'date'],
      ['startOfDay()', 'date'], ['endOfDay()', 'date'], ['startOfWeek()', 'date'], ['endOfWeek()', 'date'],
      ['startOfMonth()', 'date'], ['endOfMonth()', 'date'], ['startOfYear()', 'date'], ['endOfYear()', 'date'],
      ['membersOf("")', 'user', true], ['openSprints()', 'sprint', true], ['closedSprints()', 'sprint', true], ['futureSprints()', 'sprint', true],
      ['issueHistory()', 'key', true], ['linkedIssues("")', 'key', true], ['votedIssues()', 'key', true], ['watchedIssues()', 'key', true],
      ['releasedVersions()', 'version', true], ['unreleasedVersions()', 'version', true],
      ['latestReleasedVersion()', 'version'], ['earliestUnreleasedVersion()', 'version'],
      ['standardIssueTypes()', 'issuetype', true], ['subTaskIssueTypes()', 'issuetype', true], ...SCRIPTRUNNER,
    ].map(([value, type, isList = false]) => ({ value, label: value, types: [type], isList })),
    values: { statuscategory: ['To Do', 'In Progress', 'Done'] },
  };

  function tokenize(text) {
    const tokens = [];
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (/\s/.test(c)) { i++; continue; }
      const start = i;
      if (c === '"' || c === "'") {
        i++;
        while (i < text.length && text[i] !== c) i += text[i] === '\\' ? 2 : 1;
        const closed = i < text.length;
        if (closed) i++;
        tokens.push({ type: 'string', text: text.slice(start, Math.min(i, text.length)), value: text.slice(start + 1, closed ? i - 1 : text.length).replace(/\\(.)/g, '$1'), start, end: Math.min(i, text.length), closed });
      } else if ('(),'.includes(c)) {
        tokens.push({ type: c, text: c, start, end: ++i });
      } else if ('=!~<>'.includes(c)) {
        while (i < text.length && '=!~<>'.includes(text[i])) i++;
        tokens.push({ type: 'op', text: text.slice(start, i), start, end: i });
      } else {
        while (i < text.length && !/[\s(),=!~<>"']/.test(text[i])) i++;
        tokens.push({ type: 'word', text: text.slice(start, i), value: text.slice(start, i), start, end: i });
      }
    }
    return tokens;
  }

  // Skips a function call's bracketed arguments; returns the index of the closing bracket (or the last token).
  function skipCall(tokens, open) {
    let depth = 0;
    for (let k = open; k < tokens.length; k++) {
      if (tokens[k].type === '(') depth++;
      else if (tokens[k].type === ')' && --depth === 0) return k;
    }
    return tokens.length;
  }
  const phraseIsPrefix = phrase => OPERATORS.some(o => o === phrase || o.startsWith(phrase + ' '));
  const extends_ = phrase => OPERATORS.some(o => o.startsWith(phrase + ' '));

  // Walks the complete tokens before the cursor and reports what JQL expects next.
  function analyze(text, cursor = text.length, keepPartial = false) {
    const before = text.slice(0, cursor);
    const tokens = tokenize(before);
    let partial = { text: '', start: cursor };
    const last = tokens[tokens.length - 1];
    if (!keepPartial && last && last.end === cursor && (last.type === 'word' || last.type === 'op' || last.type === 'string' && !last.closed)) {
      partial = { text: last.type === 'string' ? last.value : last.text, start: last.start, quoted: last.type === 'string' };
      tokens.pop();
    }
    const s = { expect: 'field', depth: 0, field: '', operator: '', pending: '', pendingStart: 0, predicate: '', listDepth: 0 };
    for (let k = 0; k < tokens.length && s.expect !== 'invalid'; k++) {
      const t = tokens[k];
      const word = t.type === 'word' ? t.text.toLowerCase() : '';
      const isValue = t.type === 'word' || t.type === 'string' && t.closed;
      const was = s.expect, at = k;
      switch (s.expect) {
        case 'field':
          if (t.type === '(') s.depth++;
          else if (word === 'not') { /* NOT negates the next clause */ }
          else if (word === 'order') s.expect = 'by';
          else if (isValue) { s.field = t.type === 'string' ? t.value : t.text; s.expect = 'operator'; s.pending = ''; }
          else s.expect = 'invalid';
          break;
        case 'operator':
          if (t.type === 'op' && !s.pending) { s.operator = t.text; s.expect = 'value'; }
          else if (t.type === 'word' && phraseIsPrefix(s.pending ? s.pending + ' ' + word : word)) {
            if (!s.pending) s.pendingStart = t.start;
            s.pending = s.pending ? s.pending + ' ' + word : word;
            if (!extends_(s.pending)) { s.operator = s.pending; s.pending = ''; s.expect = 'value'; }
          } else if (s.pending && OPERATORS.includes(s.pending)) { s.operator = s.pending; s.pending = ''; s.expect = 'value'; k--; }
          else s.expect = 'invalid';
          break;
        case 'value': case 'list':
          if (t.type === '(' && s.expect === 'value' && (LIST_OPERATORS.has(s.operator) || s.predicate === 'during')) s.expect = 'list';
          else if (t.type === ')' && s.expect === 'list') s.expect = 'keyword';
          else if (t.type === 'word' && tokens[k + 1]?.type === '(') { k = skipCall(tokens, k + 1); s.expect = k >= tokens.length ? 'invalid' : s.expect === 'list' ? 'listNext' : 'keyword'; }
          else if (isValue) s.expect = s.expect === 'list' ? 'listNext' : 'keyword';
          else s.expect = 'invalid';
          break;
        case 'listNext':
          s.expect = t.type === ',' ? 'list' : t.type === ')' ? 'keyword' : 'invalid';
          break;
        case 'keyword':
          if (word === 'and' || word === 'or') { s.expect = 'field'; s.field = ''; s.operator = ''; s.predicate = ''; }
          else if (t.type === ')' && s.depth > 0) s.depth--;
          else if (word === 'order') s.expect = 'by';
          else if (HISTORY_OPERATORS.has(s.operator) && PREDICATES.includes(word)) { s.predicate = word; s.expect = 'value'; }
          else s.expect = 'invalid';
          break;
        case 'by': s.expect = word === 'by' ? 'orderField' : 'invalid'; break;
        case 'orderField': if (isValue) { s.field = t.type === 'string' ? t.value : t.text; s.expect = 'orderNext'; } else s.expect = 'invalid'; break;
        case 'orderNext': s.expect = t.type === ',' ? 'orderField' : word === 'asc' || word === 'desc' ? 'orderComma' : 'invalid'; break;
        case 'orderComma': s.expect = t.type === ',' ? 'orderField' : 'invalid'; break;
      }
      // What each token is, for colouring the query (highlight below).
      const punct = '(),'.includes(t.type);
      t.kind = s.expect === 'invalid' ? 'error' : punct ? 'punct'
        : was === 'field' ? (word === 'not' || word === 'order' ? 'keyword' : 'field')
        : was === 'operator' ? 'operator'
        : was === 'value' || was === 'list' ? (k > at ? 'function' : /^(empty|null)$/.test(word) ? 'keyword' : 'value')
        : was === 'orderField' ? 'field' : 'keyword';
      for (let j = at + 1; j <= k && j < tokens.length; j++) tokens[j].kind = tokens[j].type === 'string' || tokens[j].type === 'word' ? 'value' : 'punct';
      if (s.expect === 'operator' && was === 'operator' && s.pending) t.kind = 'operator';
    }
    tokens.forEach(t => { if (!t.kind) t.kind = s.expect === 'invalid' ? 'error' : 'plain'; });
    return { ...s, partial, cursor, text, tokens };
  }

  function normalizeData(data) {
    const source = data && Array.isArray(data.fields) && data.fields.length ? data : FALLBACK;
    return { fields: source.fields, functions: source.functions || FALLBACK.functions, values: { ...FALLBACK.values, ...(data?.values || {}) } };
  }
  const unquote = value => String(value || '').replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"');
  function findField(data, name) {
    const wanted = unquote(name).toLowerCase();
    return data.fields.find(row => unquote(row.value).toLowerCase() === wanted || String(row.label || '').toLowerCase() === wanted
      || (row.cfid && String(row.cfid).toLowerCase() === wanted));
  }
  // Values JQL can take without quotes; anything else (spaces, reserved words, symbols) is quoted like Jira does.
  function quote(value) {
    const text = String(value);
    return /^[A-Za-z0-9_.\-]+$/.test(text) && !RESERVED.has(text.toLowerCase()) ? text : '"' + text.replace(/(["\\])/g, '\\$1') + '"';
  }
  // 0: the value starts with what was typed, 1: its label does, 2: a later word of the label does.
  function rank(item, typed) {
    if (!typed) return 0;
    const q = typed.toLowerCase();
    const value = unquote(item.value).toLowerCase(), label = String(item.label || '').toLowerCase();
    if (value.startsWith(q)) return 0;
    if (label.startsWith(q)) return 1;
    if (label.split(/[\s\-_.(]+/).some(part => part.startsWith(q)) || value.split(/[\s\-_.(]+/).some(part => part.startsWith(q))) return 2;
    return -1;
  }
  function filterRank(items, typed, limit = 60) {
    const seen = new Set();
    return items.map((item, index) => ({ item, score: rank(item, typed), index }))
      .filter(row => row.score >= 0 && !seen.has(row.item.insert.toLowerCase()) && seen.add(row.item.insert.toLowerCase()))
      .sort((a, b) => a.score - b.score || a.index - b.index).slice(0, limit).map(row => row.item);
  }
  const keyword = (value, kind = 'Keyword', insert = value) => ({ value, label: value, insert, kind });

  /* What to offer at the cursor. valuesFor(field, typed) returns cached Jira values, or undefined while they
     haven't been fetched yet; the result's `fetch` then names what to fetch. */
  function suggest(text, cursor = text.length, rawData = null, valuesFor = () => undefined) {
    const data = normalizeData(rawData);
    const s = analyze(text, cursor);
    const typed = s.partial.text;
    const from = s.partial.start;
    let to = cursor;
    while (to < text.length && !/[\s(),=!~<>]/.test(text[to])) to++; // replace the whole word under the cursor
    if (s.partial.quoted && text[to] === '"') to++;
    const result = { items: [], from, to, expect: s.expect, field: s.field, fetch: null };
    const field = s.field ? findField(data, s.field) : null;
    const types = new Set(field?.types || []);
    const functions = list => data.functions.filter(fn => (!types.size || (fn.types || []).some(type => types.has(type))) && !!fn.isList === list)
      .map(fn => ({ value: fn.value, label: fn.label || fn.value, insert: fn.value, kind: 'Function' }));
    const fieldValues = () => {
      const key = unquote(s.field).toLowerCase();
      const local = data.values[key] || data.values[String(field?.value || '').toLowerCase()];
      if (local) return local.map(value => ({ value, label: value, insert: quote(value), kind: 'Value' }));
      if (!field && !s.field) return [];
      const remote = valuesFor(unquote(field?.value || s.field), typed);
      if (remote === undefined) { result.fetch = { field: unquote(field?.value || s.field), typed }; return []; }
      return remote.map(row => ({ value: row.value, label: row.label || row.value, insert: quote(row.value), kind: 'Value' }));
    };
    let items = [];
    switch (s.expect) {
      case 'field': {
        const fields = data.fields.filter(row => row.searchable !== false)
          .map(row => ({ value: row.value, label: row.label || row.value, insert: row.value, kind: 'Field' }));
        items = filterRank(fields, typed);
        const extra = [keyword('NOT'), ...(!s.depth && !s.field ? [keyword('ORDER BY', 'Keyword', 'ORDER BY')] : [])].filter(row => rank(row, typed) === 0);
        items = typed ? [...items, ...extra] : [...items.slice(0, 40), ...extra];
        if (!typed) items.push({ value: '(', label: '( group conditions', insert: '(', kind: 'Keyword', noSpace: true });
        if (ISSUE_KEY.test(typed)) items = [...quickSearches(typed.toUpperCase()), ...items];
        break;
      }
      case 'operator': {
        const allowed = field?.operators?.length ? field.operators : OPERATORS;
        // ScriptRunner's issueFunction takes a function straight after "in", without a bracketed list.
        const bracket = o => LIST_OPERATORS.has(o) && unquote(field?.value || s.field).toLowerCase() !== 'issuefunction';
        const phrase = (s.pending ? s.pending + ' ' : '') + typed;
        const opFrom = s.pending ? s.pendingStart : from;
        const ops = allowed.filter(o => o.toLowerCase().startsWith(phrase.toLowerCase()) && (!s.pending || o.includes(' ')))
          .map(o => ({ value: o, label: o, insert: bracket(o) ? o + ' (' : o, kind: 'Operator', from: opFrom, noSpace: bracket(o) }));
        items = ops;
        if (s.pending && OPERATORS.includes(s.pending)) items.push(...valueItems(s.pending));
        break;
      }
      case 'value': items = valueItems(s.operator); break;
      case 'list': items = filterRank([...fieldValues(), ...functions(false)], typed); break;
      case 'listNext': items = [keyword(',', 'Keyword'), keyword(')', 'Keyword')]; break;
      case 'keyword': {
        const words = [keyword('AND'), keyword('OR'), ...(s.depth ? [keyword(')')] : []), ...(s.depth ? [] : [keyword('ORDER BY')]),
          ...(HISTORY_OPERATORS.has(s.operator) && !s.predicate ? PREDICATES.map(p => keyword(p.toUpperCase(), 'Predicate')) : [])];
        items = words.filter(row => rank(row, typed) >= 0);
        break;
      }
      case 'by': items = [keyword('BY')].filter(row => rank(row, typed) === 0); break;
      case 'orderField':
        items = filterRank(data.fields.filter(row => row.orderable).map(row => ({ value: row.value, label: row.label || row.value, insert: row.value, kind: 'Field' })), typed);
        break;
      case 'orderNext': items = [keyword('DESC'), keyword('ASC'), keyword(',')].filter(row => rank(row, typed) >= 0); break;
      case 'orderComma': items = [keyword(',')]; break;
    }
    function valueItems(operator) {
      if (EMPTY_OPERATORS.has(operator)) return [keyword('EMPTY', 'Value'), keyword('NULL', 'Value')].filter(row => rank(row, typed) >= 0);
      if (s.expect === 'value' && LIST_OPERATORS.has(operator) && !s.predicate) {
        return [{ value: '(', label: '( list of values', insert: '(', kind: 'Keyword', noSpace: true }, ...filterRank(functions(true), typed)].filter(row => row.value === '(' ? !typed && unquote(field?.value || s.field).toLowerCase() !== 'issuefunction' : true);
      }
      const values = s.predicate ? s.predicate === 'by' ? filterRank(functions(false).filter(fn => /user/i.test(fn.value)), typed) : [] : fieldValues();
      const extra = HISTORY_OPERATORS.has(operator) ? [keyword('EMPTY', 'Value')] : [];
      return filterRank([...values, ...(s.predicate && s.predicate !== 'by' ? functions(false).filter(fn => /date|day|week|month|year|now|login/i.test(fn.value)) : functions(false)), ...extra], typed);
    }
    result.items = items.map(item => ({ ...item, from: item.from ?? from, to }));
    return result;
  }

  /* The query split into coloured parts, and whether it reads as complete JQL:
     state 'valid' (could run as is), 'invalid' (a mistake; `at` is where), or 'incomplete' (still being typed). */
  function highlight(text) {
    const s = analyze(text, text.length, true);
    // A word still being typed at the end (no space after it yet) isn't a mistake yet: "status = Done a" may become AND.
    const lastToken = s.tokens[s.tokens.length - 1];
    if (lastToken?.kind === 'error' && lastToken.type === 'word' && lastToken.end === text.length
        && s.tokens.filter(t => t.kind === 'error').length === 1) lastToken.kind = 'plain';
    const parts = [];
    let at = 0;
    for (const t of s.tokens) {
      if (t.start > at) parts.push({ text: text.slice(at, t.start), kind: 'space' });
      parts.push({ text: text.slice(t.start, t.end), kind: t.kind });
      at = t.end;
    }
    if (at < text.length) parts.push({ text: text.slice(at), kind: 'space' });
    const error = s.tokens.find(t => t.kind === 'error');
    const state = error ? 'invalid' : !text.trim() ? 'empty'
      : ['keyword', 'orderNext', 'orderComma'].includes(s.expect) && !s.depth && !s.tokens[s.tokens.length - 1]?.text.match(/^(and|or|order|not)$/i) ? 'valid' : 'incomplete';
    return { parts, state, at: error ? error.start : -1, near: error ? error.text : '' };
  }

  const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
  // Typing just an issue key offers ready-made searches around it (ScriptRunner's issueFunction); choosing one runs it.
  function quickSearches(key) {
    const sub = `"key = ${key}"`;
    return [
      ['Linked issues of', `issueFunction in linkedIssuesOfAll(${sub})`],
      ['Subtasks of', `issueFunction in subtasksOf(${sub})`],
      ['Parent of', `issueFunction in parentsOf(${sub})`],
      ['Issues in epic', `issueFunction in issuesInEpics(${sub})`],
      ['Only', `key = ${key}`],
    ].map(([name, jql]) => ({ value: jql, label: `${name} ${key}`, detail: jql, insert: jql, kind: 'Quick search', run: true }));
  }

  // Text after accepting an item, and where the cursor lands.
  function apply(text, item) {
    const tail = text.slice(item.to);
    const end = item.from + item.insert.length;
    if (item.kind === 'Function' && item.insert.endsWith(')') && !NO_ARGS.test(item.insert)) {
      // Cursor goes between the brackets (or the quotes) so the argument can be typed straight away.
      return { value: text.slice(0, item.from) + item.insert + tail, cursor: end - (item.insert.endsWith('"")') ? 2 : 1) };
    }
    if (item.noSpace) return { value: text.slice(0, item.from) + item.insert + tail, cursor: end };
    const spaced = /^\s/.test(tail);
    return { value: text.slice(0, item.from) + item.insert + (spaced ? '' : ' ') + tail, cursor: end + 1 };
  }

  const api = { tokenize, analyze, suggest, apply, highlight, quote, FALLBACK, OPERATORS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window === 'undefined') return;

  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const attached = new WeakSet();
  let idCount = 0;

  // Pixel position of the cursor inside a textarea, measured with a hidden copy of it.
  function caretPoint(field) {
    const mirror = document.createElement('div');
    const style = getComputedStyle(field);
    for (const name of ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize', 'wordSpacing', 'textIndent']) mirror.style[name] = style[name];
    Object.assign(mirror.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', top: '0', left: '-9999px' });
    mirror.textContent = field.value.slice(0, field.selectionStart);
    const mark = document.createElement('span');
    mark.textContent = '\u200b';
    mirror.append(mark);
    document.body.append(mirror);
    const point = { left: mark.offsetLeft - field.scrollLeft, top: mark.offsetTop - field.scrollTop + (parseFloat(style.lineHeight) || mark.offsetHeight) };
    mirror.remove();
    return point;
  }

  /* Adds suggestions to a JQL textarea. options.loadData() resolves to Jira's fields and functions;
     options.loadValues(field, typed) resolves to [{value, label}] from Jira. */
  function attach(field, options = {}) {
    if (!field || attached.has(field)) return;
    attached.add(field);
    const wrap = document.createElement('div');
    wrap.className = 'jql-ac';
    field.replaceWith(wrap);
    wrap.append(field);
    const list = document.createElement('ul');
    const listId = 'jql-ac-list-' + ++idCount;
    list.id = listId;
    list.className = 'jql-ac-list';
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    wrap.append(list);
    field.setAttribute('role', 'combobox');
    field.setAttribute('aria-autocomplete', 'list');
    field.setAttribute('aria-controls', listId);
    field.setAttribute('aria-expanded', 'false');
    let data = options.data || null;
    let shown = [], active = 0, timer = 0, closedAt = -1;
    const values = options.valueCache || new Map();
    const cacheKey = (name, typed) => name.toLowerCase() + '\u0000' + typed.toLowerCase();
    // options.highlight: colour fields, operators, values and keywords (a copy of the text drawn under the textarea).
    // options.onState(highlight result): told whether the query reads as valid after each change.
    let mirror = null;
    if (options.highlight) {
      mirror = document.createElement('pre');
      mirror.className = 'jql-ac-mirror';
      mirror.setAttribute('aria-hidden', 'true');
      const background = getComputedStyle(field).backgroundColor;
      wrap.classList.add('jql-ac-colored');
      wrap.style.setProperty('--jql-ac-bg', background);
      wrap.insertBefore(mirror, field);
    }
    function paint() {
      if (options.autoGrow) { field.style.height = 'auto'; field.style.height = Math.min(field.scrollHeight + 2, options.autoGrow) + 'px'; }
      const result = highlight(field.value);
      if (mirror) {
        const style = getComputedStyle(field);
        for (const name of ['boxSizing', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'wordSpacing', 'tabSize', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRadius']) mirror.style[name] = style[name];
        Object.assign(mirror.style, { left: field.offsetLeft + 'px', top: field.offsetTop + 'px', width: field.offsetWidth + 'px', height: field.offsetHeight + 'px' });
        mirror.innerHTML = result.parts.map(part => `<span class="jql-k-${part.kind}">${escapeHTML(part.text)}</span>`).join('') + '\n';
        mirror.scrollTop = field.scrollTop;
      }
      options.onState?.(result);
    }
    Promise.resolve(data || options.loadData?.()).then(loaded => { if (loaded) { data = loaded; if (document.activeElement === field) update(); } }).catch(() => {});

    function close() {
      list.hidden = true; shown = [];
      field.setAttribute('aria-expanded', 'false');
      field.removeAttribute('aria-activedescendant');
    }
    function render() {
      if (!shown.length) { close(); return; }
      list.innerHTML = shown.map((item, index) => {
        const typed = item.typed || '';
        const label = String(item.label);
        const hit = typed && label.toLowerCase().startsWith(typed.toLowerCase()) ? `<b>${escapeHTML(label.slice(0, typed.length))}</b>${escapeHTML(label.slice(typed.length))}` : escapeHTML(label);
        return `<li id="${listId}-${index}" role="option" class="${index === active ? 'is-active' : ''}" aria-selected="${index === active}" data-index="${index}"><span class="jql-ac-label" dir="auto">${hit}${item.detail ? `<em>${escapeHTML(item.detail)}</em>` : ''}</span><small>${escapeHTML(item.kind)}</small></li>`;
      }).join('');
      list.hidden = false;
      field.setAttribute('aria-expanded', 'true');
      field.setAttribute('aria-activedescendant', `${listId}-${active}`);
      const point = caretPoint(field);
      const width = Math.min(shown.some(item => item.detail) ? 460 : 320, wrap.clientWidth);
      list.style.left = Math.max(0, Math.min(field.offsetLeft + point.left, wrap.clientWidth - width)) + 'px';
      list.style.top = field.offsetTop + Math.min(point.top + 4, field.offsetHeight) + 'px';
      list.style.width = width + 'px';
      list.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
    }
    function update() {
      if (field.selectionStart !== field.selectionEnd) { close(); return; }
      const result = suggest(field.value, field.selectionStart, data, (name, typed) => values.get(cacheKey(name, typed)));
      if (result.fetch && options.loadValues) {
        const { field: name, typed } = result.fetch;
        clearTimeout(timer);
        timer = setTimeout(() => {
          const key = cacheKey(name, typed);
          if (values.has(key)) return;
          values.set(key, undefined);
          Promise.resolve(options.loadValues(name, typed)).then(rows => rows || []).catch(() => []).then(rows => {
            values.set(key, rows);
            if (document.activeElement === field) update();
          });
        }, 160);
      }
      const typed = field.value.slice(result.from, field.selectionStart).replace(/^"/, '');
      shown = result.items.slice(0, 50).map(item => ({ ...item, typed: field.value.slice(item.from, field.selectionStart).replace(/^"/, '') || typed }));
      // A suggestion identical to what is already typed adds nothing, unless other choices remain.
      if (shown.length === 1 && shown[0].insert.toLowerCase() === field.value.slice(shown[0].from, shown[0].to).toLowerCase()) shown = [];
      active = 0;
      if (closedAt === field.selectionStart) shown = [];
      render();
    }
    function accept(index) {
      const item = shown[index];
      if (!item) return;
      const next = apply(field.value, item);
      field.value = next.value;
      field.setSelectionRange(next.cursor, next.cursor);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.focus();
      if (item.run) { close(); options.onEnter?.(); }
    }
    field.addEventListener('input', () => { closedAt = -1; paint(); update(); });
    field.addEventListener('scroll', () => { if (mirror) mirror.scrollTop = field.scrollTop; });
    requestAnimationFrame(paint);
    field.addEventListener('focus', update);
    field.addEventListener('click', update);
    field.addEventListener('keyup', event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) update(); });
    field.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== field) close(); }, 120));
    field.addEventListener('keydown', event => {
      if (event.key === ' ' && event.ctrlKey) { event.preventDefault(); closedAt = -1; update(); return; }
      // Like Jira: Enter runs the search when no suggestion list is open (Shift+Enter adds a new line).
      if (list.hidden) { if (event.key === 'Enter' && !event.shiftKey && options.onEnter) { event.preventDefault(); options.onEnter(); } return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        active = (active + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
        render();
      } else if ((event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey) || event.key === 'Tab' && !event.shiftKey) {
        event.preventDefault();
        accept(active);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closedAt = field.selectionStart;
        close();
      }
    });
    list.addEventListener('mousedown', event => event.preventDefault());
    list.addEventListener('click', event => { const row = event.target.closest('[data-index]'); if (row) accept(Number(row.dataset.index)); });
  }

  window.PIPlannerJqlAutocomplete = { ...api, attach };
})();
