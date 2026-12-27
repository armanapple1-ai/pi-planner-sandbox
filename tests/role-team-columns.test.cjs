const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../app/web/planner-core.js'), 'utf8');
const ctx = vm.createContext({ data: { teams: [], teamGroups: {} } });
vm.runInContext(src, ctx);
const plain = v => JSON.parse(JSON.stringify(v));
const relatedTeamsByRole = (...args) => plain(ctx.relatedTeamsByRole(...args));
const storyRoleTeams = (...args) => plain(ctx.storyRoleTeams(...args));

// Exact Jira example with catalog teamGroups and canonical casing.
{
  const groups = { 'A-Framework': 'Analysis', WebPortal: 'Development', FrameworkTest: 'Test' };
  const teams = ['A-Framework', 'WebPortal', 'FrameworkTest'];
  const rec = { 'Related Teams': ['team-a-framework', 'team-webportal', 'team-frameworktest'] };
  assert.deepEqual(relatedTeamsByRole(rec, groups, teams), {
    Analysis: ['A-Framework'],
    Development: ['WebPortal'],
    Test: ['FrameworkTest']
  });
  assert.deepEqual(storyRoleTeams(rec, 'Analysis Team', groups, teams), ['A-Framework']);
  assert.deepEqual(storyRoleTeams(rec, 'Dev Team', groups, teams), ['WebPortal']);
  assert.deepEqual(storyRoleTeams(rec, 'Test Team', groups, teams), ['FrameworkTest']);
}

// Pattern fallback without catalog teamGroups still strips team- and classifies A-, ...Test, team-...
{
  const rec = { 'Related Teams': ['team-a-framework', 'team-webportal', 'team-frameworktest'] };
  assert.deepEqual(relatedTeamsByRole(rec, {}, []), {
    Analysis: ['a-framework'],
    Development: ['webportal'],
    Test: ['frameworktest']
  });
}

// Team names containing spaces stay intact (never split on whitespace).
{
  const groups = { 'A-BPMS Process': 'Analysis', 'BPMS Process-Front': 'Development', 'BPMS Process-Test': 'Test' };
  const rec = { 'Related Teams': 'TEAM-A-BPMS Process; TEAM-BPMS Process-Front, TEAM-BPMS Process-Test' };
  assert.deepEqual(relatedTeamsByRole(rec, groups, Object.keys(groups)), {
    Analysis: ['A-BPMS Process'],
    Development: ['BPMS Process-Front'],
    Test: ['BPMS Process-Test']
  });
}

// Already-stored stories with only Team / Teams (no Related Teams) still work.
{
  const groups = { Framework: 'Development', Gateway: 'Development', QA: 'Test', Analysts: 'Analysis' };
  const teams = Object.keys(groups);
  assert.deepEqual(relatedTeamsByRole({ Team: 'Framework', Teams: ['Framework', 'QA', 'Analysts'] }, groups, teams), {
    Analysis: ['Analysts'],
    Development: ['Framework'],
    Test: ['QA']
  });
  assert.deepEqual(relatedTeamsByRole({ Team: 'Framework', Teams: ['Framework', 'Gateway'] }, groups, teams), {
    Analysis: [],
    Development: ['Framework', 'Gateway'],
    Test: []
  });
}

// Non-catalog test team (e.g. team-AutomaticTest) classifies under Test Team.
{
  const rec = { 'Related Teams': ['team-Framework', 'team-AutomaticTest', 'ignored-token'] };
  assert.deepEqual(relatedTeamsByRole(rec, { Framework: 'Development' }, ['Framework']), {
    Analysis: [],
    Development: ['Framework'],
    Test: ['AutomaticTest']
  });
}

// Case-insensitive deduplication across Related Teams, Teams, and Team.
{
  const rec = {
    'Related Teams': ['team-Framework', 'TEAM-framework', 'team-FrameworkTest'],
    Teams: ['Framework', 'FrameworkTest'],
    Team: 'Framework'
  };
  assert.deepEqual(
    relatedTeamsByRole(rec, { Framework: 'Development', FrameworkTest: 'Test' }, ['Framework', 'FrameworkTest']),
    { Analysis: [], Development: ['Framework'], Test: ['FrameworkTest'] }
  );
}

// Empty / null records and unknown column ids return empty arrays.
assert.deepEqual(relatedTeamsByRole(null, {}, []), { Analysis: [], Development: [], Test: [] });
assert.deepEqual(relatedTeamsByRole({}, {}, []), { Analysis: [], Development: [], Test: [] });
assert.deepEqual(storyRoleTeams({ Team: 'Framework' }, 'Other', {}, []), []);

console.log('PASS: role team columns');
