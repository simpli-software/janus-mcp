// The setup check: how each probe result is worded (pure), then the admin `healthCheck`
// resolver against mocked Forge storage, Jira and Confluence.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

import { HEALTH, healthRows, healthSummary } from '../src/policy/health.js';
import { normalizePolicy } from '../src/policy/defaults.js';

const POLICY = normalizePolicy({}).policy;
const NOW = '2026-12-10T12:00:00.000Z';
const daysBefore = (n) => new Date(Date.parse(NOW) - n * 86400000).toISOString();
const HASH = 'ab'.repeat(32);
const GOOD = {
  jiraSearch: { ok: true },
  runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(40) }, { lastUpdated: daysBefore(2) }] },
  incidents: { ok: true, notApplicable: false, typeNames: ['[System] Incident'] },
  permissionLookup: { tested: true, ok: true, found: true, projectKey: 'SHIP' },
  storage: { ok: true },
  policy: { ok: true, invalid: [], blocking: [], policyHash: HASH },
};
const rows = (over = {}, policy = POLICY) => healthRows({ ...GOOD, ...over }, { policy, now: NOW });
const rowOf = (id, over, policy) => rows(over, policy).find((r) => r.id === id);
const statusOf = (id, over, policy) => rowOf(id, over, policy).status;

describe('setup check rows', () => {
  test('everything working: every row that checked something is ok, in a fixed order', () => {
    const all = rows();
    assert.deepEqual(all.map((r) => [r.id, r.status]), [
      ['jira', 'ok'],
      ['confluence', 'ok'],
      ['runbook', 'ok'],
      ['incidents', 'ok'],
      ['permission', 'ok'],
      ['storage', 'ok'],
      ['policy', 'ok'],
      ['policy-hash', 'ok'],
      ['mcp', 'info'],
    ]);
    assert.equal(rowOf('runbook').detail, 'A runbook page was found. The freshest is 2 days old.');
    assert.equal(rowOf('incidents').detail, 'Found: [System] Incident. The incident search works.');
    assert.equal(rowOf('permission').detail, "Janus can check a caller's Jira permissions. Tested with your account on SHIP.");
    assert.equal(rowOf('policy-hash').detail, 'Policy in effect: abababababab. A verdict made with this policy shows the same value in its footer.');
    assert.equal(rowOf('policy-hash').value, HASH);
  });

  test('every warn and fail names a fix; an ok row names none; every row has a name and one detail', () => {
    const variants = [
      {},
      { jiraSearch: { ok: false, httpStatus: 403 } },
      { runbooks: { ok: false, httpStatus: 401 } },
      { runbooks: { ok: true, pages: [] } },
      { runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(45) }] } },
      { runbooks: { ok: true, pages: [{ lastUpdated: null }] } },
      { incidents: { ok: true, notApplicable: true, typeNames: [] } },
      { incidents: { ok: false, httpStatus: null, step: 'types-missing' } },
      { incidents: { ok: false, httpStatus: 400, step: 'search' } },
      { incidents: { ok: false, httpStatus: 500, step: 'types' } },
      { permissionLookup: { tested: true, ok: true, found: false, projectKey: 'SHIP' } },
      { permissionLookup: { tested: true, ok: false, httpStatus: 403, projectKey: 'SHIP' } },
      { permissionLookup: { tested: false, reason: 'no-account' } },
      { permissionLookup: { tested: false, reason: 'no-project' } },
      { permissionLookup: { tested: false, reason: 'project-search-failed', httpStatus: 500 } },
      { storage: { ok: false, step: 'write' } },
      { policy: { ok: false } },
      { policy: { ok: true, invalid: ['freezeWindows'], blocking: ['freezeWindows'], policyHash: HASH } },
      { policy: { ok: true, invalid: ['maxStaleDocDays'], blocking: [], policyHash: null } },
      { jiraSearch: undefined, runbooks: undefined, incidents: undefined, permissionLookup: undefined, storage: undefined, policy: undefined },
    ];
    for (const over of variants) {
      const all = rows(over);
      assert.equal(all.length, 9);
      assert.equal(new Set(all.map((r) => r.id)).size, 9);
      for (const r of all) {
        assert.ok(Object.values(HEALTH).includes(r.status), r.status);
        assert.ok(typeof r.name === 'string' && r.name.length > 0);
        assert.ok(typeof r.detail === 'string' && r.detail.endsWith('.'), r.detail);
        if (r.status === 'warn' || r.status === 'fail') assert.ok(typeof r.fix === 'string' && r.fix.length > 10, `${r.id} needs a fix`);
        if (r.status === 'ok') assert.equal(r.fix, null, r.id);
        assert.ok(!/—|–/.test(`${r.detail}${r.fix ?? ''}`));
        // What a person reads has real plurals and no policy key names.
        assert.ok(!/\(s\)/.test(`${r.detail}${r.fix ?? ''}`), r.detail);
        assert.ok(!/\b(max[A-Z]\w+|freezeWindows|failClosed|checkIncidents|incidentIssueTypes|incidentProjectKeys|requireRollbackRunbook)\b/.test(`${r.detail}${r.fix ?? ''}`), r.detail);
      }
    }
  });

  test('nothing is ok unless a probe said so: missing or malformed results fail', () => {
    for (const nothing of [undefined, null, {}, 'ok', { ok: 'true' }, { ok: 1 }]) {
      const all = healthRows({ jiraSearch: nothing, runbooks: nothing, incidents: nothing, permissionLookup: nothing, storage: nothing, policy: nothing }, { policy: POLICY, now: NOW });
      assert.deepEqual(all.filter((r) => r.status === 'ok'), [], JSON.stringify(nothing));
      assert.deepEqual(all.filter((r) => r.status === 'info').map((r) => r.id), ['mcp']);
    }
    assert.equal(healthRows(undefined, { policy: POLICY, now: NOW }).filter((r) => r.status === 'fail').length, 7);
  });

  test('a failed source is said to block only where policy blocks: with "Block when a source cannot be read" off it warns', () => {
    const lenient = { ...POLICY, failClosed: false };
    const down = { jiraSearch: { ok: false, httpStatus: 503 }, runbooks: { ok: false, httpStatus: 401 }, incidents: { ok: false, httpStatus: 400, step: 'search' } };
    assert.equal(rowOf('jira', down).detail, 'Janus could not search Jira issues (HTTP 503). Every gate is blocked until it can.');
    assert.equal(rowOf('jira', down, lenient).detail, 'Janus could not search Jira issues (HTTP 503). Every gate warns until it can.');
    assert.equal(rowOf('incidents', down).detail, 'The incident search failed (HTTP 400). Every gate is blocked.');
    assert.equal(rowOf('incidents', down, lenient).detail, 'The incident search failed (HTTP 400). Every gate warns.');
    // The runbook row does not say "Not checked" beside a Failed status.
    assert.equal(rowOf('runbook', down).status, 'fail');
    assert.equal(rowOf('runbook', down).detail, 'Could not be checked, because the Confluence search failed. Every gate is blocked on the runbook rule until it can.');
    assert.equal(rowOf('runbook', down, lenient).detail, 'Could not be checked, because the Confluence search failed. Every gate warns on the runbook rule until it can.');
    for (const id of ['jira', 'runbook', 'incidents']) assert.equal(rowOf(id, down, lenient).status, 'fail', id);
    // A stored value that is not valid blocks whatever that setting says.
    const invalid = { policy: { ok: true, invalid: ['freezeWindows'], blocking: ['freezeWindows'], policyHash: HASH } };
    assert.match(rowOf('policy', invalid, lenient).detail, /so every gate is blocked: the change freezes\./);
  });

  test('Jira search: ok or fail, and a failure says the HTTP status and nothing else', () => {
    assert.equal(statusOf('jira'), 'ok');
    const failed = rowOf('jira', { jiraSearch: { ok: false, httpStatus: 403, body: 'SECRET', message: 'SECRET' } });
    assert.equal(failed.status, 'fail');
    assert.equal(failed.detail, 'Janus could not search Jira issues (HTTP 403). Every gate is blocked until it can.');
    assert.ok(!JSON.stringify(failed).includes('SECRET'));
    assert.match(rowOf('jira', { jiraSearch: { ok: false, httpStatus: null } }).detail, /\(request failed\)/);
    assert.match(rowOf('jira', { jiraSearch: { ok: false, httpStatus: '500 <html>' } }).detail, /\(request failed\)/);
  });

  test('Confluence search: ok or fail, with the install fix', () => {
    const failed = rowOf('confluence', { runbooks: { ok: false, httpStatus: 401 } });
    assert.equal(failed.status, 'fail');
    assert.match(failed.detail, /could not search Confluence \(HTTP 401\)/);
    assert.equal(failed.fix, 'Install Janus on Confluence for this site, then run the setup check again.');
  });

  test('runbook: fresh is ok, stale warns, none fails when policy requires one, and it fails with Confluence', () => {
    assert.equal(statusOf('runbook', { runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(30) }] } }), 'ok');
    const stale = rowOf('runbook', { runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(31) }, { lastUpdated: daysBefore(90) }] } });
    assert.equal(stale.status, 'warn');
    assert.equal(stale.detail, 'A runbook page was found, but the freshest is 31 days old. The limit is 30 days. Gates warn.');
    assert.equal(rowOf('runbook', { runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(1) }] } }).detail, 'A runbook page was found. The freshest is 1 day old.');
    assert.match(stale.fix, /Runbook is stale after \(days\)/);
    assert.equal(statusOf('runbook', { runbooks: { ok: true, pages: [{ lastUpdated: 'not a date' }] } }), 'warn');
    const none = rowOf('runbook', { runbooks: { ok: true, pages: [] } });
    assert.equal(none.status, 'fail');
    assert.match(none.fix, /Add the label runbook/);
    assert.equal(statusOf('runbook', { runbooks: { ok: true, pages: [] } }, { ...POLICY, requireRollbackRunbook: false }), 'ok');
    assert.equal(statusOf('runbook', { runbooks: { ok: false, httpStatus: 401 } }), 'fail');
    assert.equal(statusOf('runbook', { runbooks: { ok: true } }), 'fail');
    // The limit quoted is the policy's own.
    assert.equal(statusOf('runbook', { runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(31) }] } }, { ...POLICY, maxStaleDocDays: 90 }), 'ok');
  });

  test('incidents: found is ok, no type warns, no type with incident projects fails, a failed read fails, off claims nothing', () => {
    assert.equal(statusOf('incidents'), 'ok');
    const none = rowOf('incidents', { incidents: { ok: true, notApplicable: true, typeNames: [] } });
    assert.equal(none.status, 'warn');
    assert.match(none.fix, /turn off Check incidents/);
    assert.equal(statusOf('incidents', { incidents: { ok: false, httpStatus: null, step: 'types-missing' } }), 'fail');
    assert.match(rowOf('incidents', { incidents: { ok: false, httpStatus: 400, step: 'search' } }).detail, /^The incident search failed \(HTTP 400\)/);
    assert.match(rowOf('incidents', { incidents: { ok: false, httpStatus: 500, step: 'types' } }).detail, /could not read the issue types \(HTTP 500\)/);
    const off = rowOf('incidents', { incidents: null }, { ...POLICY, checkIncidents: false });
    assert.deepEqual([off.status, off.detail, off.fix], ['info', 'Not checked: the incident check is turned off in policy.', null]);
    // With the check on, a probe that did not run is a failure, not "off".
    assert.equal(statusOf('incidents', { incidents: null }), 'fail');
  });

  test('permission lookup: found is ok; answered without the account, or failed, is a warn (callers are checked as themselves); a missing account is a fail; nothing to test with is a warn', () => {
    const missing = rowOf('permission', { permissionLookup: { tested: true, ok: true, found: false, projectKey: 'SHIP' } });
    assert.equal(missing.status, 'warn');
    assert.match(missing.detail, /did not find your account on SHIP, a project you can browse\. Callers are checked as themselves\./);
    assert.doesNotMatch(missing.detail, /will be refused/);
    const failed = rowOf('permission', { permissionLookup: { tested: true, ok: false, httpStatus: 403, projectKey: 'SHIP' } });
    assert.equal(failed.status, 'warn');
    assert.match(failed.detail, /The fallback permission lookup failed \(HTTP 403\)/);
    assert.doesNotMatch(failed.detail, /will be refused/);
    assert.match(failed.fix, /authorise the app/);
    assert.equal(statusOf('permission', { permissionLookup: { tested: false, reason: 'no-account' } }), 'fail');
    assert.equal(statusOf('permission', { permissionLookup: { tested: false, reason: 'no-project' } }), 'warn');
    assert.equal(statusOf('permission', { permissionLookup: { tested: false, reason: 'project-search-failed', httpStatus: 500 } }), 'warn');
    assert.equal(statusOf('permission', { permissionLookup: { tested: true, ok: true, found: 'yes', projectKey: 'SHIP' } }), 'warn');
  });

  test('storage: each failed step is named', () => {
    assert.equal(statusOf('storage'), 'ok');
    for (const [step, words] of [['write', 'could not write a test record'], ['read', 'could not read its test record back'], ['mismatch', 'read back a different value'], ['delete', 'could not delete its test record'], ['other', 'could not use its storage']]) {
      const r = rowOf('storage', { storage: { ok: false, step } });
      assert.equal(r.status, 'fail');
      assert.ok(r.detail.includes(words), r.detail);
    }
  });

  test('stored policy: valid is ok, a defaulted value warns, a blocking value fails and is named in plain words', () => {
    const defaulted = rowOf('policy', { policy: { ok: true, invalid: ['maxStaleDocDays'], blocking: [], policyHash: HASH } });
    assert.equal(defaulted.status, 'warn');
    assert.equal(defaulted.detail, 'Some stored values are not valid, so their defaults are used: "Runbook is stale after (days)".');
    // A key this page has no label for is not printed raw.
    assert.match(rowOf('policy', { policy: { ok: true, invalid: ['somethingNew'], blocking: [], policyHash: HASH } }).detail, /their defaults are used: a setting this page does not know\./);
    const blocking = rowOf('policy', { policy: { ok: true, invalid: ['freezeWindows', 'maxUnfinishedIssues', 'maxStaleDocDays'], blocking: ['freezeWindows', 'maxUnfinishedIssues'], policyHash: HASH } });
    assert.equal(blocking.status, 'fail');
    assert.equal(blocking.detail, 'A stored value is not valid, so every gate is blocked: the change freezes, the unfinished-work limit.');
    assert.equal(statusOf('policy', { policy: { ok: false } }), 'fail');
    assert.equal(statusOf('policy-hash', { policy: { ok: false } }), 'warn');
    assert.equal(statusOf('policy-hash', { policy: { ok: true, invalid: [], blocking: [], policyHash: null } }), 'warn');
  });

  test('external MCP access is never claimed: the row says it cannot be detected and points to the README', () => {
    const mcp = rowOf('mcp');
    assert.equal(mcp.status, 'info');
    assert.equal(mcp.detail, 'Not checked: Janus cannot detect whether external MCP access is switched on for this site.');
    assert.equal(mcp.fix, 'To check it by hand, follow "Enable the MCP tools for external clients" in the README.');
    // Whatever the probes said, this row is the same.
    assert.deepEqual(rowOf('mcp', { jiraSearch: { ok: false, httpStatus: 500 } }), mcp);
  });

  test('every source a gate can fail to read has a row here, so "run the setup check" is true advice', async () => {
    const { unverifiedText } = await import('../src/policy/panel.js');
    const ROW_FOR = { jira: 'jira', incidents: 'incidents', confluence: 'confluence' };
    const ids = rows().map((r) => r.id);
    for (const [source, id] of Object.entries(ROW_FOR)) {
      assert.ok(ids.includes(id), source);
      assert.match(unverifiedText({ status: 'BLOCK', code: 'SOURCE_UNAVAILABLE', source }).body, /Ask a Jira admin to run the setup check on the Janus policy page\./);
    }
    // A fix version name is fixed on the version, not on the policy page.
    assert.doesNotMatch(unverifiedText({ status: 'BLOCK', code: 'SOURCE_UNAVAILABLE', source: 'release' }).body, /setup check/);
  });

  test('the summary counts only rows that checked something', () => {
    assert.deepEqual(healthSummary(rows()), { checked: 8, attention: 0, line: 'All 8 checks passed.' });
    const bad = healthSummary(rows({ jiraSearch: { ok: false, httpStatus: 500 }, runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(45) }] } }));
    assert.deepEqual(bad, { checked: 8, attention: 2, line: '2 of 8 checks need attention. A gate that uses a failed source is blocked.' });
    // What a failed source does is said only when a row failed, and in this site's own terms.
    const warnOnly = healthSummary(rows({ runbooks: { ok: true, pages: [{ lastUpdated: daysBefore(45) }] } }));
    assert.deepEqual(warnOnly, { checked: 8, attention: 1, line: '1 of 8 checks needs attention.' });
    const lenient = { ...POLICY, failClosed: false };
    assert.equal(healthSummary(rows({ jiraSearch: { ok: false, httpStatus: 500 } }, lenient), { policy: lenient }).line, '1 of 8 checks needs attention. A gate that uses a failed source warns.');
    assert.equal(healthSummary(rows({}, { ...POLICY, checkIncidents: false })).checked, 7);
    assert.deepEqual(healthSummary(undefined), { checked: 0, attention: 0, line: 'All 0 checks passed.' });
  });
});

