/* Community sandbox sign-in and read-only preview. No real account is connected. */
(() => {
  'use strict';
  const D = window.PIPlannerDemo;
  if (!D) return;
  const areas = ['Platform & APIs', 'Delivery & planning', 'Testing & quality'].map((name, i) => ({ id: i + 1, name, archived: false, sort: i }));
  const seeds = [
    ['problem', 'Retry requests without creating duplicate payments', 'Alex Morgan', 'Framework', 1, ['api', 'retries'],
      'A timeout caused the client to retry a request that the service had already accepted.',
      'Use an idempotency key for each logical operation. Store the result and return it when the same key is retried.\n\n```javascript\nconst key = crypto.randomUUID();\nawait submit({ idempotencyKey: key });\n```', 12, 5],
    ['howto', 'Prepare a basket before the planning meeting', 'Sam Taylor', 'ApiGateway', 2, ['planning', 'checklist'],
      'A short checklist helps the team spot missing estimates and dependencies before planning.',
      '- Confirm the story owner and acceptance criteria.\n- Add Dev Time estimates.\n- Link dependencies and identify blocked stories.\n- Check sprint capacity with the team.', 9, 2],
    ['question', 'How should we test a session that expires during a request?', 'Maya Patel', 'MobileApp', 3, ['testing', 'sessions'],
      'Our sample application refreshes its session while requests are in flight. Which cases should our test cover?',
      'We have covered a normal refresh and a fully expired session. We still need a deterministic way to test concurrent requests.', 6, 3],
    ['lesson', 'Smaller stories made our review queue easier to manage', 'Jordan Lee', 'Framework', 2, ['delivery', 'review'],
      'Several large stories finished development together and waited for review at the end of the sprint.',
      'We split work into independently testable slices and reserved time for review each day. Next time we will agree on the slice boundaries during refinement.', 8, 1],
    ['problem', 'رفع نمایش مانده قدیمی پس از تغییر حساب', 'Nina Brooks', 'WebPortal', 1, ['cache', 'frontend'],
      'پس از تغییر حساب، پاسخ درخواست قبلی گاهی دیرتر می‌رسید و مانده حساب اشتباه نمایش داده می‌شد.',
      'درخواست قبلی را هنگام تغییر حساب لغو کردیم و قبل از نمایش پاسخ، شناسه حساب را بررسی کردیم. این مطلب و داده‌های آن نمونه و ساختگی هستند.', 7, 4],
    ['question', 'What is a useful acceptance criterion for an empty report?', 'Sam Taylor', 'BackOffice', 3, ['reports', 'testing'],
      'A report can have no matching stories after filtering. What should the user see?',
      'We plan to show a clear empty state and keep the filters available. Should export produce an empty file or explain that there are no rows?', 2, 0]
  ];
  const codeSamples = [
    ['http', 'POST /sample/payments HTTP/1.1\nContent-Type: application/json\nIdempotency-Key: sample-operation-42\n\n{"accountId":"sample-account","amount":25}'],
    ['sql', "-- Sample schema: find stories needing an estimate\nSELECT issue_key, summary, assignee\nFROM sample_stories\nWHERE basket = '2603'\n  AND dev_time_hours IS NULL\nORDER BY assignee, issue_key;"],
    ['python', 'def test_expired_session_refreshes_once(client, fake_clock):\n    client.sign_in(expires_in=60)\n    fake_clock.advance(seconds=61)\n\n    response = client.get("/sample/profile")\n\n    assert response.status_code == 200\n    assert client.refresh_count == 1'],
    null,
    ['javascript', 'let activeRequest;\n\nasync function loadBalance(accountId) {\n  activeRequest?.abort();\n  const request = new AbortController();\n  activeRequest = request;\n  try {\n    const response = await fetch(`/sample/accounts/${accountId}`, {\n      signal: request.signal\n    });\n    if (!response.ok) throw new Error("Balance unavailable");\n    const balance = await response.json();\n    if (activeRequest === request) renderBalance(balance);\n  } catch (error) {\n    if (error.name !== "AbortError") showError(error.message);\n  }\n}'],
    ['json', '{\n  "scenario": "No matching stories",\n  "filters": { "status": "Closed" },\n  "expected": {\n    "rowCount": 0,\n    "message": "No stories match these filters",\n    "filtersEnabled": true,\n    "exportEnabled": false\n  }\n}']
  ];
  const posts = seeds.map(([kind, title, name, authorTeam, area, tags, context, solution, helped, hadToo], i) => {
    const sample = codeSamples[i];
    if (sample) solution += '\n\nIllustrative sample code (fictional endpoints and test helpers):\n\n```' + sample[0] + '\n' + sample[1] + '\n```';
    const codeLanguages = [...new Set([...solution.matchAll(/```(\w+)/g)].map(match => match[1]))];
    const created = new Date(Date.UTC(2026, 9, 18 - i, 8)).toISOString();
    const comments = i === 5 ? [] : [{ id: i * 10 + 1, parentId: null,
      author: { name: i === 2 ? 'Alex Morgan' : 'Maya Patel', team: 'Framework' },
      body: i === 2 ? 'Use a controllable test clock and a barrier before the response. Test two concurrent requests, one refresh failure, and a retry after refresh.' : 'Thanks for sharing. We added this scenario to our sample regression checklist.',
      created, mine: false, files: [], deleted: false }];
    return { number: 'EXP-' + String(i + 1).padStart(4, '0'), kind, title,
      author: { name, team: authorTeam }, area: areas[area - 1], tags, created, updated: created, version: 1,
      excerpt: context, codeLanguages, sections: [{ heading: kind === 'question' ? 'Question' : 'Context', body: context },
        { heading: kind === 'question' ? 'What I tried' : 'Solution & notes', body: solution }],
      counts: { helped, hadToo, comments: comments.length }, comments, answered: i === 2,
      answerCommentId: i === 2 ? comments[0].id : null, mine: { helped: false, hadToo: false },
      isAuthor: false, canModerate: false, files: [], jiraKeys: [], hadTooTeams: hadToo ? ['Framework', 'MobileApp'] : [],
      versions: [], related: [], moreComments: false };
  });
  const card = post => ({ ...post, files: 0 });
  const filtered = url => {
    const q = url.searchParams;
    let items = posts.filter(p => (!q.get('kind') || p.kind === q.get('kind')) &&
      (!q.get('area') || String(p.area.id) === q.get('area')) && (!q.get('team') || p.author.team === q.get('team')) &&
      (!q.get('tag') || p.tags.includes(q.get('tag'))) && (!q.get('unanswered') || p.kind === 'question' && !p.answered) &&
      (!q.get('author') || q.get('author') !== 'me') &&
      (!q.get('q') || JSON.stringify(p).toLowerCase().includes(q.get('q').toLowerCase())));
    if (q.get('sort') === 'helpful') items = items.slice().sort((a, b) => b.counts.helped - a.counts.helped);
    return items.map(card);
  };
  let team = 'Framework';
  D.keep('community', { save: () => ({ team }), load: saved => { team = saved.team || 'Framework'; } });
  D.use(({ method, path, body, url }) => {
    if (!path.startsWith('/api/community/')) return null;
    const route = path.slice('/api/community/'.length);
    if (route === 'me' && (method === 'GET' || method === 'PUT')) {
      if (method === 'PUT') {
        const value = typeof body === 'string' ? JSON.parse(body) : body;
        if (!['Framework', 'ApiGateway', 'WebPortal', 'MobileApp', 'BackOffice'].includes(value?.team))
          return D.json({ error: 'Choose a sandbox team.' }, 400);
        team = value.team;
      }
      return D.json({ name: D.identity.displayName || D.identity.username, username: D.identity.username,
        team, teams: ['Framework', 'ApiGateway', 'WebPortal', 'MobileApp', 'BackOffice'], canModerate: false });
    }
    if (method === 'GET') {
      if (route === 'areas') return D.json({ areas: areas.map(a => ({ ...a, posts: posts.filter(p => p.area.id === a.id).length })) });
      if (route === 'trending') return D.json({ trending: posts.filter(p => p.kind === 'problem').map(p => ({ ...card(p), ...p.counts })) });
      if (route === 'tags/popular') return D.json({ tags: [...new Set(posts.flatMap(p => p.tags))].map(tag => ({ tag })) });
      if (['feed', 'search'].includes(route)) return D.json({ items: filtered(url), after: null });
      if (['similar', 'business-services'].includes(route)) return D.json({ items: [], after: null });
      if (route.startsWith('posts/')) {
        const post = posts.find(p => p.number === route.slice(6).toUpperCase());
        return post ? D.json(post) : D.json({ error: 'Sample post not found.' }, 404);
      }
    }
    return D.json({ error: 'Community sandbox is a read-only preview. Posting and uploads are not available.', code: 'SANDBOX_UNAVAILABLE' }, 403);
  });
  document.addEventListener('DOMContentLoaded', () => {
    const note = document.createElement('p');
    note.className = 'cm-muted';
    note.setAttribute('role', 'status');
    note.textContent = 'Sandbox · Signed in as ' + (D.identity.displayName || D.identity.username) + '. All posts, people and comments below are fictional samples. Read-only preview.';
    document.querySelector('.cm-layout')?.before(note);
  });
})();
