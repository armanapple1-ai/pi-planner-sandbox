// Community share form: a dialog to write or edit a post. Picking a kind fills its section headings;
// a light toolbar helps with code blocks; drafts are kept in this browser until the post is saved.
(function (root) {
  const TEMPLATES = {
    problem: ['Symptom', 'Cause', 'Solution', 'Other terms'],
    lesson: ['Context', 'What happened', "What we'd do again or differently"],
    howto: ['Goal', 'Steps', 'Notes'],
    question: ['Question', 'What I tried'],
  };
  const KINDS = [['problem', '🛠 Problem & solution'], ['lesson', '💡 Lesson learned'], ['howto', '📘 How-to'], ['question', '❓ Question']];
  const LANGUAGES = ['', 'sql', 'java', 'javascript', 'typescript', 'csharp', 'python', 'go', 'kotlin', 'bash', 'powershell',
    'yaml', 'json', 'xml', 'html', 'css', 'dockerfile', 'diff', 'properties', 'log'];
  const HINTS = { Symptom: 'What did you see? Error messages, when it happens…', Cause: 'Why did it happen? (optional)',
    Solution: 'What fixed it? Paste code with { } Code.', 'Other terms': 'Words people might search for: error codes, synonyms…',
    Context: 'What were you working on?', 'What happened': 'What went well or badly?', Goal: 'What does this help someone do?',
    Steps: 'The steps, one per line', Question: 'What do you need help with?', 'What I tried': 'What have you tried so far? (optional)' };

  // ---------------------------------------------------------------- pure helpers (tested in Node)
  function applyKind(sections, kind) {
    const template = TEMPLATES[kind] || [];
    const kept = sections.filter(s => s.body.trim() && !template.includes(s.heading));
    return kept.concat(template.map(heading => ({ heading, body: (sections.find(s => s.heading === heading) || {}).body || '' })));
  }
  const draftKey = number => 'community-draft:' + (number || 'new');

  function wrapText(text, start, end, before, after, placeholder) {
    const chosen = text.slice(start, end) || placeholder;
    return { text: text.slice(0, start) + before + chosen + after + text.slice(end),
      start: start + before.length, end: start + before.length + chosen.length };
  }

  function codeBlock(text, start, end, lang) {
    const chosen = text.slice(start, end) || 'paste code here';
    const lead = start > 0 && text[start - 1] !== '\n' ? '\n' : '';
    const opening = `${lead}\`\`\`${lang || ''}\n`;
    return { text: text.slice(0, start) + opening + chosen + '\n```\n' + text.slice(end),
      start: start + opening.length, end: start + opening.length + chosen.length };
  }

  function listLines(text, start, end) {
    const from = text.lastIndexOf('\n', start - 1) + 1;
    const block = text.slice(from, end).split('\n').map(line => line.startsWith('- ') ? line : '- ' + line).join('\n');
    return { text: text.slice(0, from) + block + text.slice(end), start: from, end: from + block.length };
  }

  const normalizeTag = value => String(value || '').trim().replace(/^#+/, '').trim().replace(/\s+/g, '-').toLowerCase().slice(0, 40);
  const normalizeKey = value => { const key = String(value || '').trim().toUpperCase(); return /^[A-Z][A-Z0-9]+-\d+$/.test(key) ? key : ''; };
  const cleanSections = sections => sections.map(s => ({ heading: s.heading.trim(), body: s.body })).filter(s => s.heading && s.body.trim());

  // ---------------------------------------------------------------- browser only
  const storage = () => { try { return root.localStorage; } catch (_) { return null; } };
  const R = () => root.CommunityRender;
  const esc = s => R().escape(s);

  function toolbar(textarea, host) {
    host.innerHTML = '<span class="cm-tb" role="toolbar" aria-label="Formatting">' +
      '<button type="button" data-tb="bold" title="Bold" aria-label="Bold"><b>B</b></button>' +
      '<button type="button" data-tb="italic" title="Italic" aria-label="Italic"><i>I</i></button>' +
      '<button type="button" data-tb="code" title="Inline code" aria-label="Inline code">`</button>' +
      '<button type="button" data-tb="block" title="Code block">{ } Code</button>' +
      `<select data-tb-lang aria-label="Code language">${LANGUAGES.map(l => `<option value="${l}">${l ? R().codeLabel(l) : 'Auto'}</option>`).join('')}</select>` +
      '<button type="button" data-tb="list" title="List" aria-label="List">•</button>' +
      '<button type="button" data-tb="link" title="Link" aria-label="Link">🔗</button></span>';
    host.addEventListener('click', event => {
      const button = event.target.closest('[data-tb]');
      if (!button) return;
      const { value, selectionStart: s, selectionEnd: e } = textarea;
      const lang = host.querySelector('[data-tb-lang]').value;
      const result = { bold: () => wrapText(value, s, e, '**', '**', 'bold text'), italic: () => wrapText(value, s, e, '*', '*', 'text'),
        code: () => wrapText(value, s, e, '`', '`', 'code'), block: () => codeBlock(value, s, e, lang),
        list: () => listLines(value, s, e), link: () => wrapText(value, s, e, '[', '](https://)', 'link text') }[button.dataset.tb]();
      textarea.value = result.text;
      textarea.focus();
      textarea.setSelectionRange(result.start, result.end);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function chipInput(holder, values, normalize, placeholder) {
    const list = [...values];
    const paint = () => {
      holder.innerHTML = list.map((v, i) => `<span class="cm-chip">${esc(v)}<button type="button" data-remove="${i}" aria-label="Remove ${esc(v)}">✕</button></span>`).join('') +
        `<input placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}">`;
    };
    const add = text => {
      const value = normalize(text);
      if (value && !list.includes(value)) list.push(value);
      paint(); holder.querySelector('input').focus();
      holder.dispatchEvent(new Event('input', { bubbles: true }));
    };
    holder.addEventListener('keydown', event => {
      const input = event.target.closest('input');
      if (!input) return;
      if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); if (input.value.trim()) add(input.value); }
      else if (event.key === 'Backspace' && !input.value && list.length) { list.pop(); paint(); holder.querySelector('input').focus(); }
    });
    holder.addEventListener('focusout', event => { const input = event.target.closest('input'); if (input && input.value.trim()) add(input.value); });
    holder.addEventListener('click', event => {
      const remove = event.target.closest('[data-remove]');
      if (remove) { list.splice(Number(remove.dataset.remove), 1); paint(); holder.dispatchEvent(new Event('input', { bubbles: true })); }
      else holder.querySelector('input').focus();
    });
    paint();
    return { values: () => { const input = holder.querySelector('input'); if (input.value.trim()) add(input.value); return [...list]; } };
  }

  function open({ post = null, prefill = {}, me, areas, api }) {
    return new Promise(resolve => {
      const key = draftKey(post && post.number);
      let draft = null;
      try { draft = JSON.parse(storage()?.getItem(key) || 'null'); } catch (_) { draft = null; }
      if (draft && post && draft.baseVersion !== post.version) draft = null;
      const start = draft || (post ? { kind: post.kind, title: post.title, sections: post.sections, areaId: post.area.id,
        businessService: post.businessService, tags: post.tags, jiraKeys: post.jiraKeys } :
        { kind: prefill.kind || 'problem', title: prefill.title || '', sections: applyKind([], prefill.kind || 'problem'),
          areaId: null, businessService: '', tags: [], jiraKeys: prefill.jiraKeys || [] });
      let kind = start.kind, sections = start.sections.map(s => ({ ...s }));
      const usable = areas.filter(a => !a.archived || (post && a.id === post.area.id));

      const el = document.createElement('dialog');
      el.className = 'cm-dialog cm-form';
      el.innerHTML = `<form method="dialog" novalidate><div class="cm-dialog-head"><h2>${post ? 'Edit ' + esc(post.number) : 'Share an experience'}</h2>` +
        '<button type="button" data-close aria-label="Close">✕</button></div><div class="cm-dialog-body">' +
        (draft ? '<p class="cm-draft-note">Your unsaved draft was restored. <button type="button" class="cm-ghost" data-discard>Discard draft</button></p>' : '') +
        `<div class="cm-author">${R().avatar(me.name)}<div><b dir="auto">${esc(me.name)}</b><small>${esc(me.team)}</small></div></div>` +
        `<div class="cm-kinds" role="radiogroup" aria-label="Kind of post">${KINDS.map(([k, label]) =>
          `<button type="button" role="radio" data-kind="${k}" aria-checked="${k === kind}">${label}</button>`).join('')}</div>` +
        `<input class="cm-title-in" name="title" maxlength="200" dir="auto" placeholder="Title: what is this about?" aria-label="Title" value="${esc(start.title)}">` +
        '<div class="cm-dup" hidden></div><div class="cm-sections"></div>' +
        '<button type="button" class="cm-ghost cm-add-section" data-add-section>+ Add section</button>' +
        '<div class="cm-form-files"></div>' +
        '<div class="cm-form-meta">' +
        `<label>Area <span aria-hidden="true">*</span><select name="area" required><option value="">Choose an area…</option>${usable.map(a =>
          `<option value="${a.id}"${a.id === start.areaId ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>` +
        `<label>Business Service <small>(optional)</small><input name="service" list="cm-services" maxlength="200" value="${esc(start.businessService || '')}" autocomplete="off"></label>` +
        '<datalist id="cm-services"></datalist>' +
        '<label>Tags<div class="cm-chip-input" data-tags></div></label><label>Jira issues<div class="cm-chip-input" data-keys></div></label>' +
        '</div><div class="cm-preview" hidden></div></div>' +
        '<div class="cm-dialog-foot"><span class="cm-grow cm-muted" data-status></span><p class="cm-error" data-error role="alert"></p>' +
        `<button type="button" class="cm-ghost" data-preview>Preview</button><button type="submit" class="primary">${post ? 'Save as v' + (post.version + 1) : 'Share'}</button></div></form>`;
      document.body.append(el);
      const form = el.querySelector('form');
      const tags = chipInput(el.querySelector('[data-tags]'), start.tags || [], normalizeTag, 'Add a tag');
      const keys = chipInput(el.querySelector('[data-keys]'), start.jiraKeys || [], normalizeKey, 'DEV-101');
      const files = root.CommunityViewers ? root.CommunityViewers.formFiles(el.querySelector('.cm-form-files'), post ? post.files : [], { limit: 10 }) : null;
      let result = null, saving = false;

      function paintSections() {
        el.querySelector('.cm-sections').innerHTML = sections.map((s, i) => `<div class="cm-sec" data-index="${i}">` +
          `<div class="cm-sec-head"><input value="${esc(s.heading)}" maxlength="80" aria-label="Section heading" dir="auto">` +
          `${sections.length > 1 ? `<button type="button" class="cm-ghost" data-remove-section="${i}" aria-label="Remove section">✕</button>` : ''}</div>` +
          `<textarea rows="${i === 0 ? 4 : 3}" maxlength="20000" dir="auto" placeholder="${esc(HINTS[s.heading] || '')}" aria-label="${esc(s.heading)}">${esc(s.body)}</textarea>` +
          '<div class="cm-sec-tools"></div></div>').join('');
        el.querySelectorAll('.cm-sec').forEach(sec => toolbar(sec.querySelector('textarea'), sec.querySelector('.cm-sec-tools')));
      }
      function readSections() {
        sections = [...el.querySelectorAll('.cm-sec')].map(sec => ({ heading: sec.querySelector('input').value, body: sec.querySelector('textarea').value }));
        return sections;
      }
      function body() {
        readSections();
        return { kind, title: form.elements.title.value.trim(), sections: cleanSections(sections), areaId: Number(form.elements.area.value) || null,
          businessService: form.elements.service.value.trim(), tags: tags.values(), jiraKeys: keys.values(), files: files ? files.ids() : [] };
      }

      let saveTimer = null;
      function saveDraft() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          const value = { ...body(), sections: readSections(), baseVersion: post ? post.version : null };
          try { storage()?.setItem(key, JSON.stringify(value)); el.querySelector('[data-status]').textContent = 'Draft saved in this browser'; } catch (_) { /* storage blocked */ }
        }, 500);
      }
      const clearDraft = () => { try { storage()?.removeItem(key); } catch (_) { /* storage blocked */ } };

      let hintTimer = null, dismissed = '';
      function hints() {
        if (post) return;
        clearTimeout(hintTimer);
        hintTimer = setTimeout(async () => {
          const title = form.elements.title.value.trim(), box = el.querySelector('.cm-dup');
          if (title.split(/\s+/).length < 3 || title === dismissed) { box.hidden = true; return; }
          try {
            const { items } = await api('GET', 'similar?title=' + encodeURIComponent(title));
            box.hidden = !items.length;
            box.innerHTML = '💡 <b>Someone may have already shared this:</b> ' + items.map(i =>
              `<a href="/community/${esc(i.number)}" target="_blank" rel="noopener"><span class="cm-num">${esc(i.number)}</span> ${esc(i.title)}</a>`).join(' · ') +
              ' <button type="button" class="cm-ghost" data-dismiss>Not the same, continue</button>';
          } catch (_) { box.hidden = true; }
        }, 400);
      }

      let serviceTimer = null;
      function services() {
        clearTimeout(serviceTimer);
        serviceTimer = setTimeout(async () => {
          try {
            const { items } = await api('GET', 'business-services?q=' + encodeURIComponent(form.elements.service.value));
            el.querySelector('#cm-services').innerHTML = items.map(i => `<option value="${esc(i)}">`).join('');
          } catch (_) { /* suggestions are optional */ }
        }, 300);
      }

      el.addEventListener('click', event => {
        const t = event.target;
        if (t.closest('[data-close]')) return el.close();
        const kindButton = t.closest('[data-kind]');
        if (kindButton) {
          kind = kindButton.dataset.kind;
          el.querySelectorAll('[data-kind]').forEach(b => b.setAttribute('aria-checked', String(b === kindButton)));
          sections = applyKind(readSections(), kind); paintSections(); saveDraft(); return;
        }
        if (t.closest('[data-add-section]')) { readSections(); sections.push({ heading: 'Notes', body: '' }); paintSections(); el.querySelector('.cm-sec:last-child input').select(); return; }
        const remove = t.closest('[data-remove-section]');
        if (remove) { readSections(); sections.splice(Number(remove.dataset.removeSection), 1); paintSections(); saveDraft(); return; }
        if (t.closest('[data-dismiss]')) { dismissed = form.elements.title.value.trim(); el.querySelector('.cm-dup').hidden = true; return; }
        if (t.closest('[data-discard]')) { clearDraft(); el.close(); open({ post, prefill, me, areas, api }).then(resolve); result = undefined; return; }
        if (t.closest('[data-preview]')) {
          const preview = el.querySelector('.cm-preview'), showing = preview.hidden;
          const value = body();
          preview.innerHTML = `<h1 dir="auto">${esc(value.title || 'Untitled')}</h1>` + value.sections.map(s =>
            `<section class="cm-section"><h2 dir="auto">${esc(s.heading)}</h2><div class="cm-md">${R().markdown(s.body)}</div></section>`).join('');
          preview.hidden = !showing;
          el.querySelectorAll('.cm-dialog-body > :not(.cm-preview)').forEach(node => { node.classList.toggle('cm-off', showing); });
          t.textContent = showing ? 'Back to editing' : 'Preview';
        }
      });
      el.addEventListener('input', event => {
        saveDraft();
        if (event.target === form.elements.title) hints();
        if (event.target === form.elements.service) services();
      });
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (saving) return;
        const value = body(), error = el.querySelector('[data-error]');
        error.textContent = '';
        if (value.title.length < 5) { error.textContent = 'Give your post a title (at least 5 characters).'; return form.elements.title.focus(); }
        if (!value.sections.length) { error.textContent = 'Write something in at least one section.'; return el.querySelector('.cm-sec textarea').focus(); }
        if (!value.areaId) { error.textContent = 'Choose an area.'; return form.elements.area.focus(); }
        if (files && files.busy()) { error.textContent = 'Wait for the files to finish uploading.'; return; }
        saving = true;
        const button = form.querySelector('[type=submit]');
        button.disabled = true;
        try {
          const saved = post ? await api('PUT', 'posts/' + post.number, { ...value, baseVersion: post.version }) : await api('POST', 'posts', value);
          clearDraft();
          result = { number: saved.number };
          el.close();
        } catch (e) {
          error.textContent = e.status === 409 ? 'This post was updated elsewhere. Your text is kept as a draft: close this, reload the post, and edit again.'
            : e.status === 401 ? 'Sign in again to share. Your text is kept as a draft in this browser.' : e.message;
          saveDraft();
        } finally { saving = false; button.disabled = false; }
      });
      el.addEventListener('close', () => { el.remove(); if (result !== undefined) resolve(result); });
      paintSections();
      el.showModal();
      (post ? el.querySelector('.cm-sec textarea') : form.elements.title).focus();
      if (form.elements.title.value) hints();
    });
  }

  const api = { open, toolbar, applyKind, draftKey, wrapText, codeBlock, listLines, normalizeTag, normalizeKey, cleanSections, TEMPLATES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CommunityForm = api;
})(typeof window !== 'undefined' ? window : globalThis);