// ---------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------
const store = new Map();
const kvsFault = { set: false, get: false, delete: false, mismatch: false, policyGet: false };
const kvsCalls = [];
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => {
        kvsCalls.push(['get', k]);
        if (k.startsWith('health-probe:') && kvsFault.get) throw new Error('storage down: get');
        if (k === 'policy:v1' && kvsFault.policyGet) throw new Error('storage down: policy');
        if (k.startsWith('health-probe:') && kvsFault.mismatch) return { probe: 'something else' };
        return store.get(k);
      },
      set: async (k, v) => {
        kvsCalls.push(['set', k]);
        if (k.startsWith('health-probe:') && kvsFault.set) throw new Error('storage down: set');
        store.set(k, structuredClone(v));
      },
      delete: async (k) => {
        kvsCalls.push(['delete', k]);
        if (k.startsWith('health-probe:') && kvsFault.delete) throw new Error('storage down: delete');
        store.delete(k);
      },
      query: () => {
        const q = { where: () => q, limit: () => q, cursor: () => q, getMany: async () => ({ results: [] }) };
        return q;
      },
    },
  },
});
mock.module('@forge/resolver', { defaultExport: createRequire(import.meta.url)('@forge/resolver').default });

let site;
const calls = [];
const SECRET = 'SECRET-BODY SHIP-7 SQL injection in refund endpoint';
// Every error reply carries a body. None of it may come back.
const reply = (status, body) => ({ ok: status < 400, status, json: async () => (status < 400 ? body : { errorMessages: [SECRET] }), text: async () => SECRET });
function fakeRequester(as) {
  const pathOf = (r) => r.value_ ?? String(r);
  return {
    async requestJira(r, init = {}) {
      const path = pathOf(r);
      calls.push({ as, path, init });
      if (site.throwOn && path.startsWith(site.throwOn)) throw new Error(`connect ECONNRESET ${SECRET}`);
      if (path.startsWith('/rest/api/3/mypermissions')) return site.adminCheckStatus ? reply(site.adminCheckStatus) : reply(200, { permissions: { ADMINISTER: { havePermission: site.isAdmin } } });
      if (path === '/rest/api/3/search/jql') {
        const { jql } = JSON.parse(init.body);
        const incident = jql.includes('issuetype in');
        const status = incident ? site.incidentSearchStatus : site.searchStatus;
        return status ? reply(status) : reply(200, site.searchReply ?? { issues: [{ id: '1', key: 'SHIP-7', fields: { summary: SECRET } }], isLast: true });
      }
      if (path === '/rest/api/3/issuetype') return site.issueTypeStatus ? reply(site.issueTypeStatus) : reply(200, site.issueTypes);
      if (path.startsWith('/rest/api/3/project/search')) return site.projectSearchStatus ? reply(site.projectSearchStatus) : reply(200, { values: site.projects });
      if (path.startsWith('/rest/api/3/user/permission/search')) {
        if (site.lookupStatus) return reply(site.lookupStatus);
        const accountId = new URLSearchParams(path.split('?')[1]).get('accountId');
        return reply(200, site.lookupFinds ? [{ accountId }] : [{ accountId: 'someone-else' }]);
      }
      return reply(404);
    },
    async requestConfluence(r) {
      const path = pathOf(r);
      calls.push({ as, path });
      if (site.throwOn && path.startsWith(site.throwOn)) throw new Error(`connect ECONNRESET ${SECRET}`);
      return site.confluenceStatus ? reply(site.confluenceStatus) : reply(200, { _links: { base: 'https://demo.atlassian.net/wiki' }, results: site.pages });
    },
  };
}
mock.module('@forge/api', {
  defaultExport: { asApp: () => fakeRequester('app'), asUser: () => fakeRequester('user') },
  namedExports: { route: (await import('@forge/api')).route },
});

