/* Combiner sandbox adapter: collections, team rows and the combine step live in sandbox browser storage, using the same
   rules as combiner_store.py (through combiner-core.js). Excel files and Outlook drafts are made by the live server only. */
(() => {
  const D = window.PIPlannerDemo, Core = window.CombinerCore;
  if (!D || !Core) return;
  const copy = value => JSON.parse(JSON.stringify(value));
  const TEAMS = ['ApiGateway', 'BackOffice', 'Framework', 'MobileApp', 'WebPortal'];
  const STARTER = {
    managerSubject: 'گزارش تجمیعی آنکال / آنسایت - {part}',
    managerBody: 'با سلام و احترام\nلیست تجمیعی آنکال آنسایت واحد {part} - {round} تقدیم حضورتان می‌گردد.\nتعداد کل: {total} نفر\n- آنکال: {count:On call} نفر\n- آنسایت: {count:On site} نفر\nبا تشکر',
    personSubject: '{round}',
    person: { 'On site': 'با سلام و احترام\n{name} عزیز\nخواهشمند است نسبت به حضور در شرکت در تاریخ ذکر شده اقدام فرمایید.\nبا توجه به {round}\nبا تشکر',
      'On call': 'با سلام و احترام\n{name} عزیز\nبا توجه به {round} خواهشمند است در تاریخ ذکر شده در دسترس باشید.\nبا تشکر' } };
  const stamp = () => new Date().toISOString().slice(0, 19) + '+00:00';
  const column = (id, name, type, extra = {}) => ({ id, name, type, options: [], required: false, unique: false, hidden: false, min: null, max: null, default: '', ...extra });
  const sampleCollection = {
    id: 'sample-on-call', owner: D.owner.username.toLowerCase(), title: 'On-call / on-site list (sample)', archived: false,
    description: 'Fictional sample. Fill your team\'s rows, then open Combine to split by group.', created: '2026-10-09T09:00:00+00:00', updated: '2026-10-09T09:00:00+00:00',
    settings: { columns: [column('cfirst', 'First name', 'text', { required: true }), column('clast', 'Last name', 'text'),
      column('cmail', 'Email', 'email', { unique: true }), column('cstat', 'Status', 'dropdown', { options: ['On call', 'On site', 'none'], default: 'none' }),
      column('cbank', 'Groups', 'multi')], teams: ['Framework', 'BackOffice', 'MobileApp'], statusColumn: 'cstat', splitColumn: 'cbank',
      emailColumn: 'cmail', nameColumns: ['cfirst', 'clast'], filterValues: ['On call', 'On site'], colors: { 'On call': '#92D050', 'On site': '#FFD700' },
      managerTo: 'manager@example.test', templates: copy(STARTER) } };
  const sampleRows = [
    ['Framework', 'Alex', 'Morgan', 'alex.morgan@example.test', 'On call', 'North, South'],
    ['Framework', 'Sam', 'Taylor', 'sam.taylor@example.test', 'none', 'North'],
    ['BackOffice', 'Maya', 'Patel', 'maya.patel@example.test', 'On site', 'North'],
    ['BackOffice', 'Jordan', 'Lee', 'jordan.lee@example', 'On call', 'East']]
    .map(([team, first, last, mail, stat, bank], n) => ({ id: n + 1, collection: 'sample-on-call', team, position: n + 1, version: 1,
      cells: { cfirst: first, clast: last, cmail: mail, cstat: stat, cbank: bank }, updated: '2026-10-09T09:00:00+00:00', updated_by: 'Sample' }));
  const fresh = () => ({ counter: 100, team: '', collections: [copy(sampleCollection)], rows: copy(sampleRows), log: [] });
  let state = fresh();
  D.keep('combiner', { save: () => copy(state), load: saved => { state = copy(saved); } });

  class Refused extends Error { constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; } }
  const who = () => {
    const access = D.currentAccess?.(), permissions = access?.permissions;
    const allowed = p => !permissions || permissions.includes(p);
    if (!allowed('screen:combiner')) throw new Refused(403, "Your access doesn't include Combiner. Ask an admin.", { code: 'ACCESS_DENIED' });
    return { username: D.identity.username.toLowerCase(), name: D.identity.displayName || D.identity.username,
      canManage: allowed('manage_combiner'), isAdmin: !permissions || !!access.owner || permissions.includes('manage_access') };
  };
  const canManage = (me, c) => me.isAdmin || (me.canManage && c.owner === me.username);
  const canOpen = (me, c) => me.isAdmin || c.owner === me.username || c.settings.recipients == null || c.settings.recipients.includes(me.username);
  const requireManager = (me, c) => {
    if (!me.canManage && !me.isAdmin) throw new Refused(403, 'Creating and combining collections needs Manage combiner. Ask an admin.', { code: 'ACCESS_DENIED' });
    if (c && !canManage(me, c)) throw new Refused(403, 'Only the author of this collection (or an admin) can change or combine it.', { code: 'ACCESS_DENIED' });
  };
  const find = id => {
    const c = state.collections.find(x => x.id === id);
    if (!c) throw new Refused(404, 'This collection is not available. It may have been archived or the link is wrong.');
    return c;
  };
  const rowsOf = id => state.rows.filter(r => r.collection === id);
  const rowOut = (row, errors) => ({ id: row.id, team: row.team, position: row.position, cells: copy(row.cells), version: row.version,
    updated: row.updated, updatedBy: row.updated_by, errors: errors[row.id] || {} });
  function teamStatus(c) {
    const rows = rowsOf(c.id), errors = Core.validate(c.settings, rows);
    return c.settings.teams.map(team => {
      const mine = rows.filter(r => r.team === team), last = mine.reduce((a, r) => (!a || r.updated > a.updated ? r : a), null);
      return { team, rows: mine.length, invalid: mine.reduce((n, r) => n + Object.keys(errors[r.id]).length, 0), updated: last?.updated || '', updatedBy: last?.updated_by || '' };
    });
  }
  function cleanCells(c, cells, base = {}) {
    const columns = Object.fromEntries(Core.visible(c.settings).map(x => [x.id, x]));
    const out = { ...base };
    for (const [key, value] of Object.entries(cells || {})) if (columns[key]) out[key] = Core.normalize(columns[key], value)[0];
    return out;
  }
  function settingsFrom(body, previous) {
    // The sandbox trusts the page's form for shape and keeps the rules that matter for trying it out.
    if (!String(body.title || '').trim()) throw new Refused(400, 'Title is required.');
    if (!Array.isArray(body.teams) || !body.teams.length) throw new Refused(400, 'Choose at least one team.');
    const columns = (body.columns || []).filter(x => String(x.name || '').trim()).map(x => ({ ...column(x.id || 'c' + (state.counter++).toString(36), x.name.trim(), x.type || 'text'),
      options: x.options || [], required: !!x.required, unique: !!x.unique, min: x.min === '' || x.min == null ? null : Number(x.min), max: x.max === '' || x.max == null ? null : Number(x.max), default: x.default || '' }));
    if (!columns.length) throw new Refused(400, 'Add at least one column.');
    const bad = columns.find(x => x.type === 'dropdown' && !x.options.length);
    if (bad) throw new Refused(400, `Dropdown column "${bad.name}" needs at least one option.`);
    for (const old of previous?.columns || []) if (!columns.some(x => x.id === old.id)) columns.push({ ...old, hidden: true });
    const pick = key => columns.some(x => x.id === body[key] && !x.hidden) ? body[key] : '';
    const recipients = body.recipients === undefined ? previous?.recipients ?? null : body.recipients;
    if (recipients !== null && (!Array.isArray(recipients) || recipients.length > 100 || recipients.some(v => typeof v !== 'string' || !/^[\w.@-]{1,120}$/.test(v.trim())))) throw new Refused(400, 'Use at most 100 company usernames.');
    const templateRows = body.templateRows || [];
    if (!Array.isArray(templateRows) || templateRows.length > (body.workbook?2000:100)) throw new Refused(400, 'The first sheet can have at most 2,000 starter rows.');
    if(columns.filter(c=>!c.hidden).length>40)throw new Refused(400,'The first sheet can have at most 40 columns.');
    return { workbook:copy(body.workbook || null), recipients: recipients === null ? null : [...new Set(recipients.map(v => v.trim().toLowerCase()))], templateRows: copy(templateRows.filter(r => Object.values(r).some(v => String(v).trim()))), columns, teams: body.teams.filter(t => TEAMS.includes(t)), statusColumn: pick('statusColumn'), splitColumn: pick('splitColumn'),
      emailColumn: pick('emailColumn'), nameColumns: (body.nameColumns || []).filter(id => columns.some(x => x.id === id)), filterValues: body.filterValues || [],
      colors: body.colors || {}, managerTo: body.managerTo || '', templates: body.templates || copy(STARTER) };
  }
  const summary = c => ({ id: c.id, owner: c.owner, title: c.title, description: c.description, updated: c.updated, archived: c.archived, teams: teamStatus(c), rowCount: rowsOf(c.id).length });

  function route(method, parts, body) {
    const me = who();
    if (!parts.length && method === 'GET') {
      const open = state.collections.filter(c => !c.archived && canOpen(me,c)).sort((a, b) => b.updated.localeCompare(a.updated)).map(c => ({ ...summary(c), canManage: canManage(me, c) }));
      return [200, { me: { team: state.team, name: me.name, username: me.username, canCreate: me.canManage || me.isAdmin, isAdmin: me.isAdmin }, teams: TEAMS,
        collections: open, archived: state.collections.filter(c => c.archived && (c.owner === me.username || me.isAdmin)).map(summary),
        waiting: open.filter(c => state.team && c.teams.some(t => t.team === state.team)).map(c => c.id), starter: copy(STARTER) }];
    }
    if (parts.length === 1 && parts[0] === 'files' && method === 'GET') {
      // Same file shape as combiner_explorer.py: one file per collection and team.
      const files = state.collections.filter(c => canOpen(me, c) && (!c.archived || canManage(me, c))).flatMap(c => teamStatus(c).map(t => {
        const book = c.workbooks?.[t.team]?.snapshot || c.settings.workbook, order = book?.sheetOrder || [];
        const sheets = order.map(key => book.sheets?.[key]?.name || key).filter(Boolean);
        return { id: `${c.id}/${t.team}`, collection: c.id, name: c.title, description: c.description, team: t.team, owner: c.owner, created: c.created,
          updated: t.updated || c.updated, updatedBy: t.updatedBy, rows: t.rows, invalid: t.invalid, sheets: sheets.length ? sheets : ['Sheet1'],
          saved: !!c.workbooks?.[t.team], archived: !!c.archived, canManage: canManage(me, c), url: `/combiner/${c.id}#team=${encodeURIComponent(t.team)}` };
      })).sort((a, b) => b.updated.localeCompare(a.updated));
      return [200, { me: { team: state.team, username: me.username, isAdmin: me.isAdmin }, teams: TEAMS, files }];
    }
    if (parts[0] === 'me' && method === 'PUT') {
      if (![...TEAMS, 'Other'].includes(body.team)) throw new Refused(400, 'Choose your team from the list, or Other.');
      state.team = body.team; return [200, { team: state.team }];
    }
    if (!parts.length && method === 'POST') {
      requireManager(me);
      const c = { id: 'sandbox-' + (state.counter++).toString(36), owner: me.username, title: body.title.trim(), description: String(body.description || '').trim(),
        settings: settingsFrom(body), created: stamp(), updated: stamp(), archived: false };
      state.collections.push(c); state.log.push({ collection: c.id, at: stamp(), by: me.username, action: 'create', part: '', round: '', rows: 0 });
      const defaults = Object.fromEntries(Core.visible(c.settings).filter(x => x.default).map(x => [x.id,x.default]));
      c.settings.teams.forEach(team => c.settings.templateRows.forEach((cells,n) => state.rows.push({id:state.counter++,collection:c.id,team,position:n+1,version:1,cells:cleanCells(c,cells,defaults),updated:stamp(),updated_by:me.name})));
      return [201, { id: c.id }];
    }
    const c = find(parts[0]), rest = parts.slice(1);
    if (!canOpen(me,c)) throw new Refused(404, 'This collection is not available.');
    if (c.archived && !canManage(me, c)) throw new Refused(404, 'This collection is not available. It may have been archived or the link is wrong.');
    const payload = () => ({ ...copy(c), teams: teamStatus(c), canManage: canManage(me, c) });
    if (!rest.length && method === 'GET') return [200, payload()];
    if (!rest.length && method === 'PUT') {
      requireManager(me, c);
      Object.assign(c, { title: body.title.trim(), description: String(body.description || '').trim(), settings: settingsFrom(body, c.settings), archived: !!body.archived, updated: stamp() });
      state.log.push({ collection: c.id, at: stamp(), by: me.username, action: 'settings', part: '', round: '', rows: 0 });
      return [200, payload()];
    }
    const answer = ids => { const errors = Core.validate(c.settings, rowsOf(c.id)); return { rows: rowsOf(c.id).filter(r => ids.includes(r.id)).map(r => rowOut(r, errors)) }; };
    if (rest[0] === 'teams') {
      const team = rest[1];
      if (!c.settings.teams.includes(team)) throw new Refused(404, `${team || 'This team'} is not part of this collection.`);
      if(rest.length===3 && rest[2]==='workbook') {
        c.workbooks ||= {};
        const columns=Core.visible(c.settings),records=()=>rowsOf(c.id).filter(r=>r.team===team);
        const validation=()=>{const errors=Core.validate(c.settings,rowsOf(c.id)),items=[];records().forEach((row,n)=>Object.entries(errors[row.id]||{}).forEach(([key,message])=>items.push({row:n+2,column:columns.find(col=>col.id===key)?.name||key,message})));return {count:items.length,items:items.slice(0,100)};};
        const revision=()=>JSON.stringify([c.workbooks[team]?.version||0,columns,records().map(r=>[r.id,r.version,r.cells])]);
        if(method==='GET') {
          const saved=c.workbooks[team],current=revision();
          let workbook=copy(saved?.snapshot||c.settings.workbook||window.PlannerSpreadsheet.fromTable(columns,records()));
          const refreshed=!!saved&&saved.rowRevision!==current;
          const projected=window.PlannerSpreadsheet.project(workbook,columns),templateMatches=projected.columns.length===columns.length&&projected.columns.every((col,n)=>col.name===columns[n].name)&&JSON.stringify(projected.rows.map(row=>columns.map(col=>String(row[col.id]??''))))===JSON.stringify(records().map(row=>columns.map(col=>String(row.cells[col.id]??''))));
          if((!saved&&!templateMatches)||refreshed){const sheet=workbook.sheets[workbook.sheetOrder[0]],fresh=window.PlannerSpreadsheet.fromTable(columns,records()).sheets.data.cellData,old=sheet.cellData||{};
            for(const [r,row] of Object.entries(fresh))for(const [n,cell] of Object.entries(row))if(old[r]?.[n]&&String(old[r][n].v??'')===String(cell.v??''))row[n]=old[r][n];
            sheet.cellData=fresh;sheet.rowCount=Math.max(sheet.rowCount,records().length+25);
          }
          return [200,{workbook,revision:current,refreshed,validation:validation()}];
        }
        if(method==='PUT') {
          if(c.archived)throw new Refused(400,'Archived collections are read only.');
          if(body.revision!==revision())throw new Refused(409,'Someone changed this team workbook. Download your workbook before reloading.',{code:'COMBINER_WORKBOOK_CONFLICT'});
          const workbook=body.workbook,projected=window.PlannerSpreadsheet.project(workbook,columns);
          window.PlannerSpreadsheet.validate(workbook);
          if(projected.columns.length!==columns.length||projected.columns.some((col,n)=>col.name!==columns[n].name))throw new Refused(400,'Keep the first sheet headings aligned with the template.');
          if(projected.rows.length>2000)throw new Refused(400,'The first sheet can have at most 2,000 data rows.');
          state.rows=state.rows.filter(r=>!(r.collection===c.id&&r.team===team));
          projected.rows.forEach((cells,n)=>state.rows.push({id:state.counter++,collection:c.id,team,position:n+1,version:1,cells:cleanCells(c,cells),updated:stamp(),updated_by:me.name}));
          c.workbooks[team]={snapshot:copy(workbook),version:(c.workbooks[team]?.version||0)+1};
          const current=revision();c.workbooks[team].rowRevision=current;c.updated=stamp();
          return [200,{revision:current,rows:projected.rows.length,validation:validation()}];
        }
      }
      if (rest.length === 2 && method === 'GET') { const errors = Core.validate(c.settings, rowsOf(c.id)); return [200, { team, rows: rowsOf(c.id).filter(r => r.team === team).map(r => rowOut(r, errors)) }]; }
      if (rest[2] === 'rows' && method === 'POST') {
        const defaults = Object.fromEntries(Core.visible(c.settings).filter(x => x.default).map(x => [x.id, x.default]));
        const top = Math.max(0, ...rowsOf(c.id).filter(r => r.team === team).map(r => r.position)), ids = [];
        (body.rows || []).forEach((raw, n) => {
          const row = { id: state.counter++, collection: c.id, team, position: top + n + 1, version: 1, cells: cleanCells(c, raw.cells, defaults), updated: stamp(), updated_by: me.name };
          state.rows.push(row); ids.push(row.id);
        });
        return [201, answer(ids)];
      }
    }
    if (rest[0] === 'rows' && rest.length === 2) {
      const row = state.rows.find(r => r.collection === c.id && r.id === Number(rest[1]));
      if (!row) throw new Refused(404, 'This row was deleted by someone else. Reload the table.');
      if (method === 'DELETE') { state.rows = state.rows.filter(r => r !== row); return [200, { deleted: row.id }]; }
      if (method === 'PATCH') {
        if (body.version !== row.version) throw new Refused(409, `${row.updated_by || 'Someone'} changed this row while you were editing it.`,
          { code: 'COMBINER_CONFLICT', current: rowOut(row, Core.validate(c.settings, rowsOf(c.id))) });
        Object.assign(row, { cells: cleanCells(c, body.cells, row.cells), version: row.version + 1, updated: stamp(), updated_by: me.name });
        return [200, answer([row.id])];
      }
    }
    if (rest[0] === 'log' && method === 'GET') { requireManager(me, c); return [200, { log: state.log.filter(e => e.collection === c.id).slice().reverse() }]; }
    if (['combine', 'export', 'drafts', 'finish'].includes(rest[0]) && method === 'POST') {
      requireManager(me, c);
      const result = Core.combine(c, rowsOf(c.id), body.filterValues, body.includeInvalid !== false);
      if (rest[0] === 'combine') return [200, result];
      if (rest[0] !== 'finish') throw new Refused(400, 'Excel files and Outlook drafts are made by the live PI Planner server. The sandbox shows the combined preview only.');
      const part = result.parts.find(p => Core.fold(p.name) === Core.fold(body.part));
      if (!part) throw new Refused(404, `There are no rows for "${body.part}" any more. Combine again.`);
      const expected = JSON.stringify((body.rows || []).map(r => [r.id, r.version]).sort()), current = JSON.stringify(part.rows.map(r => [r.id, r.version]).sort());
      if (expected !== current) throw new Refused(409, 'Rows changed since you combined. Combine again, check the files and drafts, then finish.');
      const status = c.settings.columns.find(x => x.id === c.settings.statusColumn);
      for (const r of part.rows) { const row = state.rows.find(x => x.id === r.id); row.cells[status.id] = status.default; row.version++; row.updated = stamp(); row.updated_by = me.username; }
      state.log.push({ collection: c.id, at: stamp(), by: me.username, action: 'finish', part: part.name, round: body.round || '', rows: part.rows.length });
      return [200, { reset: part.rows.length }];
    }
    throw new Refused(404, 'Combiner route not found.');
  }

  D.use(({ method, path, body }) => {
    const match = /^\/api\/combiner(?:\/(.*))?$/.exec(path);
    if (!match) return null;
    try {
      const parsed = typeof body === 'string' ? JSON.parse(body || '{}') : body || {};
      const [status, value] = route(method, (match[1] || '').split('/').filter(Boolean).map(decodeURIComponent), parsed);
      return D.json(value, status);
    } catch (error) {
      if (error instanceof Refused) return D.json({ error: error.message, ...error.extra }, error.status);
      return D.json({ error: error.message }, 400);
    }
  });
})();