const { handler } = await import('../src/resolvers/admin.js');
const { probeStorage } = await import('../src/lib/store.js');
const { probePermissionLookup, probeIncidents, probeJiraSearch, probeRunbooks } = await import('../src/lib/sources.js');
const invoke = (payload, accountId = 'acc-admin') => handler({ call: { functionKey: 'healthCheck', payload }, context: {} }, accountId === null ? {} : { principal: { accountId } });
const page = (title, daysOld) => ({ content: { id: '9001', type: 'page', title, _links: { webui: `/spaces/OPS/pages/9001/${title}` } }, lastModified: new Date(Date.now() - daysOld * 86400000).toISOString() });
const statuses = (res) => Object.fromEntries(res.data.rows.map((r) => [r.id, r.status]));
const row = (res, id) => res.data.rows.find((r) => r.id === id);
const probeKeys = () => [...store.keys()].filter((k) => k.startsWith('health-probe:'));
const ALL_OK = { jira: 'ok', confluence: 'ok', runbook: 'ok', incidents: 'ok', permission: 'ok', storage: 'ok', policy: 'ok', 'policy-hash': 'ok', mcp: 'info' };

beforeEach(() => {
  store.clear();
  calls.length = 0;
  kvsCalls.length = 0;
  Object.assign(kvsFault, { set: false, get: false, delete: false, mismatch: false, policyGet: false });
  delete process.env.JANUS_POLICY;
  site = {
    isAdmin: true,
    issueTypes: [{ id: '10001', name: 'Task' }, { id: '10005', name: '[System] Incident' }],
    projects: [{ id: '1', key: 'SHIP', name: 'Shipping (secret project name)' }],
    lookupFinds: true,
    pages: [page('Payments rollback runbook', 2)],
  };
});

describe('admin resolver: healthCheck', () => {
  test('a healthy site: every row ok, read as the app, with one question asked as the admin', async () => {
    const res = await invoke();
    assert.equal(res.ok, true);
    assert.deepEqual(statuses(res), ALL_OK);
    assert.deepEqual(res.data.summary, { checked: 8, attention: 0, line: 'All 8 checks passed.' });
    assert.match(res.data.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(
      calls.map((c) => `${c.as} ${c.path.split('?')[0]}`).sort(),
      [
        'app /rest/api/3/issuetype',
        'app /rest/api/3/search/jql',
        'app /rest/api/3/search/jql',
        'app /rest/api/3/user/permission/search',
        'app /wiki/rest/api/search',
        'user /rest/api/3/mypermissions',
        'user /rest/api/3/project/search',
      ].sort(),
    );
    // The probe searches ask for one result and no fields.
    for (const c of calls.filter((x) => x.path === '/rest/api/3/search/jql')) {
      const body = JSON.parse(c.init.body);
      assert.equal(body.maxResults, 1);
      assert.equal(body.fields, undefined);
    }
  });

  test('a non-admin is refused before anything is probed, read or written', async () => {
    site.isAdmin = false;
    const res = await invoke();
    assert.deepEqual(res, { ok: false, code: 'FORBIDDEN', error: 'Only Jira administrators can view or change the Janus policy.', invalid: [] });
    assert.deepEqual(calls.map((c) => `${c.as} ${c.path.split('?')[0]}`), ['user /rest/api/3/mypermissions']);
    assert.deepEqual(kvsCalls, []);
  });

  test('if the admin check cannot be made, nothing is probed', async () => {
    site.adminCheckStatus = 500;
    const res = await invoke();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ERROR');
    assert.equal(calls.length, 1);
    assert.deepEqual(kvsCalls, []);
  });

  test("the permission lookup is asked about the admin's own account from the Forge context, never the payload's", async () => {
    await invoke({ accountId: 'acc-victim', context: { accountId: 'acc-victim' }, principal: { accountId: 'acc-victim' } });
    const lookup = calls.find((c) => c.path.startsWith('/rest/api/3/user/permission/search'));
    assert.equal(lookup.as, 'app');
    assert.equal(lookup.path, '/rest/api/3/user/permission/search?permissions=BROWSE_PROJECTS&projectKey=SHIP&accountId=acc-admin&maxResults=1');
    assert.ok(calls.every((c) => !c.path.includes('acc-victim')));
    const search = calls.find((c) => c.path.startsWith('/rest/api/3/project/search'));
    assert.deepEqual([search.as, search.path], ['user', '/rest/api/3/project/search?action=browse&maxResults=1']);
  });

  test('with no account in the context the lookup is not made and the row fails', async () => {
    const res = await invoke({ accountId: 'acc-victim' }, null);
    assert.equal(row(res, 'permission').status, 'fail');
    assert.match(row(res, 'permission').detail, /was not told which account is asking/);
    assert.ok(calls.every((c) => !c.path.startsWith('/rest/api/3/user/permission/search') && !c.path.startsWith('/rest/api/3/project/search')));
  });

  test('the lookup answering without the account is a warn (the open question about the permission search)', async () => {
    site.lookupFinds = false;
    const res = await invoke();
    assert.equal(row(res, 'permission').status, 'warn');
    assert.match(row(res, 'permission').detail, /did not find your account on SHIP/);
  });

  test('no project to test with, or the project search failing, is a warn: nothing is known to be broken', async () => {
    site.projects = [];
    assert.equal(row(await invoke(), 'permission').status, 'warn');
    site.projects = [{ key: 'not a key' }];
    assert.equal(row(await invoke(), 'permission').status, 'warn');
    site.projectSearchStatus = 500;
    const res = await invoke();
    assert.equal(row(res, 'permission').status, 'warn');
    assert.match(row(res, 'permission').detail, /\(HTTP 500\)/);
    assert.ok(calls.every((c) => !c.path.startsWith('/rest/api/3/user/permission/search')));
  });

  test('a failed probe carries the HTTP status only: nothing from the response body comes back', async () => {
    Object.assign(site, { searchStatus: 503, incidentSearchStatus: 400, confluenceStatus: 401, lookupStatus: 403 });
    const res = await invoke();
    assert.deepEqual(statuses(res), { ...ALL_OK, jira: 'fail', confluence: 'fail', runbook: 'fail', incidents: 'fail', permission: 'warn' });
    const text = JSON.stringify(res);
    for (const part of ['SECRET', 'SHIP-7', 'SQL injection', 'errorMessages']) assert.ok(!text.includes(part), part);
    assert.match(row(res, 'jira').detail, /\(HTTP 503\)/);
    assert.match(row(res, 'incidents').detail, /\(HTTP 400\)/);
    assert.match(row(res, 'confluence').detail, /\(HTTP 401\)/);
    assert.match(row(res, 'permission').detail, /\(HTTP 403\)/);
    site.issueTypeStatus = 500;
    assert.match(row(await invoke(), 'incidents').detail, /could not read the issue types \(HTTP 500\)/);
  });

  test('a request that throws is "request failed": nothing of what was thrown comes back', async () => {
    for (const throwOn of ['/rest/api/3/search/jql', '/wiki/', '/rest/api/3/issuetype', '/rest/api/3/user/permission/search', '/rest/api/3/project/search']) {
      site.throwOn = throwOn;
      const res = await invoke();
      assert.equal(res.ok, true, throwOn);
      const text = JSON.stringify(res);
      assert.ok(!text.includes('SECRET') && !text.includes('ECONNRESET'), throwOn);
      assert.ok(text.includes('(request failed)'), throwOn);
      assert.ok(res.data.rows.some((r) => r.status !== 'ok' && r.status !== 'info'), throwOn);
    }
  });

  test('the answer holds no issue, page title, project name or account id, even from replies that worked', async () => {
    const text = JSON.stringify(await invoke());
    for (const part of ['SECRET', 'SQL injection', 'Payments', 'rollback runbook', 'secret project name', 'acc-admin']) assert.ok(!text.includes(part), part);
  });

  test('a reply that is not what was asked for is not a pass', async () => {
    site.searchReply = { total: 0 };
    const res = await invoke();
    assert.equal(row(res, 'jira').status, 'fail');
    assert.equal(row(res, 'incidents').status, 'fail');
  });

  test('the storage probe writes one key, reads it back and deletes it', async () => {
    const res = await invoke();
    assert.equal(row(res, 'storage').status, 'ok');
    const probe = kvsCalls.filter(([, k]) => k.startsWith('health-probe:v1:'));
    assert.deepEqual(probe.map(([op]) => op), ['set', 'get', 'delete']);
    assert.equal(new Set(probe.map(([, k]) => k)).size, 1);
    assert.deepEqual(probeKeys(), []);
    // The key is new each time, so two admins checking at once do not share one.
    kvsCalls.length = 0;
    await invoke();
    assert.notEqual(kvsCalls.find(([, k]) => k.startsWith('health-probe:'))[1], probe[0][1]);
  });

  test('the storage probe cleans up its key whichever step fails', async () => {
    for (const [fault, step] of [['get', 'read'], ['mismatch', 'mismatch'], ['set', 'write']]) {
      Object.assign(kvsFault, { set: false, get: false, delete: false, mismatch: false, [fault]: true });
      kvsCalls.length = 0;
      assert.deepEqual(await probeStorage(), { ok: false, step }, fault);
      assert.deepEqual(probeKeys(), [], `${fault}: the key is gone`);
      assert.equal(kvsCalls.filter(([op, k]) => op === 'delete' && k.startsWith('health-probe:')).length, 1, `${fault}: delete was attempted`);
    }
    Object.assign(kvsFault, { set: false, get: true, delete: false, mismatch: false });
    const res = await invoke();
    assert.equal(row(res, 'storage').status, 'fail');
    assert.match(row(res, 'storage').detail, /could not read its test record back/);
    assert.deepEqual(probeKeys(), []);
  });

  test('a delete that fails is reported: the probe does not claim storage works', async () => {
    kvsFault.delete = true;
    assert.deepEqual(await probeStorage(), { ok: false, step: 'delete' });
    kvsFault.get = true;
    assert.deepEqual(await probeStorage(), { ok: false, step: 'read' });
  });

  test('stored policy: an invalid blocking value fails the row, and the fingerprint is still shown', async () => {
    store.set('policy:v1', { freezeWindows: 'nonsense', maxStaleDocDays: 'x' });
    const res = await invoke();
    assert.equal(row(res, 'policy').status, 'fail');
    assert.match(row(res, 'policy').detail, /every gate is blocked: the change freezes\./);
    assert.equal(row(res, 'policy-hash').status, 'ok');
    store.set('policy:v1', { maxStaleDocDays: 'x' });
    assert.equal(row(await invoke(), 'policy').status, 'warn');
  });

  test('a policy that cannot be read fails its row, and the other rows are still checked against the defaults', async () => {
    kvsFault.policyGet = true;
    const res = await invoke();
    assert.equal(res.ok, true);
    assert.deepEqual(statuses(res), { ...ALL_OK, policy: 'fail', 'policy-hash': 'warn' });
  });

  test('with the incident check off, the incident probe is not run and the row claims nothing', async () => {
    store.set('policy:v1', { ...normalizePolicy({}).policy, checkIncidents: false });
    const res = await invoke();
    assert.equal(row(res, 'incidents').status, 'info');
    assert.ok(calls.every((c) => c.path !== '/rest/api/3/issuetype'));
    assert.equal(calls.filter((c) => c.path === '/rest/api/3/search/jql').length, 1);
    assert.equal(res.data.summary.checked, 7);
  });

  test('no incident issue type: a warn with no incident projects, a fail with them', async () => {
    site.issueTypes = [{ id: '10001', name: 'Task' }];
    assert.equal(row(await invoke(), 'incidents').status, 'warn');
    store.set('policy:v1', { ...normalizePolicy({}).policy, incidentProjectKeys: ['OPS'] });
    assert.equal(row(await invoke(), 'incidents').status, 'fail');
  });

  test('runbook: none found fails, a stale one warns', async () => {
    site.pages = [];
    assert.equal(row(await invoke(), 'runbook').status, 'fail');
    site.pages = [page('Old rollback runbook', 45)];
    const res = await invoke();
    assert.equal(row(res, 'runbook').status, 'warn');
    assert.match(row(res, 'runbook').detail, /45 days old\. The limit is 30 days\./);
  });
});

describe('probes on their own', () => {
  test('each returns plain fields and never throws', async () => {
    site.throwOn = '/';
    const app = fakeRequester('app');
    assert.deepEqual(await probeJiraSearch(app), { ok: false, httpStatus: null });
    assert.deepEqual(await probeRunbooks(app), { ok: false, httpStatus: null });
    assert.deepEqual(await probeIncidents(app, normalizePolicy({}).policy), { ok: false, httpStatus: null, step: 'types' });
    assert.deepEqual(await probePermissionLookup(app, fakeRequester('user'), 'acc-admin'), { tested: false, reason: 'project-search-failed', httpStatus: null });
    for (const none of [undefined, null, '', '  ', 7]) assert.deepEqual(await probePermissionLookup(app, fakeRequester('user'), none), { tested: false, reason: 'no-account' });
  });

  test('a failed probe is exactly its status: no body, no message and no other field', async () => {
    Object.assign(site, { searchStatus: 503, incidentSearchStatus: 400, confluenceStatus: 401, lookupStatus: 403 });
    const app = fakeRequester('app');
    const policy = normalizePolicy({}).policy;
    assert.deepEqual(await probeJiraSearch(app), { ok: false, httpStatus: 503 });
    assert.deepEqual(await probeRunbooks(app), { ok: false, httpStatus: 401 });
    assert.deepEqual(await probeIncidents(app, policy), { ok: false, httpStatus: 400, step: 'search' });
    assert.deepEqual(await probePermissionLookup(app, fakeRequester('user'), 'acc-admin'), { tested: true, ok: false, httpStatus: 403, projectKey: 'SHIP' });
    site.issueTypeStatus = 500;
    assert.deepEqual(await probeIncidents(app, policy), { ok: false, httpStatus: 500, step: 'types' });
    site.projectSearchStatus = 502;
    assert.deepEqual(await probePermissionLookup(app, fakeRequester('user'), 'acc-admin'), { tested: false, reason: 'project-search-failed', httpStatus: 502 });
  });

  test('a probe that worked returns only what its row needs', async () => {
    const app = fakeRequester('app');
    assert.deepEqual(await probeJiraSearch(app), { ok: true });
    assert.deepEqual(await probeIncidents(app, normalizePolicy({}).policy), { ok: true, notApplicable: false, typeNames: ['[System] Incident'] });
    assert.deepEqual(await probePermissionLookup(app, fakeRequester('user'), 'acc-admin'), { tested: true, ok: true, found: true, projectKey: 'SHIP' });
    site.lookupFinds = false;
    assert.deepEqual(await probePermissionLookup(app, fakeRequester('user'), 'acc-admin'), { tested: true, ok: true, found: false, projectKey: 'SHIP' });
  });

  test('the runbook probe is the gate\'s own runbook read: same request, and the HTTP status is kept', async () => {
    const { fetchRunbooks } = await import('../src/lib/sources.js');
    await fetchRunbooks(fakeRequester('app'), { serviceName: null });
    await probeRunbooks(fakeRequester('app'));
    const [gateCall, probeCall] = calls.filter((c) => c.path.startsWith('/wiki/'));
    assert.equal(probeCall.path, gateCall.path);
    assert.equal(probeCall.as, 'app');
    site.confluenceStatus = 401;
    const failed = await fetchRunbooks(fakeRequester('app'), { serviceName: null });
    assert.deepEqual(failed, { ok: false, items: [], error: 'Confluence search returned HTTP 401', status: 401 });
    assert.deepEqual(await probeRunbooks(fakeRequester('app')), { ok: false, httpStatus: 401 });
    const source = readFileSync(new URL('../src/lib/sources.js', import.meta.url), 'utf8');
    const probe = source.slice(source.indexOf('export async function probeRunbooks'), source.indexOf('/**', source.indexOf('export async function probeRunbooks')));
    assert.match(probe, /await fetchRunbooks\(requester, \{ serviceName: null \}\)/);
    assert.ok(!probe.includes('requestConfluence'), 'no second copy of the request');
  });

  test('the runbook probe returns dates only: no title, id or link', async () => {
    const found = await probeRunbooks(fakeRequester('app'));
    assert.equal(found.ok, true);
    assert.deepEqual(Object.keys(found.pages[0]), ['lastUpdated']);
  });
});
