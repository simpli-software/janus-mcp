// Integration tests of the Forge glue (gate runner, MCP actions, panel resolver) against a
// fake Atlassian site. @forge/kvs and @forge/api are mocked; the engine, query builders,
// fetchers, redaction and the real @forge/resolver are used as shipped.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// The Forge bundler resolves the CommonJS default export; plain Node ESM needs it spelled out.
const RealResolver = createRequire(import.meta.url)('@forge/resolver').default;
mock.module('@forge/resolver', { defaultExport: RealResolver });

const store = new Map();
let failNextSet = false;
// Gate history faults, one per way storage can fail. Each is reset before every test.
const historyFaults = { read: false, write: false, prune: false, pin: false };
const clone = (v) => (v === undefined ? v : structuredClone(v));
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => {
        if (historyFaults.pin && k.startsWith('gate-receipt:')) throw new Error('storage down: get');
        return clone(store.get(k));
      },
      set: async (k, v) => {
        // The next write of an override record fails. Gate history writes are not affected.
        if (failNextSet && k.startsWith('override:v1:')) {
          failNextSet = false;
          throw new Error('storage down');
        }
        store.set(k, clone(v));
      },
      delete: async (k) => {
        store.delete(k);
      },
      batchDelete: async (items) => {
        if (historyFaults.prune) throw new Error('storage down: batchDelete');
        assert.ok(items.length <= 25, 'a batch holds at most 25 keys');
        for (const { key } of items) store.delete(key);
        return { successfulKeys: items, failedKeys: [] };
      },
      // All or nothing, like the real transaction: nothing is stored unless execute succeeds.
      transact: () => {
        const sets = [];
        const t = {
          set: (k, v) => (sets.push([k, clone(v)]), t),
          execute: async () => {
            if (historyFaults.write) throw new Error('storage down: transaction');
            for (const [k, v] of sets) store.set(k, v);
          },
        };
        return t;
      },
      delete: async (k) => void store.delete(k),
      query: () => {
        let prefix = '';
        const q = {
          where: (_f, c) => ((prefix = c.beginsWith), q),
          limit: () => q,
          cursor: () => q,
          getMany: async () => {
            if (historyFaults.read && prefix.startsWith('gate-run:')) throw new Error('storage down: query');
            return { results: [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: clone(value) })) };
          },
        };
        return q;
      },
    },
  },
});

// Fake site state, reset per test.
let site;
const calls = [];
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
const param = (path, name) => new URLSearchParams(path.split('?')[1] || '').get(name);
const projectOf = (issueKey) => issueKey.split('-')[0];

function fakeRequester(as) {
  const pathOf = (r) => r.value_ ?? String(r);
  return {
    async requestJira(r, init = {}) {
      const path = pathOf(r);
      calls.push({ as, path, init });
      if (site.explode) throw new Error(site.explode);
      // What Forge raises for a user who has not authorised the app (@forge/api NeedsAuthenticationError).
      if (site.needsConsent && as === 'user') throw Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR', status: 401 });
      if (site.explodeSearch && path === '/rest/api/3/search/jql') throw new Error(site.explodeSearch);
      if (path === '/rest/api/3/serverInfo') return json(200, { baseUrl: 'https://demo.atlassian.net' });
      if (path === '/rest/api/3/issuetype') return json(200, site.issueTypes);
      if (/^\/rest\/api\/3\/project\/[^/]+\/versions$/.test(path)) {
        if (site.versionsHang) await new Promise(() => {});
        if (site.versionsDown) return json(500, {});
        return json(200, site.versionsReply ?? site.versions.map((name, i) => ({ id: String(10000 + i), name })));
      }
      if (path === '/rest/api/3/search/jql') {
        const { jql, nextPageToken, maxResults } = JSON.parse(init.body);
        if (/^(project in .* AND )?issuetype in/.test(jql)) {
          return site.incidentsDown ? json(500, {}) : json(200, { issues: site.incidents, isLast: true });
        }
        if (site.jiraDown) return json(503, {});
        if (site.searchReply) return json(200, site.searchReply);
        const start = Number(nextPageToken || 0);
        const page = site.issues.slice(start, start + maxResults);
        const more = start + maxResults < site.issues.length;
        return json(200, { issues: page, ...(more ? { nextPageToken: String(start + maxResults) } : { isLast: true }) });
      }
      if (path === '/rest/api/3/issue/bulkfetch') {
        if (site.bulkfetchDown) return json(500, {});
        if (site.bulkfetchReply) return json(200, site.bulkfetchReply);
        const { issueIdsOrKeys } = JSON.parse(init.body);
        const mayBrowse = (k) =>
          mcpCaller === null || as !== 'user' || ((site.grants.BROWSE_PROJECTS[projectOf(k)] || []).includes(mcpCaller) && (!site.securityLevel.includes(k) || mcpCaller === 'acc-sec'));
        return json(200, { issues: issueIdsOrKeys.filter((k) => !site.hiddenFromViewer.includes(k) && mayBrowse(k)).map((key) => ({ key })) });
      }
      if (/^\/rest\/api\/3\/project\/[^/?]+$/.test(path)) {
        if (site.explodeProject) throw new Error('ECONNRESET');
        const key = path.split('/')[5];
        return site.unreadableProjects.includes(key) ? json(site.unreadableStatus, {}) : json(200, { key });
      }
      if (path.startsWith('/rest/api/3/mypermissions')) {
        if (site.myPermissionsDown) return json(500, {});
        const asked = param(path, 'permissions');
        // What the calling user holds, when a test sets it. Unset: only Edit Issues is answered.
        if (site.userPerms && asked !== 'EDIT_ISSUES') {
          if (site.userPermsDown) return json(401, {});
          if (site.userPermsMalformed) return json(200, { permissions: {} });
          return json(200, { permissions: { [asked]: { havePermission: site.userPerms[asked] === true } } });
        }
        return json(200, { permissions: { EDIT_ISSUES: { havePermission: site.viewerCanEdit } } });
      }
      if (path.startsWith('/rest/api/3/user/permission/search')) {
        if (site.permissionLookupDown) return json(403, {});
        const accountId = param(path, 'accountId');
        const issueKey = param(path, 'issueKey');
        const project = issueKey ? projectOf(issueKey) : param(path, 'projectKey');
        const permission = param(path, 'permissions');
        let ok = (site.grants[permission]?.[project] || []).includes(accountId);
        if (issueKey && site.securityLevel.includes(issueKey)) ok = ok && accountId === 'acc-sec';
        return json(200, ok ? [{ accountId }] : site.lookupReturnsOthers ? [{ accountId: 'someone-else' }] : []);
      }
      if (path.startsWith('/rest/api/3/issue/') && path.endsWith('/comment')) {
        if (site.commentsDown) return json(403, {});
        site.comments.push({ as, issueKey: path.split('/')[5], body: JSON.parse(init.body).body });
        return json(201, { id: 'c1' });
      }
      if (path.startsWith('/rest/api/3/issue/')) {
        const key = path.split('/')[5].split('?')[0];
        const issue = site.gated[key];
        return issue ? json(200, { key, fields: issue }) : json(404, {});
      }
      return json(404, {});
    },
    async requestConfluence(r) {
      calls.push({ as, path: pathOf(r) });
      if (site.confluenceDown) return json(401, {});
      return json(200, { _links: { base: 'https://demo.atlassian.net/wiki' }, results: site.pages });
    },
  };
}

mock.module('@forge/api', {
  defaultExport: { asApp: () => fakeRequester('app'), asUser: () => fakeRequester('user') },
  namedExports: { route: (await import('@forge/api')).route },
});

const actions = await import('../src/mcp/actions.js');
const { getPolicyRules } = actions;
// While an MCP action runs, `mcpCaller` is the invoking account: the fake answers "can this
// user see the issue" (bulkfetch as the user) from the same grants the app-side lookup uses.
let mcpCaller = null;
const asInvoker = (fn) => async (payload, ctx) => {
  mcpCaller = ctx?.principal?.accountId ?? ctx?.accountId ?? null;
  try {
    return await fn(payload, ctx);
  } finally {
    mcpCaller = null;
  }
};
const evaluateReleaseGate = asInvoker(actions.evaluateReleaseGate);
const recordGateOverride = asInvoker(actions.recordGateOverride);
const { handler: panel } = await import('../src/resolvers/index.js');
const { recordOverride } = await import('../src/lib/gate.js');
const { savePolicy, saveFreezeWindows, resetPolicy } = await import('../src/lib/store.js');
const { validate: validateTransition } = await import('../src/workflow/validator.js');
const { pageUrl } = await import('../src/lib/sources.js');

const issue = (key, over = {}) => ({
  key,
  fields: { summary: `${key} summary`, priority: { name: 'Medium' }, labels: [], components: [], status: { statusCategory: { key: 'new' } }, ...over },
});
const page = (title, lastModified, type = 'page') => ({ content: { id: title, type, title, _links: { webui: `/spaces/OPS/pages/${title}` } }, lastModified });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const SECURITY_BUG = issue('SHIP-7', { summary: 'SQL injection in refund endpoint', labels: ['security-critical'] });
const asCaller = (accountId) => ({ principal: { accountId } });
const DEV = asCaller('acc-dev'); // browses and edits SHIP
const ADMIN = asCaller('acc-admin'); // also administers SHIP
const invokePanel = (functionKey, payload, accountId = 'acc-dev') =>
  panel({ call: { functionKey, payload }, context: { extension: { issue: { key: 'SHIP-1' } } } }, { principal: { accountId } });
const searches = () => calls.filter((c) => c.path === '/rest/api/3/search/jql');
// Stored records by kind. A gate run may write history, so "no override was stored" is
// asked of the override keys, not of the whole store.
const stored = (prefix) => [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
const overridesStored = () => stored('override:v1:');
const runsStored = () => stored('gate-run:v1:');
const receiptsStored = () => stored('gate-receipt:v1:');
const blockerSearches = () => searches().filter((c) => !c.init.body.includes('issuetype in'));

beforeEach(() => {
  store.clear();
  calls.length = 0;
  failNextSet = false;
  Object.assign(historyFaults, { read: false, write: false, prune: false, pin: false });
  delete process.env.JANUS_POLICY;
  site = {
    issues: [],
    incidents: [],
    issueTypes: [{ id: '10001', name: 'Task' }, { id: '10005', name: '[System] Incident' }, { id: '10009', name: '[System] Post-incident review' }],
    pages: [page('Payments rollback runbook', daysAgo(2))],
    versions: ['v2.4.0'],
    gated: { 'SHIP-1': { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] } },
    grants: {
      BROWSE_PROJECTS: { SHIP: ['acc-dev', 'acc-admin', 'acc-sec'], OPS: ['acc-admin'] },
      EDIT_ISSUES: { SHIP: ['acc-dev', 'acc-admin'] },
      ADMINISTER_PROJECTS: { SHIP: ['acc-admin'] },
    },
    securityLevel: [],
    hiddenFromViewer: [],
    unreadableProjects: [],
    unreadableStatus: 404,
    viewerCanEdit: true,
    comments: [],
  };
});

describe('evaluate-release-gate action', () => {
  test('clean release passes with score 100, read as the app', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.score, 100);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.scope, { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: 'v2.4.0', serviceName: 'payments' });
    assert.ok(calls.length > 0 && calls.filter((c) => !c.path.startsWith('/rest/api/3/mypermissions') && c.path !== '/rest/api/3/issue/bulkfetch').every((c) => c.as === 'app'));
  });

  test('derives release and service from the issue', async () => {
    await evaluateReleaseGate({ projectKey: 'SHIP-1' }, DEV);
    assert.match(JSON.parse(blockerSearches()[0].init.body).jql, /fixVersion = "v2.4.0"/);
    const cql = calls.find((c) => c.path.startsWith('/wiki/'));
    assert.match(decodeURIComponent(cql.path), /title ~ "payments"/);
  });

  test("the issue's own release and service win: a caller cannot narrow the check to hide a failure", async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })];
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'nothing-here', releaseTag: 'v0.0.0' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'NO_ACTIVE_INCIDENTS']);
    assert.equal(r.scope.serviceName, 'payments');
    assert.equal(r.scope.releaseTag, 'v2.4.0');
    assert.doesNotMatch(JSON.parse(blockerSearches()[0].init.body).jql, /v0\.0\.0/);
  });

  test('an issue with no release or service is checked wide; caller values cannot narrow it', async () => {
    site.gated['SHIP-1'] = { labels: [], components: [], fixVersions: [] };
    site.issues = [SECURITY_BUG];
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:search'] })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'payments', releaseTag: 'v0.0.0' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'NO_ACTIVE_INCIDENTS']);
    assert.deepEqual(r.scope, { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: null, serviceName: null });
    assert.deepEqual(r.warnings.map((w) => w.rule), ['SCOPE', 'SCOPE']);
    assert.match(r.warnings[0].message, /was ignored/);
    assert.doesNotMatch(JSON.parse(blockerSearches()[0].init.body).jql, /fixVersion/);
  });

  test('repeating the issue\'s own values raises no warning', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'payments', releaseTag: 'v2.4.0' }, DEV);
    assert.deepEqual(r.warnings, []);
  });

  test('if the gated issue cannot be read, the gate is blocked and caller values are not used instead', async () => {
    delete site.gated['SHIP-1'];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'nothing-here', releaseTag: 'v0.0.0' }, DEV);
    assert.equal(r.error, 'GATE_ERROR');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(searches().length, 0);
  });

  test('a project-level gate uses the caller scope as given', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v9', serviceName: 'search' }, DEV);
    assert.deepEqual(r.scope, { projectKey: 'SHIP', issueKey: null, releaseTag: 'v9', serviceName: 'search' });
    assert.equal(r.target, 'release:SHIP:v9');
  });

  test('incident search uses the incident type id, not the post-incident review type', async () => {
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const search = searches().find((c) => c.init.body.includes('issuetype in'));
    assert.match(JSON.parse(search.init.body).jql, /^issuetype in \(10005\)/);
  });

  test('incidentProjectKeys from stored policy narrows the incident search', async () => {
    store.set('policy:v1', { incidentProjectKeys: ['OPS'] });
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const search = searches().find((c) => c.init.body.includes('issuetype in'));
    assert.match(JSON.parse(search.init.body).jql, /^project in \("OPS"\) AND issuetype in/);
  });

  test('open security blocker blocks; the caller sees the summary of an issue they can browse', async () => {
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.failedRules[0].rule, 'NO_OPEN_BLOCKERS');
    assert.deepEqual(r.evidenceLinks[0], {
      rule: 'NO_OPEN_BLOCKERS',
      label: 'SHIP-7: SQL injection in refund endpoint',
      url: 'https://demo.atlassian.net/browse/SHIP-7',
    });
    assert.equal(r.evidenceRedacted, true); // the runbook title is always withheld
  });

  test('an issue under a security level still blocks, but its summary is withheld', async () => {
    site.issues = [SECURITY_BUG];
    site.securityLevel = ['SHIP-7'];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.evidenceLinks[0].label, 'SHIP-7');
    assert.ok(!JSON.stringify(r).includes('SQL injection'));
    const sec = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-sec'));
    assert.equal(sec.evidenceLinks[0].label, 'SHIP-7: SQL injection in refund endpoint');
  });

  test('an incident in a project the caller cannot browse blocks with key and severity only', async () => {
    site.incidents = [issue('OPS-3', { summary: 'Card processor outage', priority: { name: 'Highest' }, labels: ['service:payments'] })];
    const dev = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(dev.verdict, 'BLOCK');
    assert.equal(dev.failedRules[0].rule, 'NO_ACTIVE_INCIDENTS');
    assert.equal(dev.evidenceLinks[0].label, 'OPS-3 [P1]');
    assert.ok(!JSON.stringify(dev).includes('Card processor'));
    const admin = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, ADMIN);
    assert.match(admin.evidenceLinks[0].label, /Card processor outage/);
  });

  test('incidents for other services do not block; a component matches like a label', async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:search'] })];
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'PASS');
    site.incidents = [issue('OPS-4', { priority: { name: 'Highest' }, components: [{ name: 'payments' }] })];
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'BLOCK');
  });

  test('a caller without Browse Projects is refused and learns nothing', async () => {
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-outsider'));
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(r.verdict, 'BLOCK');
    assert.ok(!JSON.stringify(r).includes('SHIP-7'));
    assert.equal(searches().length, 0);
  });

  test('the access check is for the requested project, not any project', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'OPS' }, DEV); // DEV browses SHIP only
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(searches().length, 0);
    await evaluateReleaseGate({ projectKey: 'SHIP' }, DEV);
    const lookup = calls.filter((c) => c.path.startsWith('/rest/api/3/user/permission/search')).at(-1);
    assert.equal(param(lookup.path, 'projectKey'), 'SHIP');
    assert.equal(param(lookup.path, 'permissions'), 'BROWSE_PROJECTS');
  });

  test('an unidentified caller is refused before any call is made', async () => {
    site.issues = [SECURITY_BUG];
    for (const ctx of [undefined, {}, { principal: {} }, { principal: { accountId: '  ' } }]) {
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, ctx);
      assert.equal(r.error, 'FORBIDDEN');
      assert.equal(r.verdict, 'BLOCK');
    }
    assert.equal(calls.length, 0);
  });

  test('identity comes from the platform context; an account id in the payload is ignored', async () => {
    site.issues = [SECURITY_BUG];
    const spoof = { issueKey: 'SHIP-1', context: { accountId: 'acc-dev', principal: { accountId: 'acc-dev' } }, accountId: 'acc-dev' };
    assert.equal((await evaluateReleaseGate(spoof, undefined)).error, 'FORBIDDEN');
    assert.equal((await evaluateReleaseGate(spoof, asCaller('acc-outsider'))).error, 'FORBIDDEN');
    assert.equal(searches().length, 0);
  });

  test('if the permission lookup fails, the caller is refused', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    site.bulkfetchDown = true; // the caller's own check cannot answer either
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(searches().length, 0);
  });

  test('a lookup that returns a different account is not a match', async () => {
    site.lookupReturnsOthers = true;
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-outsider'))).error, 'FORBIDDEN');
  });

  test('pagination: sends the page token, reads every page, finds a blocker on the last one', async () => {
    site.issues = [...Array.from({ length: 250 }, (_, i) => issue(`SHIP-${100 + i}`)), SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.failedRules[0].rule, 'NO_OPEN_BLOCKERS');
    assert.deepEqual(blockerSearches().map((c) => JSON.parse(c.init.body).nextPageToken), [undefined, '100', '200']);
  });

  test('pagination stops when the reply says it is the last page', async () => {
    site.searchReply = { issues: [], nextPageToken: 'stale', isLast: true };
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(blockerSearches().length, 1);
  });

  test('more open issues than the read cap fails closed instead of passing on a partial read', async () => {
    site.issues = Array.from({ length: 1001 }, (_, i) => issue(`SHIP-${100 + i}`));
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[0].code, 'SOURCE_UNAVAILABLE');
    assert.match(r.failedRules[0].message, /more than 1000/);
  });

  test('a search reply with no issue list is unreadable, not empty', async () => {
    site.searchReply = { total: 0 };
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[0].code, 'SOURCE_UNAVAILABLE');
  });

  test('stale runbook warns; the page title is withheld, and the link is built from the page id alone', async () => {
    // Confluence's own link carries the title in its path. It must not be passed on.
    site.pages = [{ content: { id: '424242', type: 'page', title: 'MARKER-TITLE rollback runbook', _links: { webui: '/spaces/OPS/pages/424242/MARKER-TITLE+rollback+runbook', tinyui: '/x/MARKER' } }, lastModified: daysAgo(45) }];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.score, 85);
    assert.equal(r.evidenceLinks[0].url, 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=424242');
    assert.equal(r.evidenceLinks[0].label, 'Runbook page (45 day(s) old)');
    assert.doesNotMatch(JSON.stringify(r), /MARKER/);
    // The panel gets the same link.
    const viaPanel = (await invokePanel('evaluate')).data;
    assert.doesNotMatch(JSON.stringify(viaPanel), /MARKER/);
    assert.match(JSON.stringify(viaPanel), /viewpage\.action\?pageId=424242/);
  });

  test('a page whose id is not a number gets no link, and no Confluence site address means no link', async () => {
    assert.equal(pageUrl('https://demo.atlassian.net/wiki', '424242'), 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=424242');
    assert.equal(pageUrl('https://demo.atlassian.net/wiki', 424242), 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=424242');
    for (const id of ['Payments rollback runbook', '42/../x', '42?x=1', '42&title=x', ' 42', '', null, undefined]) {
      assert.equal(pageUrl('https://demo.atlassian.net/wiki', id), null, JSON.stringify(id));
    }
    for (const base of ['', null, undefined, 'http://demo.atlassian.net/wiki', 'javascript:alert(1)', '//demo.atlassian.net/wiki', 'demo.atlassian.net/wiki']) {
      assert.equal(pageUrl(base, '424242'), null, JSON.stringify(base));
    }
    site.pages = [page('Payments rollback runbook', daysAgo(45))];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'WARN');
    assert.deepEqual(r.evidenceLinks.filter((l) => l.rule === 'RUNBOOK_FRESHNESS').map((l) => l.url), []);
  });

  test('a blog post is not a runbook', async () => {
    site.pages = [page('Payments rollback runbook', daysAgo(1), 'blogpost')];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[2].code, 'NO_RUNBOOK');
  });

  test('a site with no incident issue type warns until an admin turns the incident check off', async () => {
    site.issueTypes = [{ id: '10001', name: 'Task' }];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.rules[1].code, 'NO_INCIDENT_TYPE');
    assert.equal(r.warnings[0].rule, 'NO_ACTIVE_INCIDENTS');

    store.set('policy:v1', { checkIncidents: false });
    calls.length = 0;
    const off = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(off.verdict, 'PASS');
    assert.equal(off.rules[1].code, 'INCIDENT_CHECK_OFF');
    assert.equal(calls.filter((c) => c.path === '/rest/api/3/issuetype').length, 0);
  });

  test('a misspelt incident type name cannot hide a P1: the gate warns instead of passing', async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })];
    store.set('policy:v1', { incidentIssueTypes: ['Incidnet'] });
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.rules[1].code, 'NO_INCIDENT_TYPE');
  });

  test('with incident projects configured, a missing incident type is a failed read, not a pass', async () => {
    site.issueTypes = [{ id: '10001', name: 'Task' }];
    store.set('policy:v1', { incidentProjectKeys: ['OPS'] });
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[1].code, 'SOURCE_UNAVAILABLE');
    assert.match(r.failedRules[0].message, /no incident issue type is visible/);
  });

  test('each unreadable source fails closed', async () => {
    for (const [flag, rule] of [['jiraDown', 'NO_OPEN_BLOCKERS'], ['incidentsDown', 'NO_ACTIVE_INCIDENTS'], ['confluenceDown', 'RUNBOOK_FRESHNESS']]) {
      site[flag] = true;
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.equal(r.verdict, 'BLOCK', flag);
      assert.deepEqual(r.failedRules.map((f) => f.rule), [rule]);
      assert.match(r.failedRules[0].message, /Could not verify/);
      site[flag] = false;
    }
  });

  test('stored policy reaches the engine and changes the verdict', async () => {
    site.jiraDown = true;
    store.set('policy:v1', { failClosed: false });
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'WARN');
    site.jiraDown = false;
    site.issues = [SECURITY_BUG];
    store.set('policy:v1', { maxOpenBlockers: 1 });
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'WARN');
  });

  test('bad input returns INVALID_INPUT with a BLOCK verdict and makes no calls', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'SHIP" OR 1=1' }, DEV);
    assert.equal(r.error, 'INVALID_INPUT');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(calls.length, 0);
  });

  test('an unexpected failure returns a generic message, never the internal error text', async () => {
    site.explode = 'ECONNRESET token=abc123 internal-host.example';
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.ok(!JSON.stringify(r).includes('abc123'));
    assert.ok(!JSON.stringify(r).includes('internal-host'));
  });
});

describe('error text', () => {
  test('a thrown network error inside a source read is reported generically in the rule message', async () => {
    site.explodeSearch = 'ECONNRESET token=abc123 internal-host.example';
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.match(r.failedRules[0].message, /Could not verify: jira lookup failed \(request failed\)/);
    assert.ok(!JSON.stringify(r).includes('abc123'));
    const viaPanel = await invokePanel('evaluate');
    assert.ok(!JSON.stringify(viaPanel).includes('abc123'));
  });
});

describe('get-policy-rules action', () => {
  test('JANUS_POLICY variable is applied, stored policy wins over it', async () => {
    process.env.JANUS_POLICY = JSON.stringify({ maxStaleDocDays: 1, requireRollbackRunbook: false });
    store.set('policy:v1', { requireRollbackRunbook: true });
    const { policy } = await getPolicyRules();
    assert.equal(policy.maxStaleDocDays, 1);
    assert.equal(policy.requireRollbackRunbook, true);
  });

  test('only JANUS_POLICY is read: the variable under the old product name changes nothing', async () => {
    // Built from parts, so this file does not contain the old name.
    const oldName = `${['SHIP', 'FENCE'].join('')}_POLICY`;
    const defaults = await getPolicyRules();
    assert.equal(defaults.policy.maxStaleDocDays, 30);
    assert.equal(defaults.policy.requireRollbackRunbook, true);
    try {
      for (const value of [JSON.stringify({ maxStaleDocDays: 1, requireRollbackRunbook: false, failClosed: false }), '{not json']) {
        process.env[oldName] = value;
        const out = await getPolicyRules();
        assert.deepEqual(out.policy, defaults.policy, value);
        assert.deepEqual(out.invalidStoredKeys, [], value);
        assert.deepEqual(out.blockingStoredKeys, [], value);
      }
      // The new name, set to the same value, is what is read.
      process.env.JANUS_POLICY = JSON.stringify({ maxStaleDocDays: 1 });
      assert.equal((await getPolicyRules()).policy.maxStaleDocDays, 1);
    } finally {
      delete process.env[oldName];
    }
  });

  test('a JANUS_POLICY that cannot be read keeps the strict defaults and reports the two fail-closed keys as blocking', async () => {
    for (const value of ['{not json', '[]', '"text"', '7', 'null', 'true', '  ']) {
      process.env.JANUS_POLICY = value;
      const out = await getPolicyRules();
      assert.equal(out.policy.maxStaleDocDays, 30, value);
      assert.equal(out.policy.failClosed, true, value);
      assert.deepEqual(out.policy.freezeWindows, [], value);
      assert.deepEqual(out.blockingStoredKeys, ['freezeWindows', 'maxUnfinishedIssues'], value);
      assert.deepEqual(out.invalidStoredKeys, ['freezeWindows', 'maxUnfinishedIssues'], value);
    }
    process.env.JANUS_POLICY = '{}';
    assert.deepEqual((await getPolicyRules()).blockingStoredKeys, []);
  });
});

describe('a JANUS_POLICY variable that is not a JSON object', () => {
  const variableWarning = (r) => r.warnings.filter((w) => w.rule === 'POLICY_CONFIG');
  const freezeInVariable = () => JSON.stringify({ freezeWindows: [freeze('holiday', -1, 1, 'Holiday freeze')], maxUnfinishedIssues: 0 });

  test('it does not turn the new rules off: both block with POLICY_INVALID and a warning says the variable could not be read', async () => {
    // The intended value: a freeze is active. One typo later it must not read as "no freeze".
    process.env.JANUS_POLICY = freezeInVariable();
    assert.equal(ruleOf(await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV), 'CHANGE_FREEZE').code, 'FREEZE_ACTIVE');
    for (const value of [`${freezeInVariable()}}`, freezeInVariable().slice(1), '[1, 2]', '"off"', '0', 'null']) {
      process.env.JANUS_POLICY = value;
      for (const input of [{ issueKey: 'SHIP-1' }, { projectKey: 'SHIP' }]) {
        const r = await evaluateReleaseGate(input, DEV);
        const label = `${value.slice(0, 20)} ${JSON.stringify(input)}`;
        assert.equal(r.verdict, 'BLOCK', label);
        assert.deepEqual(r.failedRules.map((f) => f.rule), ['CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE'], label);
        assert.deepEqual([ruleOf(r, 'CHANGE_FREEZE').code, ruleOf(r, 'RELEASE_SCOPE_COMPLETE').code], ['POLICY_INVALID', 'POLICY_INVALID'], label);
        assert.equal(variableWarning(r).length, 1, label);
        assert.match(variableWarning(r)[0].message, /^The JANUS_POLICY variable could not be read: it is not a JSON object\./, label);
        assert.ok(!JSON.stringify(r).includes('Holiday freeze'), label); // the unreadable text is never echoed
      }
    }
  });

  test('the keys that already had strict defaults keep them', async () => {
    process.env.JANUS_POLICY = '{"maxStaleDocDays": 400, "requireRollbackRunbook": false,';
    site.pages = [page('Payments rollback runbook', daysAgo(45))];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(ruleOf(r, 'RUNBOOK_FRESHNESS').code, 'STALE_RUNBOOK'); // the default 30 days, not the 400 in the broken text
    const { policy } = await getPolicyRules();
    assert.deepEqual([policy.maxStaleDocDays, policy.requireRollbackRunbook, policy.failClosed, policy.allowOverrides], [30, true, true, true]);
  });

  test('it cannot be overridden, the validator refuses the transition, and a readable variable raises no warning', async () => {
    process.env.JANUS_POLICY = '{not json';
    site.issues = [SECURITY_BUG];
    assert.equal((await invokePanel('evaluate')).data.canOverride, false);
    assert.equal((await invokePanel('override', OVERRIDE)).ok, false);
    assert.equal((await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN)).error, 'INVALID_OVERRIDE');
    assert.equal(overridesStored().length, 0); // a gate run may write history, so this asks for override records
    assert.equal(site.comments.length, 0);
    assert.equal((await validateTransition({ issue: { id: '1', key: 'SHIP-1' } })).result, false);
    site.issues = [];
    for (const readable of ['{}', '{"maxStaleDocDays":14}', undefined]) {
      if (readable === undefined) delete process.env.JANUS_POLICY;
      else process.env.JANUS_POLICY = readable;
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.equal(r.verdict, 'PASS', String(readable));
      assert.deepEqual(r.warnings, [], String(readable));
    }
  });

  test('Save policy repairs the limit and not the windows; the explicit clear unblocks them; the warning stays until the variable is fixed', async () => {
    process.env.JANUS_POLICY = '{not json';
    await savePolicy({}, { by: 'acc-admin' });
    const saved = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(saved.verdict, 'BLOCK');
    assert.deepEqual([ruleOf(saved, 'CHANGE_FREEZE').code, ruleOf(saved, 'RELEASE_SCOPE_COMPLETE').code], ['POLICY_INVALID', 'RELEASE_SCOPE_NOT_CHECKED']);
    await new Promise((resolve) => setTimeout(resolve, 3));
    await saveFreezeWindows({ op: 'clear-invalid' }, { by: 'acc-admin' });
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'PASS');
    assert.deepEqual([ruleOf(r, 'CHANGE_FREEZE').code, ruleOf(r, 'RELEASE_SCOPE_COMPLETE').code], ['OK', 'RELEASE_SCOPE_NOT_CHECKED']);
    assert.equal(variableWarning(r).length, 1);
    // Each step that unblocked a rule left its own record, and no record repeats the marker text.
    const history = [...store.entries()].filter(([k]) => k.startsWith('policy-history:v1:')).map(([, v]) => v).sort((x, y) => x.at.localeCompare(y.at));
    assert.deepEqual(history.map((h) => [h.action, h.changes]), [
      ['save', [{ key: 'maxUnfinishedIssues', change: 'invalid-replaced', was: 'text', to: null }]],
      ['clear-invalid', [{ key: 'freezeWindows', change: 'invalid-replaced', was: 'text', to: [] }]],
    ]);
  });
});

describe('a stored policy record that is not an object (damaged storage)', () => {
  const storageWarning = (r) => r.warnings.filter((w) => w.rule === 'POLICY_CONFIG');

  test('it does not turn the new rules off: both block with POLICY_INVALID and a warning says the stored policy could not be read', async () => {
    for (const record of ['garbage', '', 0, 42, false, true, [], ['x']]) {
      store.clear();
      store.set('policy:v1', record);
      for (const input of [{ issueKey: 'SHIP-1' }, { projectKey: 'SHIP' }]) {
        const r = await evaluateReleaseGate(input, DEV);
        const label = `${JSON.stringify(record)} ${JSON.stringify(input)}`;
        assert.equal(r.verdict, 'BLOCK', label);
        assert.deepEqual(r.failedRules.map((f) => f.rule), ['CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE'], label);
        assert.deepEqual([ruleOf(r, 'CHANGE_FREEZE').code, ruleOf(r, 'RELEASE_SCOPE_COMPLETE').code], ['POLICY_INVALID', 'POLICY_INVALID'], label);
        assert.equal(storageWarning(r).length, 1, label);
        assert.match(storageWarning(r)[0].message, /^The stored policy could not be read: the storage record is damaged\./, label);
        assert.ok(!JSON.stringify(r).includes('garbage'), label);
      }
    }
  });

  test('nothing stored, or an object, raises no warning and blocks nothing', async () => {
    for (const record of [undefined, null, {}, { maxStaleDocDays: 14 }]) {
      store.clear();
      if (record !== undefined) store.set('policy:v1', record);
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.equal(r.verdict, 'PASS', JSON.stringify(record));
      assert.deepEqual(r.warnings, [], JSON.stringify(record));
    }
  });

  test('the keys that already had strict defaults keep them, and overrides are refused', async () => {
    store.set('policy:v1', 'garbage');
    site.pages = [page('Payments rollback runbook', daysAgo(45))];
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(ruleOf(r, 'RUNBOOK_FRESHNESS').code, 'STALE_RUNBOOK');
    assert.equal(ruleOf(r, 'NO_OPEN_BLOCKERS').code, 'OPEN_BLOCKERS');
    assert.equal((await invokePanel('evaluate')).data.canOverride, false);
    assert.equal((await invokePanel('override', OVERRIDE)).ok, false);
    assert.equal((await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN)).error, 'INVALID_OVERRIDE');
    assert.equal(site.comments.length, 0);
    assert.equal(store.get('policy:v1'), 'garbage');
    assert.equal((await validateTransition({ issue: { id: '1', key: 'SHIP-1' } })).result, false);
  });

  test('a damaged record and an unreadable variable each get their own warning', async () => {
    store.set('policy:v1', 'garbage');
    process.env.JANUS_POLICY = '{not json';
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(storageWarning(r).length, 2);
    assert.match(storageWarning(r)[0].message, /^The JANUS_POLICY variable could not be read/);
    assert.match(storageWarning(r)[1].message, /^The stored policy could not be read/);
  });

  test('Save policy, the clear and the reset repair it, and the warning goes once the record is an object again', async () => {
    store.set('policy:v1', 'garbage');
    await savePolicy({}, { by: 'acc-admin' });
    const saved = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.deepEqual([ruleOf(saved, 'CHANGE_FREEZE').code, ruleOf(saved, 'RELEASE_SCOPE_COMPLETE').code], ['POLICY_INVALID', 'RELEASE_SCOPE_NOT_CHECKED']);
    assert.deepEqual(saved.warnings, []);
    await saveFreezeWindows({ op: 'clear-invalid' }, { by: 'acc-admin' });
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'PASS');

    store.clear();
    store.set('policy:v1', 'garbage');
    await resetPolicy({ by: 'acc-admin' });
    const reset = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(reset.verdict, 'PASS');
    assert.deepEqual(reset.warnings, []);
    assert.equal([...store.keys()].filter((k) => k.startsWith('policy-history:v1:')).length, 1);
  });
});

describe('record-gate-override action', () => {
  const req = { issueKey: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 };

  test('a project admin records one: audit comment, stored record, PASS (OVERRIDDEN)', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.recorded, true);
    assert.equal(out.recordedBy, 'acc-admin');
    assert.deepEqual(out.covers, [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }]);
    assert.equal(site.comments.length, 1);
    assert.equal(site.comments[0].issueKey, 'SHIP-1');
    const comment = JSON.stringify(site.comments[0].body);
    assert.match(comment, /CAB approved emergency fix/);
    assert.match(comment, /"type":"mention","attrs":\{"id":"acc-admin"\}/);
    assert.equal(overridesStored().length, 1);
    assert.equal(overridesStored()[0].recordedBy, 'acc-admin');
    assert.equal(overridesStored()[0].target, 'SHIP-1');
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(r.rawVerdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.override.approver, 'Ana Lead');
    assert.equal(r.override.recordedBy, 'acc-admin');
  });

  test('a developer with Edit Issues but not Administer Projects cannot self-approve through MCP', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride(req, DEV);
    assert.equal(out.error, 'FORBIDDEN');
    assert.equal('verdict' in out, false);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
    assert.equal(searches().length, 0);
    const lookup = calls.find((c) => c.path.startsWith('/rest/api/3/user/permission/search'));
    assert.equal(param(lookup.path, 'permissions'), 'ADMINISTER_PROJECTS');
    assert.equal(param(lookup.path, 'issueKey'), 'SHIP-1');
  });

  test('policy can turn MCP overrides off entirely', async () => {
    site.issues = [SECURITY_BUG];
    store.set('policy:v1', { allowMcpOverrides: false });
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'FORBIDDEN');
    assert.match(out.message, /turned off by policy/);
    assert.equal(store.size, 1); // only the policy
    assert.equal(site.comments.length, 0);
  });

  test('the override stops applying when a new blocker appears', async () => {
    site.issues = [SECURITY_BUG];
    await recordGateOverride(req, ADMIN);
    site.issues = [SECURITY_BUG, issue('SHIP-8', { priority: { name: 'Highest' } })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.override, null);
  });

  test('an outage cannot be overridden, and an override does not survive a later outage', async () => {
    site.confluenceDown = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.equal(site.comments.length, 0);

    site.confluenceDown = false;
    site.issues = [SECURITY_BUG];
    assert.equal((await recordGateOverride(req, ADMIN)).recorded, true);
    site.jiraDown = true;
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'BLOCK');
  });

  test('refuses when the gate is not blocked', async () => {
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.match(out.message, /not blocked/);
    assert.equal(overridesStored().length, 0);
    assert.equal(site.comments.length, 0);
  });

  test('refuses anonymous callers before any call is made; payload identity is ignored', async () => {
    site.issues = [SECURITY_BUG];
    const spoof = { ...req, context: { accountId: 'acc-admin', principal: { accountId: 'acc-admin' } } };
    assert.equal((await recordGateOverride(spoof, undefined)).error, 'FORBIDDEN');
    assert.equal(calls.length, 0);
    assert.equal((await recordGateOverride(spoof, DEV)).error, 'FORBIDDEN');
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('refuses when the permission lookup itself fails', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'FORBIDDEN');
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('rejects hours over the policy maximum', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride({ ...req, expiresHours: 500 }, ADMIN);
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.equal(overridesStored().length, 0);
    assert.equal(site.comments.length, 0);
  });

  test('no audit comment, no override', async () => {
    site.issues = [SECURITY_BUG];
    site.commentsDown = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal(overridesStored().length, 0);
  });

  test('if storage fails after the comment, the gate stays closed', async () => {
    site.issues = [SECURITY_BUG];
    failNextSet = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'BLOCK');
  });

  test('override on one issue does not open the gate for another', async () => {
    site.gated['SHIP-2'] = { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.gated['SHIP-10'] = site.gated['SHIP-2'];
    site.issues = [SECURITY_BUG];
    await recordGateOverride(req, ADMIN);
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-2' }, DEV)).verdict, 'BLOCK');
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-10' }, DEV)).verdict, 'BLOCK');
  });

  test('issue keys are normalised; a project key is not accepted', async () => {
    site.issues = [SECURITY_BUG];
    assert.equal((await recordGateOverride({ ...req, issueKey: 'SHIP' }, ADMIN)).error, 'INVALID_INPUT');
    assert.equal(store.size, 0);
    const out = await recordGateOverride({ ...req, issueKey: 'ship-1' }, ADMIN);
    assert.equal(out.issueKey, 'SHIP-1');
  });
});

describe('recordOverride (shared)', () => {
  const input = { issueKey: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 };

  test('refuses when no permission check is supplied', async () => {
    site.issues = [SECURITY_BUG];
    const app = fakeRequester('app');
    await assert.rejects(recordOverride(input, { reader: app, writer: app }), { code: 'FORBIDDEN' });
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('the permission check must return exactly true, and is asked about the right issue', async () => {
    site.issues = [SECURITY_BUG];
    const app = fakeRequester('app');
    const asked = [];
    for (const answer of [false, undefined, 'yes', 1]) {
      await assert.rejects(recordOverride(input, { reader: app, writer: app, canEdit: async (k) => (asked.push(k), answer) }), { code: 'FORBIDDEN' });
    }
    assert.deepEqual([...new Set(asked)], ['SHIP-1']);
    assert.equal(store.size, 0);
  });
});

describe('Jira panel resolver', () => {
  test('the verdict is read as the app; summaries are shown for issues the viewer can see', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('evaluate');
    assert.equal(res.ok, true);
    assert.equal(res.data.verdict, 'BLOCK');
    assert.equal(res.data.rules[0].evidence[0].label, 'SHIP-7: SQL injection in refund endpoint');
    assert.ok(searches().every((c) => c.as === 'app'));
    assert.equal(calls.find((c) => c.path === '/rest/api/3/issue/bulkfetch').as, 'user');
  });

  test('a blocker the viewer cannot see still blocks, shown by key only', async () => {
    site.issues = [SECURITY_BUG];
    site.hiddenFromViewer = ['SHIP-7'];
    const res = await invokePanel('evaluate');
    assert.equal(res.data.verdict, 'BLOCK');
    assert.equal(res.data.rules[0].evidence[0].label, 'SHIP-7');
    assert.ok(!JSON.stringify(res).includes('SQL injection'));
  });

  test('override: needs Edit Issues, checked as the viewer', async () => {
    site.issues = [SECURITY_BUG];
    site.viewerCanEdit = false;
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 });
    assert.equal(res.ok, false);
    assert.match(res.error, /permission/);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
    assert.equal(calls.find((c) => c.path.startsWith('/rest/api/3/mypermissions')).as, 'user');
  });

  test('override: records for the context issue as the viewer; payload cannot redirect or re-attribute it', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4, issueKey: 'OTHER-9', accountId: 'acc-admin', recordedBy: 'acc-admin' });
    assert.equal(res.ok, true);
    assert.equal(site.comments[0].issueKey, 'SHIP-1');
    assert.equal(site.comments[0].as, 'user');
    assert.equal(overridesStored()[0].recordedBy, 'acc-dev');
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
  });

  test('override: invalid form input comes back as a readable error', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'short', expiresHours: 4 });
    assert.equal(res.ok, false);
    assert.match(res.error, /reason must be at least 10 characters/);
  });

  test('an unexpected failure shows a generic message, never the internal error text', async () => {
    site.explode = 'ECONNRESET token=abc123';
    const res = await invokePanel('evaluate');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Janus could not run the gate. Try again.');
  });
});

describe('workflow validator against the site', () => {
  const transition = (key = 'SHIP-1') => validateTransition({ issue: { id: '1', key }, user: { accountId: 'acc-nobody' }, configuration: { verdict: 'PASS' }, modifiedFields: { labels: null }, transition: { to: { id: '3' } } });
  const issueReads = () => calls.filter((c) => c.path.startsWith('/rest/api/3/issue/') && !c.path.endsWith('/comment') && !c.path.includes('bulkfetch'));
  const readOnlyAsAppFor = (key) => {
    assert.ok(calls.length > 0 && calls.every((c) => c.as === 'app'), 'every call is made as the app');
    assert.ok(issueReads().length > 0 && issueReads().every((c) => c.path.split('/')[5].split('?')[0] === key), `only ${key} is read as the gated issue`);
    assert.ok(calls.every((c) => !JSON.stringify(c).includes('acc-nobody')), 'the transitioning account is never sent anywhere');
    assert.deepEqual(site.comments, []);
  };

  test('a clean release transitions; the gate is read as the app whoever transitions', async () => {
    assert.deepEqual(await transition(), { result: true });
    readOnlyAsAppFor('SHIP-1');
  });

  test('an open blocker refuses the transition, naming the key and never the summary', async () => {
    site.issues = [SECURITY_BUG];
    const r = await transition();
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /Janus: BLOCKED \(score 60\/100\)/);
    assert.match(r.errorMessage, /SHIP-7/);
    assert.doesNotMatch(r.errorMessage, /SQL injection|refund/);
    readOnlyAsAppFor('SHIP-1');
  });

  test('an issue never blocks its own transition, so an open blocker can be closed', async () => {
    site.gated['SHIP-7'] = { labels: ['security-critical', 'service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [SECURITY_BUG];
    assert.deepEqual(await transition('SHIP-7'), { result: true });
    // Every other issue in the release is still held back by it.
    assert.equal((await transition('SHIP-1')).result, false);
  });

  test('the panel and the MCP tool still count the issue itself: only the validator leaves it out', async () => {
    site.gated['SHIP-7'] = { labels: ['security-critical'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [SECURITY_BUG];
    const viaMcp = await evaluateReleaseGate({ issueKey: 'SHIP-7' }, DEV);
    assert.equal(viaMcp.verdict, 'BLOCK');
    assert.deepEqual(viaMcp.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS']);
  });

  test('a second open blocker still refuses: each open blocker holds the other back (documented limit)', async () => {
    site.gated['SHIP-7'] = { labels: ['security-critical'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [SECURITY_BUG, issue('SHIP-9', { labels: ['security-critical'] })];
    const r = await transition('SHIP-7');
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /1 open blocker issue\(s\)/);
    assert.match(r.errorMessage, /SHIP-9/);
    assert.doesNotMatch(r.errorMessage, /SHIP-7/);
  });

  test('an incident never blocks its own transition, and another active incident still does', async () => {
    site.gated['OPS-3'] = { labels: [], components: [], fixVersions: [] };
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' } })];
    assert.deepEqual(await transition('OPS-3'), { result: true });
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' } }), issue('OPS-4', { priority: { name: 'Highest' } })];
    const r = await transition('OPS-3');
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /OPS-4/);
    assert.doesNotMatch(r.errorMessage, /OPS-3/);
  });

  test('a source that cannot be read refuses the transition', async () => {
    site.confluenceDown = true;
    const r = await transition();
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /Could not verify/);
  });

  test('a stale runbook only warns, so the transition goes through', async () => {
    site.pages = [page('Payments rollback runbook', daysAgo(90))];
    assert.deepEqual(await transition(), { result: true });
  });

  test('an audited override in the panel lets the blocked transition through; a new blocker refuses again', async () => {
    site.issues = [SECURITY_BUG];
    assert.equal((await transition()).result, false);
    const saved = await invokePanel('override', { approver: 'Dana Lee', reason: 'Hotfix approved by the release board', expiresHours: 4 });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    calls.length = 0;
    site.comments.length = 0;
    assert.deepEqual(await transition(), { result: true });
    readOnlyAsAppFor('SHIP-1');
    site.issues = [SECURITY_BUG, issue('SHIP-9', { labels: ['security-critical'] })];
    const again = await transition();
    assert.equal(again.result, false);
    assert.match(again.errorMessage, /SHIP-9/);
  });

  test('an issue the app cannot read refuses the transition', async () => {
    const r = await transition('SHIP-404');
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /could not run the release gate/);
  });

  test('a platform failure refuses the transition with the general message and none of the error text', async () => {
    site.explode = 'network down: SECRET-HOST-DETAIL';
    const r = await transition();
    assert.equal(r.result, false);
    assert.equal(r.errorMessage, 'Janus could not run the release gate, so the transition is refused. Try again, or ask a Jira admin to check the app.');
  });
});

// ---------------------------------------------------------------------------
// Rules v2: change freeze, release scope, invalid stored policy
// ---------------------------------------------------------------------------
const hoursFromNow = (h) => new Date(Date.now() + h * 3600000).toISOString();
const freeze = (id, fromHours, toHours, name = `Freeze ${id}`) => ({ id, name, from: hoursFromNow(fromHours), to: hoursFromNow(toHours) });
const ruleOf = (r, rule) => r.rules.find((x) => x.rule === rule);
const permissionLookups = () => calls.filter((c) => c.path.startsWith('/rest/api/3/user/permission/search'));
// Issue keys asked about as the calling user (is this issue visible to them).
const visibilityChecks = () => calls.filter((c) => c.as === 'user' && c.path === '/rest/api/3/issue/bulkfetch').map((c) => JSON.parse(c.init.body).issueIdsOrKeys[0]);
const OVERRIDE = { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 };

describe('change freeze through the gate', () => {
  test('an active window blocks every caller; an ended or upcoming one does not', async () => {
    store.set('policy:v1', { freezeWindows: [freeze('ended', -48, -24), freeze('holiday', -1, 1, 'Holiday freeze'), freeze('later', 24, 48)] });
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['CHANGE_FREEZE']);
    assert.match(r.failedRules[0].message, /^Change freeze "Holiday freeze" is active until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.$/);
    assert.equal(ruleOf(r, 'CHANGE_FREEZE').code, 'FREEZE_ACTIVE');
    store.set('policy:v1', { freezeWindows: [freeze('ended', -48, -24), freeze('later', 24, 48)] });
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'PASS');
  });

  test('a window id is never sent to a permission lookup and never marks evidence as redacted', async () => {
    // An id shaped like an issue key in lower case: it must still never reach Jira.
    store.set('policy:v1', { freezeWindows: [freeze('ship-12', -1, 1), freeze('ops-9', -1, 1)], requireRollbackRunbook: false });
    site.pages = [];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.evidenceRedacted, false);
    assert.deepEqual(visibilityChecks(), ['SHIP-1']); // the caller's access to the gated issue, nothing else
    assert.ok(calls.every((c) => !/ship-12|ops-9/i.test(c.path) && !/ship-12|ops-9/i.test(String(c.init?.body ?? ''))));
  });

  test('window evidence does not use up the visibility-check budget meant for issues', async () => {
    store.set('policy:v1', { freezeWindows: Array.from({ length: 20 }, (_, i) => freeze(`a-${String(i).padStart(2, '0')}`, -1, 1)) });
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'CHANGE_FREEZE']);
    assert.deepEqual(visibilityChecks(), ['SHIP-1', 'SHIP-7']);
    assert.ok(r.evidenceLinks.some((l) => l.label === 'SHIP-7: SQL injection in refund endpoint'));
  });

  test('the panel never asks Jira about a window id either, and shows the window to every viewer', async () => {
    store.set('policy:v1', { freezeWindows: [freeze('holiday', -1, 1, 'Holiday freeze')] });
    const res = await invokePanel('evaluate');
    assert.equal(res.data.verdict, 'BLOCK');
    const bulk = calls.filter((c) => c.path === '/rest/api/3/issue/bulkfetch');
    assert.equal(bulk.length, 1);
    assert.deepEqual(JSON.parse(bulk[0].init.body).issueIdsOrKeys, ['SHIP-1']);
    const [e] = ruleOf(res.data, 'CHANGE_FREEZE').evidence;
    assert.equal(e.kind, 'window');
    assert.equal(e.id, 'holiday');
    assert.match(e.label, /^Holiday freeze \(until .* UTC\)$/);
  });

  test('an override covers window A: the audit comment names it, and window B blocks again', async () => {
    store.set('policy:v1', { freezeWindows: [freeze('window-a', -1, 2)] });
    assert.equal((await invokePanel('evaluate')).data.canOverride, true);
    const saved = await invokePanel('override', OVERRIDE);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.match(JSON.stringify(site.comments[0].body), /CHANGE_FREEZE \(FREEZE_ACTIVE\): window-a/);
    const stored = [...store.entries()].find(([k]) => k.startsWith('override:v1:'))[1];
    assert.deepEqual(stored.covers, [{ rule: 'CHANGE_FREEZE', code: 'FREEZE_ACTIVE', ids: ['window-a'] }]);

    const covered = await invokePanel('evaluate');
    assert.equal(covered.data.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(covered.data.canOverride, false);

    store.set('policy:v1', { freezeWindows: [freeze('window-a', -1, 2), freeze('window-b', -1, 2)] });
    const again = await invokePanel('evaluate');
    assert.equal(again.data.verdict, 'BLOCK');
    assert.equal(again.data.override, null);
    assert.equal(again.data.canOverride, true);
    store.set('policy:v1', { freezeWindows: [freeze('window-b', -1, 2)] });
    assert.equal((await invokePanel('evaluate')).data.verdict, 'BLOCK');
  });

  test('the workflow validator refuses a transition during a freeze and names the window', async () => {
    store.set('policy:v1', { freezeWindows: [freeze('holiday', -1, 1, 'Holiday freeze')] });
    const r = await validateTransition({ issue: { id: '1', key: 'SHIP-1' } });
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /No change freeze: Change freeze "Holiday freeze" is active until/);
    assert.ok(r.errorMessage.length <= 400);
  });
});

describe('release scope through the gate', () => {
  const story = (key, versions, over = {}) => issue(key, { fixVersions: versions.map((name) => ({ name })), ...over });

  test('the blocker search asks for fix versions, and no extra Jira search is made', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(blockerSearches().length, 1);
    assert.ok(JSON.parse(blockerSearches()[0].init.body).fields.includes('fixVersions'));
  });

  test('counts open issues with the fix version; an issue that is only linked does not count', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 1 });
    site.issues = [story('SHIP-20', ['v2.4.0']), story('OTHER-5', []), story('SHIP-21', ['v9.9.9'])];
    const within = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(within.verdict, 'PASS');
    assert.equal(ruleOf(within, 'RELEASE_SCOPE_COMPLETE').message, '1 unfinished issue(s) in release "v2.4.0", not counting SHIP-1, within the limit of 1.');

    site.issues = [...site.issues, story('SHIP-22', ['v2.3.0', 'v2.4.0'])];
    const over = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(over.verdict, 'BLOCK');
    assert.deepEqual(over.failedRules, [{ rule: 'RELEASE_SCOPE_COMPLETE', message: '2 unfinished issue(s) in release "v2.4.0", not counting SHIP-1; policy allows 1.' }]);
    assert.deepEqual(over.evidenceLinks.filter((l) => l.rule === 'RELEASE_SCOPE_COMPLETE').map((l) => l.label), ['SHIP-20: SHIP-20 summary', 'SHIP-22: SHIP-22 summary']);
  });

  test('the gated issue is not counted, so a limit of 0 means every other issue in the release is finished', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    site.issues = [story('SHIP-1', ['v2.4.0'])];
    const alone = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(alone.verdict, 'PASS');
    assert.equal(ruleOf(alone, 'RELEASE_SCOPE_COMPLETE').message, '0 unfinished issue(s) in release "v2.4.0", not counting SHIP-1, within the limit of 0.');

    site.issues = [story('SHIP-1', ['v2.4.0']), story('SHIP-20', ['v2.4.0'])];
    const withOther = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(withOther.verdict, 'BLOCK');
    assert.deepEqual(withOther.evidenceLinks.filter((l) => l.rule === 'RELEASE_SCOPE_COMPLETE').map((l) => l.label), ['SHIP-20: SHIP-20 summary']);

    // A gate for the release as a whole has no gated issue, so it counts every open issue.
    const release = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, DEV);
    assert.equal(ruleOf(release, 'RELEASE_SCOPE_COMPLETE').message, '2 unfinished issue(s) in release "v2.4.0"; policy allows 0.');
  });

  test('an open blocker that is the gated issue still blocks: only the unfinished-work count leaves it out', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    site.issues = [issue('SHIP-1', { labels: ['security-critical'], fixVersions: [{ name: 'v2.4.0' }] })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS']);
  });

  test('summaries of unfinished issues are shown only where the caller can browse them', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    site.issues = [story('SHIP-20', ['v2.4.0'], { summary: 'Secret roadmap item' })];
    site.securityLevel = ['SHIP-20'];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.ok(!JSON.stringify(r).includes('Secret roadmap item'));
    assert.equal(r.evidenceRedacted, true);
  });

  test('not checked when the gate has no release, and when no limit is set', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    site.issues = [story('SHIP-20', ['v2.4.0'])];
    const project = await evaluateReleaseGate({ projectKey: 'SHIP' }, DEV);
    assert.equal(ruleOf(project, 'RELEASE_SCOPE_COMPLETE').code, 'RELEASE_SCOPE_NOT_CHECKED');
    assert.equal(project.verdict, 'PASS');
    const release = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, DEV);
    assert.equal(ruleOf(release, 'RELEASE_SCOPE_COMPLETE').code, 'UNFINISHED_WORK');
    store.clear();
    const off = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(ruleOf(off, 'RELEASE_SCOPE_COMPLETE').code, 'RELEASE_SCOPE_NOT_CHECKED');
    assert.equal(off.verdict, 'PASS');
  });

  test('if the Jira search fails, the release rule could not verify either', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 5 });
    site.jiraDown = true;
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.deepEqual([ruleOf(r, 'NO_OPEN_BLOCKERS').code, ruleOf(r, 'RELEASE_SCOPE_COMPLETE').code], ['SOURCE_UNAVAILABLE', 'SOURCE_UNAVAILABLE']);
    assert.equal(r.verdict, 'BLOCK');
  });
});

describe('an invalid stored value for a new policy key fails closed', () => {
  const BAD = [
    ['freezeWindows', [{ id: 'x', name: 'X', from: 'soon', to: 'later' }], 'CHANGE_FREEZE'],
    ['freezeWindows', 'none', 'CHANGE_FREEZE'],
    ['maxUnfinishedIssues', 'many', 'RELEASE_SCOPE_COMPLETE'],
    ['maxUnfinishedIssues', -1, 'RELEASE_SCOPE_COMPLETE'],
  ];

  test('from the JANUS_POLICY variable or from storage: BLOCK with POLICY_INVALID, for issue and project gates', async () => {
    for (const [key, value, rule] of BAD) {
      for (const where of ['variable', 'storage']) {
        store.clear();
        delete process.env.JANUS_POLICY;
        if (where === 'variable') process.env.JANUS_POLICY = JSON.stringify({ [key]: value });
        else store.set('policy:v1', { [key]: value });
        for (const input of [{ issueKey: 'SHIP-1' }, { projectKey: 'SHIP' }]) {
          const r = await evaluateReleaseGate(input, DEV);
          const label = `${key} ${JSON.stringify(value)} ${where} ${JSON.stringify(input)}`;
          assert.equal(r.verdict, 'BLOCK', label);
          assert.equal(r.score, 60, label);
          assert.equal(ruleOf(r, rule).code, 'POLICY_INVALID', label);
          assert.deepEqual(r.failedRules.map((f) => f.rule), [rule], label);
        }
      }
    }
  });

  test('it cannot be overridden from the panel or through MCP, and nothing is stored or posted', async () => {
    process.env.JANUS_POLICY = JSON.stringify({ freezeWindows: 'none' });
    const panelGate = await invokePanel('evaluate');
    assert.equal(panelGate.data.verdict, 'BLOCK');
    assert.equal(panelGate.data.canOverride, false);
    const fromPanel = await invokePanel('override', OVERRIDE);
    assert.equal(fromPanel.ok, false);
    assert.match(fromPanel.error, /a stored policy value is not valid/);
    const fromMcp = await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN);
    assert.equal(fromMcp.error, 'INVALID_OVERRIDE');
    assert.equal(site.comments.length, 0);
    assert.equal(overridesStored().length, 0);
  });

  test('an override recorded for a real blocker stops applying once a stored value turns invalid', async () => {
    site.issues = [SECURITY_BUG];
    assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
    process.env.JANUS_POLICY = JSON.stringify({ maxUnfinishedIssues: 'many' });
    const r = await invokePanel('evaluate');
    assert.equal(r.data.verdict, 'BLOCK');
    assert.equal(r.data.override, null);
    assert.equal(r.data.canOverride, false);
  });

  test('the workflow validator refuses the transition', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 'many' });
    const r = await validateTransition({ issue: { id: '1', key: 'SHIP-1' } });
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /Release scope complete: The stored policy value for maxUnfinishedIssues is not valid/);
  });

  test('get-policy-rules reports the keys that block, and engine version 2', async () => {
    process.env.JANUS_POLICY = JSON.stringify({ freezeWindows: 'none', maxStaleDocDays: 0 });
    const out = await getPolicyRules();
    assert.deepEqual(out.invalidStoredKeys.sort(), ['freezeWindows', 'maxStaleDocDays']);
    assert.deepEqual(out.blockingStoredKeys, ['freezeWindows']);
    assert.equal(out.version, 2);
  });
});

describe('canOverride reaches the panel from the engine', () => {
  test('true for a coverable block, false for a pass, an unreadable source and overrides turned off', async () => {
    assert.equal((await invokePanel('evaluate')).data.canOverride, false);
    site.issues = [SECURITY_BUG];
    assert.equal((await invokePanel('evaluate')).data.canOverride, true);
    site.confluenceDown = true;
    assert.equal((await invokePanel('evaluate')).data.canOverride, false);
    site.confluenceDown = false;
    store.set('policy:v1', { allowOverrides: false });
    assert.equal((await invokePanel('evaluate')).data.canOverride, false);
  });
});

describe('recordOverride follows canOverride: no override is stored for a gate the engine says cannot be overridden', () => {
  const overrides = () => [...store.keys()].filter((k) => k.startsWith('override:v1:'));
  const ENTRY_POINTS = [
    ['panel', async () => invokePanel('override', OVERRIDE), (out) => [out.ok === false, out.error]],
    ['MCP', async () => recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN), (out) => [out.error === 'INVALID_OVERRIDE' && out.recorded !== true, out.message]],
  ];
  const nothingHappened = (label) => {
    assert.equal(site.comments.length, 0, `${label}: no audit comment`);
    assert.deepEqual(overrides(), [], `${label}: no override stored`);
    assert.ok(calls.every((c) => !c.path.endsWith('/comment')), `${label}: no comment was even attempted`);
  };

  for (const [name, record, read] of ENTRY_POINTS) {
    test(`${name}: an invalid policy value plus an open blocker. Nothing is posted or stored, and nothing takes effect once the policy is repaired`, async () => {
      site.issues = [SECURITY_BUG];
      store.set('policy:v1', { maxUnfinishedIssues: 'many' });
      const before = await invokePanel('evaluate');
      assert.deepEqual(before.data.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'RELEASE_SCOPE_COMPLETE']);
      assert.equal(before.data.canOverride, false);

      const [refused, message] = read(await record());
      assert.equal(refused, true);
      assert.match(message, /^Invalid override: a stored policy value is not valid/);
      nothingHappened(name);

      // An admin repairs the policy. The blocker is still open and nobody has accepted it.
      store.set('policy:v1', { maxUnfinishedIssues: null });
      const after = await invokePanel('evaluate');
      assert.equal(after.data.verdict, 'BLOCK');
      assert.equal(after.data.verdictLabel, 'BLOCK');
      assert.equal(after.data.override, null);
      assert.deepEqual(after.data.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS']);
      assert.equal(after.data.canOverride, true);
      assert.equal((await validateTransition({ issue: { id: '1', key: 'SHIP-9' } })).result, false);
    });

    test(`${name}: an unreadable source plus an open blocker. Nothing is posted or stored, and nothing takes effect once the source is back`, async () => {
      site.issues = [SECURITY_BUG];
      site.confluenceDown = true;
      const before = await invokePanel('evaluate');
      assert.deepEqual(before.data.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'RUNBOOK_FRESHNESS']);
      assert.equal(before.data.canOverride, false);

      const [refused, message] = read(await record());
      assert.equal(refused, true);
      assert.match(message, /^Invalid override: a source could not be read/);
      nothingHappened(name);

      site.confluenceDown = false;
      const after = await invokePanel('evaluate');
      assert.equal(after.data.verdict, 'BLOCK');
      assert.equal(after.data.override, null);
      assert.deepEqual(after.data.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS']);
      assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdictLabel, 'BLOCK');
    });

    test(`${name}: both at once names both reasons; an invalid freeze list with an active blocker is refused the same way`, async () => {
      site.issues = [SECURITY_BUG];
      site.confluenceDown = true;
      process.env.JANUS_POLICY = JSON.stringify({ freezeWindows: 'none' });
      const [refused, message] = read(await record());
      assert.equal(refused, true);
      assert.match(message, /a stored policy value is not valid.*; a source could not be read/);
      nothingHappened(name);
    });
  }

  test('the same request is recorded once nothing uncoverable is in the way, and refused again while that override applies', async () => {
    site.issues = [SECURITY_BUG];
    site.confluenceDown = true;
    assert.equal((await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN)).error, 'INVALID_OVERRIDE');
    site.confluenceDown = false;
    assert.equal((await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN)).recorded, true);
    assert.equal(overrides().length, 1);
    assert.equal(site.comments.length, 1);
    // canOverride is now false because an override already applies: the panel hides the form, and the tool agrees.
    assert.equal((await invokePanel('evaluate')).data.canOverride, false);
    const second = await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN);
    assert.equal(second.error, 'INVALID_OVERRIDE');
    assert.match(second.message, /already covers/);
    assert.equal(overrides().length, 1);
    assert.equal(site.comments.length, 1);
  });

  test('overrides turned off in policy: refused with that reason from both entry points', async () => {
    site.issues = [SECURITY_BUG];
    store.set('policy:v1', { allowOverrides: false });
    for (const [name, record, read] of ENTRY_POINTS) {
      const [refused, message] = read(await record());
      assert.equal(refused, true, name);
      assert.match(message, /overrides are disabled by policy/, name);
    }
    assert.equal(site.comments.length, 0);
    assert.deepEqual(overrides(), []);
  });
});

describe('a fix version name the gate will not put in a query', () => {
  const story = (key, versions, over = {}) => issue(key, { fixVersions: versions.map((name) => ({ name })), ...over });
  const gatedOn = (name) => {
    site.gated['SHIP-1'] = { labels: ['service:payments'], components: [], fixVersions: [{ name }] };
  };
  const scope = (r) => ruleOf(r, 'RELEASE_SCOPE_COMPLETE');
  const jql = () => JSON.parse(blockerSearches().at(-1).init.body).jql;
  const NAMES = ['2.0 (hotfix)', 'He said "ship it"', 'back\\slash \\" end', "v1' OR project = OPS --", 'Zwölf ✓, #1', '(")\\'];

  for (const name of NAMES) {
    test(`${JSON.stringify(name)}: the search is not narrowed, and the release limit is still checked against it`, async () => {
      store.set('policy:v1', { maxUnfinishedIssues: 0 });
      gatedOn(name);
      site.issues = [story('SHIP-1', [name]), story('SHIP-20', [name]), story('SHIP-21', ['v2.4.0']), story('SHIP-22', [name.toUpperCase(), 'other'])];
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.equal(r.verdict, 'BLOCK');
      assert.deepEqual([scope(r).status, scope(r).code], ['BLOCK', 'UNFINISHED_WORK']);
      assert.equal(scope(r).message, `2 unfinished issue(s) in release "${name}", not counting SHIP-1; policy allows 0.`);
      assert.deepEqual(r.evidenceLinks.filter((l) => l.rule === 'RELEASE_SCOPE_COMPLETE').map((l) => l.label), ['SHIP-20: SHIP-20 summary', 'SHIP-22: SHIP-22 summary']);
      // Nothing from the name reaches Jira: the query is the project-wide one.
      assert.equal(jql(), '((project = "SHIP") OR issue in linkedIssues("SHIP-1")) AND statusCategory != Done ORDER BY priority DESC, key ASC');
      assert.ok(calls.every((c) => !String(c.init?.body ?? '').includes(name) && !decodeURIComponent(c.path).includes(name)));
      assert.equal(r.scope.releaseTag, null);
      assert.deepEqual(r.warnings.filter((w) => w.rule === 'SCOPE').map((w) => w.message), ["The issue's releaseTag could not be used, so the check was not narrowed by it."]);

      // Finish the other issues and the rule passes as checked, not as "not checked".
      site.issues = [story('SHIP-1', [name]), story('SHIP-21', ['v2.4.0'])];
      const done = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.deepEqual([scope(done).status, scope(done).code], ['PASS', 'OK']);
      assert.equal(scope(done).message, `0 unfinished issue(s) in release "${name}", not counting SHIP-1, within the limit of 0.`);
    });
  }

  test('a 300-character name is counted, and capped at 255 characters wherever it is shown', async () => {
    const name = `${'r'.repeat(254)}AB${'c'.repeat(44)}`;
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    gatedOn(name);
    site.issues = [story('SHIP-20', [name]), story('SHIP-21', [`${'r'.repeat(250)}-other`])];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.deepEqual([scope(r).status, scope(r).code], ['BLOCK', 'UNFINISHED_WORK']);
    assert.equal(scope(r).message, `1 unfinished issue(s) in release "${'r'.repeat(254)}A", not counting SHIP-1; policy allows 0.`);
    assert.ok(!JSON.stringify(r).includes('AB'));
    assert.doesNotMatch(jql(), /fixVersion/);
    const refused = await validateTransition({ issue: { id: '1', key: 'SHIP-1' } });
    assert.equal(refused.result, false);
    assert.ok(refused.errorMessage.length <= 400);
  });

  test('control characters are stripped before the name is compared or shown', async () => {
    const name = 'v3\u0000 (rc)\n\u001b[31m\u202e\u2028';
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    gatedOn(name);
    site.issues = [story('SHIP-20', [name]), story('SHIP-21', ['v3 (rc)[31m']), story('SHIP-22', ['v3'])];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(scope(r).message, '2 unfinished issue(s) in release "v3 (rc)[31m", not counting SHIP-1; policy allows 0.');
    for (const text of [...r.rules.map((x) => x.message), ...r.failedRules.map((x) => x.message), ...r.warnings.map((x) => x.message)]) {
      assert.doesNotMatch(text, /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    }
    const panelRule = ruleOf((await invokePanel('evaluate')).data, 'RELEASE_SCOPE_COMPLETE');
    assert.doesNotMatch(panelRule.message, /[\u0000-\u001f\u202e\u2028]/);
    const refused = await validateTransition({ issue: { id: '1', key: 'SHIP-1' } });
    assert.doesNotMatch(refused.errorMessage, /[\u0000-\u001f\u202e\u2028]/);
  });

  test('a name with nothing usable left, and a limit set: could not verify, never "not checked"', async () => {
    for (const name of ['\u0000\u0007', '\u202e', '   ', '', '\n\t']) {
      store.clear();
      store.set('policy:v1', { maxUnfinishedIssues: 5 });
      gatedOn(name);
      site.issues = [];
      const label = JSON.stringify(name);
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.equal(r.verdict, 'BLOCK', label);
      assert.deepEqual([scope(r).status, scope(r).code], ['BLOCK', 'SOURCE_UNAVAILABLE'], label);
      assert.equal(scope(r).message, 'Could not verify: release lookup failed (the fix version name has no usable characters).', label);
      assert.doesNotMatch(jql(), /fixVersion/, label);
      // The same result an unreadable source gives: never coverable, and a warning when failClosed is off.
      site.issues = [SECURITY_BUG];
      assert.equal((await invokePanel('evaluate')).data.canOverride, false, label);
      assert.equal((await invokePanel('override', OVERRIDE)).ok, false, label);
      assert.equal(site.comments.length, 0, label);
      site.issues = [];
      store.set('policy:v1', { maxUnfinishedIssues: 5, failClosed: false });
      const open = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.deepEqual([scope(open).status, scope(open).code, open.verdict], ['WARN', 'SOURCE_UNAVAILABLE', 'WARN'], label);
      // No limit set: the rule is off and says so.
      store.clear();
      const off = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.deepEqual([scope(off).code, off.verdict], ['RELEASE_SCOPE_NOT_CHECKED', 'PASS'], label);
    }
  });

  test('a fix version with no name field at all is treated the same way; an issue with no fix version is still "no release"', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    site.gated['SHIP-1'] = { labels: [], components: [], fixVersions: [{ id: '10000' }] };
    assert.equal(scope(await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).code, 'SOURCE_UNAVAILABLE');
    site.gated['SHIP-1'] = { labels: [], components: [], fixVersions: [] };
    const none = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(scope(none).code, 'RELEASE_SCOPE_NOT_CHECKED');
    assert.match(scope(none).message, /no release in scope/);
  });

  test('only the first fix version is used: a second one is not counted against', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    site.gated['SHIP-1'] = { labels: [], components: [], fixVersions: [{ name: 'v2.4.0' }, { name: 'v2.5.0' }] };
    site.issues = [story('SHIP-30', ['v2.5.0'])];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.deepEqual([scope(r).code, r.scope.releaseTag], ['OK', 'v2.4.0']);
    assert.match(scope(r).message, /in release "v2\.4\.0"/);
  });

  test('an override for unfinished work in such a release is bound to the issue keys like any other', async () => {
    store.set('policy:v1', { maxUnfinishedIssues: 0 });
    gatedOn('2.0 (hotfix)');
    site.issues = [story('SHIP-20', ['2.0 (hotfix)'])];
    assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
    site.issues = [story('SHIP-20', ['2.0 (hotfix)']), story('SHIP-23', ['2.0 (HOTFIX)'])];
    const again = await invokePanel('evaluate');
    assert.equal(again.data.verdict, 'BLOCK');
    assert.equal(again.data.override, null);
  });
});

describe('window ids are made on the server, so an override never moves to a different window', () => {
  const span = (fromHours, toHours) => ({ from: hoursFromNow(fromHours), to: hoursFromNow(toHours) });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
  const windows = () => store.get('policy:v1').freezeWindows;
  const overrideCovers = () => [...store.entries()].filter(([k]) => k.startsWith('override:v1:')).map(([, v]) => v.covers);
  const addWindow = async (window, extra = {}) => saveFreezeWindows({ op: 'add', window, ...extra }, { by: 'acc-admin' });

  test('delete a window and create a different one: the override that covered the old id does not cover the new one', async () => {
    await addWindow({ name: 'Holiday freeze', ...span(-1, 2) });
    const [old] = windows();
    assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
    assert.deepEqual(overrideCovers(), [[{ rule: 'CHANGE_FREEZE', code: 'FREEZE_ACTIVE', ids: [old.id] }]]);
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');

    await saveFreezeWindows({ op: 'delete', id: old.id }, { by: 'acc-admin' });
    assert.equal((await invokePanel('evaluate')).data.verdict, 'PASS');

    // A different window, with every way a client could try to hand it the old id.
    const other = { name: 'Audit freeze', ...span(-1, 3) };
    for (const attempt of [{ op: 'add', window: { ...other, id: old.id } }, { op: 'edit', id: old.id, window: other }]) {
      await assert.rejects(saveFreezeWindows(attempt, { by: 'acc-admin' }), { code: 'INVALID_POLICY' });
    }
    assert.deepEqual(windows(), []);
    await addWindow(other, { id: old.id });
    const [made] = windows();
    assert.notEqual(made.id, old.id);
    const gate = await invokePanel('evaluate');
    assert.equal(gate.data.verdict, 'BLOCK');
    assert.equal(gate.data.override, null);
    assert.equal(gate.data.canOverride, true);
    assert.deepEqual(ruleOf(gate.data, 'CHANGE_FREEZE').evidence.map((e) => e.id), [made.id]);
  });

  test('the same holds in the same millisecond: a window that says something else gets another id', async () => {
    const now = new Date();
    await saveFreezeWindows({ op: 'add', window: { name: 'Holiday freeze', ...span(-1, 2) } }, { by: 'acc-admin', now });
    const [old] = windows();
    assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
    await saveFreezeWindows({ op: 'delete', id: old.id }, { by: 'acc-admin', now });
    await saveFreezeWindows({ op: 'add', window: { name: 'Holiday freeze', ...span(-1, 30) } }, { by: 'acc-admin', now });
    assert.notEqual(windows()[0].id, old.id);
    assert.equal((await invokePanel('evaluate')).data.verdict, 'BLOCK');
  });

  test('editing the name or the times of a covered window makes it a new window: it blocks again', async () => {
    for (const change of [{ name: 'Holiday freeze extended' }, span(-1, 200), span(-2, 2)]) {
      store.clear();
      site.comments.length = 0;
      const first = { name: 'Holiday freeze', ...span(-1, 2) };
      await addWindow(first);
      const [old] = windows();
      assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
      assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
      await tick();
      await saveFreezeWindows({ op: 'edit', id: old.id, window: { ...first, ...change } }, { by: 'acc-admin' });
      const [edited] = windows();
      assert.notEqual(edited.id, old.id, JSON.stringify(change));
      const gate = await invokePanel('evaluate');
      assert.equal(gate.data.verdict, 'BLOCK', JSON.stringify(change));
      assert.equal(gate.data.override, null, JSON.stringify(change));
    }
  });

  test('saving the Policy tab does not touch the windows, so it neither frees nor re-binds an override', async () => {
    await addWindow({ name: 'Holiday freeze', ...span(-1, 2) });
    const [w] = windows();
    assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
    await savePolicy({ maxStaleDocDays: 14, freezeWindows: [] }, { by: 'acc-admin' });
    assert.deepEqual(windows(), [w]);
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
    await savePolicy({ maxStaleDocDays: 14, freezeWindows: [{ ...w, id: 'other', to: hoursFromNow(900) }] }, { by: 'acc-admin' });
    assert.deepEqual(windows(), [w]);
  });
});

// ---------------------------------------------------------------------------
// Receipts and history
// ---------------------------------------------------------------------------
const FP = /^[0-9a-f]{64}$/;
// Everything about a result that the engine decides. History may add to a result; it must
// never change any of this.
const decided = (r) => JSON.stringify({ verdict: r.verdict, verdictLabel: r.verdictLabel, rawVerdict: r.rawVerdict, score: r.score, failedRules: r.failedRules, rules: r.rules, override: r.override, evidenceLinks: r.evidenceLinks, warnings: r.warnings.filter((w) => w.rule !== 'HISTORY') });
const historyWarnings = (r) => r.warnings.filter((w) => w.rule === 'HISTORY');
const quietly = async (fn) => {
  const warn = mock.method(console, 'warn', () => {});
  try {
    return await fn();
  } finally {
    warn.mock.restore();
  }
};

describe('receipts through the gate', () => {
  test('evaluate returns a receipt, when the state began and the policy hash', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.match(r.receipt, FP);
    assert.match(r.policyHash, FP);
    assert.equal(r.stateSince, r.evaluatedAt);
    assert.deepEqual(r.warnings, []);
    assert.equal(runsStored().length, 1);
    assert.equal(runsStored()[0].fingerprint, r.receipt);
    assert.equal(runsStored()[0].via, 'mcp');
    assert.deepEqual(receiptsStored().map((x) => x.target), ['SHIP-1']);
    assert.equal((await getPolicyRules()).version, runsStored()[0].engine);
  });

  test('the same state again returns the same receipt and writes nothing, whichever surface asks', async () => {
    const first = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const again = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, ADMIN);
    const inPanel = (await invokePanel('evaluate')).data;
    assert.equal(again.receipt, first.receipt);
    assert.equal(inPanel.receipt, first.receipt);
    assert.equal(inPanel.stateSince, first.stateSince);
    assert.equal(inPanel.policyHash, first.policyHash);
    assert.equal(runsStored().length, 1);
  });

  test('a new blocker is a new state, with its own receipt; a policy change is too', async () => {
    const clean = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    site.issues = [SECURITY_BUG];
    const blocked = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.notEqual(blocked.receipt, clean.receipt);
    assert.equal(blocked.policyHash, clean.policyHash);
    store.set('policy:v1', { maxStaleDocDays: 60 });
    const repoliced = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.notEqual(repoliced.receipt, blocked.receipt);
    assert.notEqual(repoliced.policyHash, clean.policyHash);
    assert.equal(runsStored().length, 3);
    assert.equal(receiptsStored().length, 3);
  });

  test('a project gate and an issue gate keep separate histories', async () => {
    const forIssue = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const forProject = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, DEV);
    assert.notEqual(forIssue.receipt, forProject.receipt);
    assert.deepEqual(runsStored().map((x) => x.target).sort(), ['SHIP-1', 'release:SHIP:v2.4.0']);
  });

  test('a caller who is refused learns no receipt and writes no history', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-outsider'));
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal('receipt' in r, false);
    assert.equal(store.size, 0);
  });

  test('the stored record holds no summary, page title, account id, approver or reason', async () => {
    site.issues = [SECURITY_BUG, issue('SHIP-8', { summary: 'MARKER-SUMMARY unfinished work' })];
    site.incidents = [issue('OPS-3', { summary: 'MARKER-SUMMARY card processor outage', priority: { name: 'High' }, labels: ['service:payments'] })];
    site.pages = [{ content: { id: '424242', type: 'page', title: 'MARKER-TITLE payments rollback runbook', _links: { webui: '/spaces/OPS/pages/424242' } }, lastModified: daysAgo(2) }];
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    await recordGateOverride({ issueKey: 'SHIP-1', approver: 'MARKER-APPROVER Ana Lead', reason: 'MARKER-REASON CAB approved emergency fix', expiresHours: 4 }, ADMIN);
    const overridden = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(overridden.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(runsStored().length, 2);
    assert.equal(runsStored().filter((x) => x.overrideId).length, 1);

    const serialised = JSON.stringify([...runsStored(), ...receiptsStored()]);
    assert.doesNotMatch(serialised, /MARKER-/);
    assert.doesNotMatch(serialised, /SQL injection|refund endpoint/);
    assert.doesNotMatch(serialised, /acc-(dev|admin|sec)/);
    assert.doesNotMatch(serialised, /https?:\/\//);
    // The markers are really there to be found: the override record and the result have them.
    assert.match(JSON.stringify(overridesStored()), /MARKER-APPROVER/);
    assert.match(JSON.stringify(overridden), /MARKER-REASON/);
    // What is kept: keys, ids, statuses and codes.
    for (const kept of ['SHIP-7', 'OPS-3', '424242', 'OPEN_BLOCKERS', 'ACTIVE_P2']) assert.ok(serialised.includes(kept), kept);
  });
});

describe('a verdict is the same with history failing', () => {
  const SITUATIONS = {
    clean: () => {},
    blocked: () => { site.issues = [SECURITY_BUG]; },
    'stale runbook': () => { site.pages = [page('Payments rollback runbook', daysAgo(45))]; },
    'incident and blocker': () => { site.issues = [SECURITY_BUG]; site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })]; },
    'jira unreadable': () => { site.jiraDown = true; },
    'invalid stored policy': () => { process.env.JANUS_POLICY = JSON.stringify({ freezeWindows: 'none' }); },
  };
  const NOW = new Date('2026-12-10T12:00:00.000Z');

  for (const [name, arrange] of Object.entries(SITUATIONS)) {
    test(name, async () => {
      const { runGate: run } = await import('../src/lib/gate.js');
      arrange();
      const ask = () => run({ issueKey: 'SHIP-1' }, { reader: fakeRequester('app'), now: NOW, via: 'panel' });
      const working = await ask();
      assert.match(working.receipt, FP);
      assert.deepEqual(historyWarnings(working), []);

      for (const fault of ['read', 'write']) {
        store.forEach((_, k) => k.startsWith('gate-') && store.delete(k));
        historyFaults[fault] = true;
        const failing = await quietly(ask);
        historyFaults[fault] = false;
        assert.equal(decided(failing), decided(working), `${fault} failure`);
        assert.equal(failing.receipt, null);
        assert.equal(failing.stateSince, null);
        assert.equal(failing.policyHash, working.policyHash);
        assert.deepEqual(historyWarnings(failing), [{ rule: 'HISTORY', message: 'This run was not recorded.' }]);
        assert.equal(runsStored().length + receiptsStored().length, 0, 'no record, so no receipt');
      }
    });
  }

  test('the MCP tool and the panel both say the run was not recorded, and still give the verdict', async () => {
    site.issues = [SECURITY_BUG];
    historyFaults.write = true;
    const viaMcp = await quietly(() => evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV));
    const inPanel = await quietly(() => invokePanel('evaluate'));
    assert.equal(viaMcp.verdict, 'BLOCK');
    assert.equal(viaMcp.receipt, null);
    assert.deepEqual(viaMcp.warnings, [{ rule: 'HISTORY', message: 'This run was not recorded.' }]);
    assert.equal(inPanel.data.verdict, 'BLOCK');
    assert.equal(inPanel.data.receipt, null);
    assert.equal(inPanel.data.canOverride, true);
  });
});

describe('the override audit comment cites the receipt', () => {
  const OVERRIDE = { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 };
  const commentText = () => JSON.stringify(site.comments[0].body);

  test('the receipt of the blocked run is in the comment, and that record is pinned', async () => {
    site.issues = [SECURITY_BUG];
    const blocked = (await invokePanel('evaluate')).data;
    assert.equal(runsStored()[0].pinned, false);
    assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
    assert.ok(commentText().includes(`${blocked.receipt} (fingerprint of the stored gate record)`));
    assert.doesNotMatch(commentText(), /cryptographic|proof|verifiable/i);
    const cited = runsStored().find((x) => x.fingerprint === blocked.receipt);
    assert.equal(cited.pinned, true);
    assert.equal(cited.verdict, 'BLOCK');
    // The overridden state is a new record; the cited one is kept as it was.
    const after = (await invokePanel('evaluate')).data;
    assert.notEqual(after.receipt, blocked.receipt);
    assert.equal(runsStored().length, 2);
  });

  test('the pinned record survives 60 later state changes', async (t) => {
    // The clock is stepped by hand so each state change has its own millisecond.
    const base = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: base });
    site.issues = [SECURITY_BUG];
    const blocked = (await invokePanel('evaluate')).data;
    t.mock.timers.setTime(base + 1);
    await invokePanel('override', OVERRIDE);
    for (let n = 0; n < 60; n += 1) {
      t.mock.timers.setTime(base + 2 + n);
      site.pages = n % 2 ? [page('Payments rollback runbook', daysAgo(2))] : [page('Payments rollback runbook', daysAgo(45))];
      await invokePanel('evaluate');
    }
    assert.ok(runsStored().some((x) => x.fingerprint === blocked.receipt && x.pinned === true));
    assert.equal(runsStored().length, 51);
  });

  test('a state that comes back within one millisecond is counted once when old records are pruned', async (t) => {
    const base = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: base });
    const fresh = [page('Payments rollback runbook', new Date(base - 2 * 86400000).toISOString())];
    const stale = [page('Payments rollback runbook', new Date(base - 45 * 86400000).toISOString())];
    for (let n = 0; n < 55; n += 1) {
      t.mock.timers.setTime(base + n);
      site.pages = n % 2 ? fresh : stale;
      await invokePanel('evaluate');
    }
    assert.equal(runsStored().length, 50);
    // Fresh, stale, fresh again, all inside one millisecond: the third write has the same
    // state, time and key as the first.
    t.mock.timers.setTime(base + 1000);
    const receipts = [];
    for (const pages of [fresh, stale, fresh]) {
      site.pages = pages;
      receipts.push((await invokePanel('evaluate')).data.receipt);
    }
    assert.equal(receipts[0], receipts[2]);
    assert.notEqual(receipts[0], receipts[1]);
    assert.equal(runsStored().length, 50);
    // Each receipt handed out is still a stored record with its index key.
    for (const receipt of receipts) {
      assert.ok(runsStored().some((x) => x.fingerprint === receipt), receipt);
      assert.ok(store.has(`gate-receipt:v1:${receipt}`), receipt);
    }
    // The state that came back is the newest record.
    const newest = runsStored().sort((a, b) => b.seq - a.seq)[0];
    assert.equal(newest.fingerprint, receipts[2]);
  });

  test('history down: the override is still recorded, and the comment says no receipt was kept', async () => {
    site.issues = [SECURITY_BUG];
    historyFaults.read = true;
    const res = await quietly(() => invokePanel('override', OVERRIDE));
    historyFaults.read = false;
    assert.equal(res.ok, true);
    assert.ok(commentText().includes('none kept for this run'));
    assert.doesNotMatch(commentText(), /fingerprint of the stored gate record/);
    assert.equal(overridesStored().length, 1);
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
  });

  test('a record that could not be pinned is not cited', async () => {
    site.issues = [SECURITY_BUG];
    const blocked = (await invokePanel('evaluate')).data;
    historyFaults.pin = true;
    const res = await quietly(() => recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN));
    assert.equal(res.recorded, true);
    assert.ok(!commentText().includes(blocked.receipt));
    assert.ok(commentText().includes('none kept for this run'));
    assert.equal(runsStored()[0].pinned, false);
  });

  test('a refused override pins nothing', async () => {
    site.issues = [SECURITY_BUG];
    await invokePanel('evaluate');
    site.viewerCanEdit = false;
    assert.equal((await invokePanel('override', OVERRIDE)).ok, false);
    assert.equal((await invokePanel('override', { ...OVERRIDE, reason: 'short' })).ok, false);
    assert.ok(runsStored().every((x) => x.pinned === false));
  });
});

describe('the workflow validator and history', () => {
  const moveShip7 = () => validateTransition({ issue: { id: '1', key: 'SHIP-7' }, user: { accountId: 'acc-nobody' } });

  test('a validator run is never written to history, so the panel history only answers the panel\'s question', async () => {
    site.gated['SHIP-7'] = { labels: ['security-critical', 'service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [SECURITY_BUG];
    // The validator leaves SHIP-7 out of its own gate, so its answer is "may move".
    assert.deepEqual(await moveShip7(), { result: true });
    assert.equal(store.size, 0);

    // The panel counts SHIP-7 and records BLOCK.
    const panelRun = await panel({ call: { functionKey: 'evaluate' }, context: { extension: { issue: { key: 'SHIP-7' } } } }, { principal: { accountId: 'acc-dev' } });
    assert.equal(panelRun.data.verdict, 'BLOCK');
    assert.equal(runsStored().length, 1);

    // More transitions change nothing in storage, and the panel's receipt stands.
    assert.deepEqual(await moveShip7(), { result: true });
    assert.deepEqual(await moveShip7(), { result: true });
    assert.equal(runsStored().length, 1);
    assert.deepEqual(runsStored().map((x) => [x.verdict, x.via]), [['BLOCK', 'panel']]);
    const again = await panel({ call: { functionKey: 'evaluate' }, context: { extension: { issue: { key: 'SHIP-7' } } } }, { principal: { accountId: 'acc-dev' } });
    assert.equal(again.data.receipt, panelRun.data.receipt);
  });

  test('the validator still decides the same way when history storage is down', async () => {
    site.issues = [SECURITY_BUG];
    historyFaults.read = true;
    historyFaults.write = true;
    const refused = await validateTransition({ issue: { id: '1', key: 'SHIP-1' } });
    assert.equal(refused.result, false);
    assert.match(refused.errorMessage, /BLOCKED/);
    site.issues = [];
    assert.deepEqual(await validateTransition({ issue: { id: '1', key: 'SHIP-1' } }), { result: true });
  });
});

describe('panel history resolver', () => {
  test('state changes for the issue, newest first, with what changed', async () => {
    // A real page id is a number. The default fake page uses its title as its id.
    site.pages = [{ content: { id: '424242', type: 'page', title: 'Payments rollback runbook', _links: { webui: '/spaces/OPS/pages/424242' } }, lastModified: daysAgo(2) }];
    await invokePanel('evaluate');
    site.issues = [SECURITY_BUG];
    const blocked = (await invokePanel('evaluate')).data;
    const res = await invokePanel('history');
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.runs.map((r) => [r.verdict, r.score, r.via]), [['BLOCK', 60, 'panel'], ['PASS', 100, 'panel']]);
    assert.equal(res.data.runs[0].receipt, blocked.receipt);
    assert.deepEqual(res.data.changes.verdict, { from: 'PASS', to: 'BLOCK' });
    assert.deepEqual(res.data.changes.rules[0].added, ['SHIP-7']);
    // Ids and codes only: nothing a person wrote.
    assert.doesNotMatch(JSON.stringify(res), /SQL injection|rollback runbook|acc-/i);
    assert.ok(!('inputs' in res.data.runs[0]) && !('policy' in res.data.runs[0]));
  });

  test('no runs yet is an empty list', async () => {
    assert.deepEqual((await invokePanel('history')).data, { runs: [], changes: null, kept: 50 });
  });

  test('a viewer who cannot see the issue is refused, checked as the viewer, and nothing is read from storage', async () => {
    site.issues = [SECURITY_BUG];
    await invokePanel('evaluate');
    calls.length = 0;
    site.hiddenFromViewer = ['SHIP-1'];
    historyFaults.read = true; // a storage read would throw: the refusal must come first
    const res = await invokePanel('history');
    assert.deepEqual(res, { ok: false, code: 'FORBIDDEN', error: 'Janus shows gate history to people who can see this issue.' });
    assert.deepEqual(calls.map((c) => [c.as, c.path]), [['user', '/rest/api/3/issue/bulkfetch']]);
    assert.deepEqual(JSON.parse(calls[0].init.body).issueIdsOrKeys, ['SHIP-1']);
  });

  test('if Jira does not answer the visibility question, nothing is returned, and it is a failure to load, not a refusal', async () => {
    await invokePanel('evaluate');
    calls.length = 0;
    site.bulkfetchDown = true;
    historyFaults.read = true; // a storage read would throw: the check must stop it first
    const errors = mock.method(console, 'error', () => {});
    const res = await invokePanel('history');
    errors.mock.restore();
    assert.deepEqual(res, { ok: false, code: 'ERROR', error: 'History could not be loaded. Try again.' });
    assert.deepEqual(calls.map((c) => [c.as, c.path]), [['user', '/rest/api/3/issue/bulkfetch']]);
    // A reply that is not a list of issues is not a yes either.
    site.bulkfetchDown = false;
    site.bulkfetchReply = { errors: ['x'] };
    const odd = mock.method(console, 'error', () => {});
    assert.equal((await invokePanel('history')).code, 'ERROR');
    odd.mock.restore();
  });

  test('the issue comes from the Forge context; a key in the payload is ignored', async () => {
    site.gated['SHIP-2'] = { labels: [], components: [], fixVersions: [] };
    site.issues = [SECURITY_BUG];
    await evaluateReleaseGate({ issueKey: 'SHIP-2' }, DEV);
    const res = await invokePanel('history', { issueKey: 'SHIP-2', target: 'SHIP-2', projectKey: 'SHIP' });
    assert.deepEqual(res.data.runs, []);
    assert.deepEqual(JSON.parse(calls.findLast((c) => c.path === '/rest/api/3/issue/bulkfetch').init.body).issueIdsOrKeys, ['SHIP-1']);
  });

  test('with no issue in the context, nothing is returned', async () => {
    const res = await panel({ call: { functionKey: 'history' }, context: { extension: {} } }, { principal: { accountId: 'acc-dev' } });
    assert.equal(res.ok, false);
    assert.equal(calls.length, 0);
  });

  test('a storage failure is reported generically', async () => {
    await invokePanel('evaluate');
    historyFaults.read = true;
    const errors = mock.method(console, 'error', () => {});
    const res = await invokePanel('history');
    errors.mock.restore();
    assert.deepEqual(res, { ok: false, code: 'ERROR', error: 'History could not be loaded. Try again.' });
  });
});

describe('what the panel needs from a result', () => {
  test('viewer.canOverride: the engine allows an override and the viewer holds Edit Issues, asked as the viewer', async () => {
    site.issues = [SECURITY_BUG];
    const yes = (await invokePanel('evaluate')).data;
    assert.deepEqual(yes.viewer, { canOverride: true });
    assert.equal(calls.find((c) => c.path.startsWith('/rest/api/3/mypermissions')).as, 'user');

    site.viewerCanEdit = false;
    assert.deepEqual((await invokePanel('evaluate')).data.viewer, { canOverride: false });
    site.viewerCanEdit = true;
    site.myPermissionsDown = true;
    assert.deepEqual((await invokePanel('evaluate')).data.viewer, { canOverride: false });
  });

  test('when the engine says no override can be recorded, Jira is not asked', async () => {
    const pass = (await invokePanel('evaluate')).data;
    assert.deepEqual(pass.viewer, { canOverride: false });
    site.jiraDown = true;
    const unreadable = (await invokePanel('evaluate')).data;
    assert.equal(unreadable.verdict, 'BLOCK');
    assert.deepEqual(unreadable.viewer, { canOverride: false });
    assert.equal(calls.filter((c) => c.path.startsWith('/rest/api/3/mypermissions')).length, 0);
  });

  test('a rule whose source could not be read names the source and the error; its message is unchanged', async () => {
    site.confluenceDown = true;
    const r = (await invokePanel('evaluate')).data;
    const runbook = r.rules.find((x) => x.rule === 'RUNBOOK_FRESHNESS');
    assert.equal(runbook.source, 'confluence');
    assert.equal(runbook.error, 'Confluence search returned HTTP 401');
    assert.equal(runbook.message, 'Could not verify: confluence lookup failed (Confluence search returned HTTP 401).');
    assert.ok(r.rules.filter((x) => x.code !== 'SOURCE_UNAVAILABLE').every((x) => !('source' in x) && !('error' in x)));
  });

  test('an active override carries when it started, for the time-remaining bar', async () => {
    site.issues = [SECURITY_BUG];
    await invokePanel('override', { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 });
    const o = (await invokePanel('evaluate')).data.override;
    assert.equal(Date.parse(o.expiresAt) - Date.parse(o.createdAt), 4 * 3600000);
    assert.equal(o.createdAt, overridesStored()[0].createdAt);
  });

  test('issueTextRedacted is true only when an issue summary was withheld, not for the runbook title', async () => {
    site.issues = [SECURITY_BUG];
    const seen = (await invokePanel('evaluate')).data;
    assert.equal(seen.evidenceRedacted, true); // the runbook title is withheld from everyone
    assert.equal(seen.issueTextRedacted, false);
    site.hiddenFromViewer = ['SHIP-7'];
    assert.equal((await invokePanel('evaluate')).data.issueTextRedacted, true);
  });
});

// ---------------------------------------------------------------------------
// Receipts and history against the rules as fixed: an unreadable policy layer, a fix version
// name the gate cannot query, and an override the engine refuses.
// ---------------------------------------------------------------------------
describe('a blocked-by-policy verdict still hashes, records and reproduces', () => {
  const policyWarnings = (r) => r.warnings.filter((w) => w.rule === 'POLICY_CONFIG');
  const CASES = {
    'the JANUS_POLICY variable is not a JSON object': () => { process.env.JANUS_POLICY = '{not json'; },
    'the stored policy record is damaged': () => { store.set('policy:v1', 'garbage'); },
    'both': () => { process.env.JANUS_POLICY = '[1, 2]'; store.set('policy:v1', 42); },
    'a stored value is not valid': () => { store.set('policy:v1', { freezeWindows: 'none', maxUnfinishedIssues: 'many' }); },
  };

  for (const [name, arrange] of Object.entries(CASES)) {
    test(name, async () => {
      const { reproduce, policyHash } = await import('../src/policy/receipt.js');
      arrange();
      site.issues = [SECURITY_BUG];
      const r = await quietly(() => evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV));
      assert.equal(r.verdict, 'BLOCK');
      assert.deepEqual([ruleOf(r, 'CHANGE_FREEZE').code, ruleOf(r, 'RELEASE_SCOPE_COMPLETE').code], ['POLICY_INVALID', 'POLICY_INVALID']);
      assert.match(r.receipt, FP);
      assert.deepEqual(historyWarnings(r), []);
      // The hash is of the policy in effect, the one get-policy-rules reports.
      assert.equal(r.policyHash, policyHash((await quietly(getPolicyRules)).policy));

      assert.equal(runsStored().length, 1);
      const record = runsStored()[0];
      assert.equal(record.fingerprint, r.receipt);
      assert.deepEqual(record.inputs.policyBlocking, ['freezeWindows', 'maxUnfinishedIssues']);
      assert.deepEqual(record.rules.filter((x) => x.code === 'POLICY_INVALID').map((x) => x.rule), ['CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE']);
      assert.equal(reproduce(record), true);
      // Neither the unreadable text nor the marker that stands in for it is stored.
      assert.doesNotMatch(JSON.stringify([...runsStored(), ...receiptsStored()]), /unreadable|garbage|not json|"none"|"many"/);

      // The panel sees the same state and the same receipt; the policy warning is still there.
      const inPanel = (await quietly(() => invokePanel('evaluate'))).data;
      assert.equal(inPanel.receipt, r.receipt);
      assert.equal(policyWarnings(inPanel).length, policyWarnings(r).length);
      assert.deepEqual(inPanel.viewer, { canOverride: false });
      assert.equal(runsStored().length, 1);

      // It cannot be overridden, and the refusal neither pins nor cites the record.
      const refused = await quietly(() => invokePanel('override', OVERRIDE));
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'INVALID_OVERRIDE');
      assert.match(refused.error, /a stored policy value is not valid, and a Jira admin must correct it on the Janus policy page first/);
      assert.equal(site.comments.length, 0);
      assert.equal(runsStored()[0].pinned, false);
    });
  }

  test('repairing the policy is a new state with a new receipt; the policy hash moves only if the policy in effect did', async () => {
    store.set('policy:v1', 'garbage');
    const blocked = await quietly(() => evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV));
    await quietly(() => resetPolicy({ by: 'acc-admin' }));
    const repaired = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(repaired.verdict, 'PASS');
    assert.notEqual(repaired.receipt, blocked.receipt);
    // Damaged storage fell back to the defaults for every key, so the policy in effect is the same.
    assert.equal(repaired.policyHash, blocked.policyHash);
    const h = (await invokePanel('history')).data;
    assert.deepEqual(h.runs.map((x) => x.verdict), ['PASS', 'BLOCK']);
    assert.deepEqual(h.changes.rules.map((x) => [x.rule, x.code.from, x.code.to]), [['CHANGE_FREEZE', 'POLICY_INVALID', 'OK'], ['RELEASE_SCOPE_COMPLETE', 'POLICY_INVALID', 'RELEASE_SCOPE_NOT_CHECKED']]);
    assert.equal(h.changes.policyChanged, false);
  });
});

describe('receipts with a fix version name the gate will not put in a query', () => {
  const story = (key, versions, over = {}) => issue(key, { fixVersions: versions.map((name) => ({ name })), ...over });
  const gatedOn = (name) => {
    site.gated['SHIP-1'] = { labels: ['service:payments'], components: [], fixVersions: [{ name }] };
  };

  test('the name the rule counted against is in the stored inputs, and the run reproduces', async () => {
    const { reproduce } = await import('../src/policy/receipt.js');
    for (const name of ['2.0 (hotfix)', 'He said "ship it"', "v1' OR project = OPS --", 'v3\u0000 (rc)\n‮']) {
      store.clear();
      store.set('policy:v1', { maxUnfinishedIssues: 0 });
      gatedOn(name);
      site.issues = [story('SHIP-1', [name]), story('SHIP-20', [name]), story('SHIP-21', ['v2.4.0'])];
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.deepEqual([ruleOf(r, 'RELEASE_SCOPE_COMPLETE').code, r.scope.releaseTag], ['UNFINISHED_WORK', null], JSON.stringify(name));
      assert.match(r.receipt, FP);
      const record = runsStored()[0];
      assert.equal(record.scope.releaseTag, null);
      assert.equal(typeof record.inputs.releaseTag, 'string');
      assert.deepEqual(record.inputs.sources.release, { ok: true });
      assert.deepEqual(record.rules.find((x) => x.rule === 'RELEASE_SCOPE_COMPLETE').ids, ['SHIP-20']);
      assert.equal(reproduce(record), true, JSON.stringify(name));
      // Finishing the other issue is a new state; asking again is not.
      site.issues = [story('SHIP-1', [name]), story('SHIP-21', ['v2.4.0'])];
      const done = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.notEqual(done.receipt, r.receipt);
      assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).receipt, done.receipt);
      assert.ok(runsStored().every((x) => reproduce(x) === true));
    }
  });

  test('a name with nothing usable left: could not verify is recorded as such, reproduces, and names its source for the panel', async () => {
    const { reproduce } = await import('../src/policy/receipt.js');
    for (const name of ['\u0000\u0007', '‮', '   ', '']) {
      store.clear();
      store.set('policy:v1', { maxUnfinishedIssues: 5 });
      gatedOn(name);
      const shown = (await invokePanel('evaluate')).data;
      const rule = ruleOf(shown, 'RELEASE_SCOPE_COMPLETE');
      assert.deepEqual([rule.code, rule.source, rule.error], ['SOURCE_UNAVAILABLE', 'release', 'the fix version name has no usable characters'], JSON.stringify(name));
      assert.match(shown.receipt, FP);
      const record = runsStored()[0];
      assert.deepEqual(record.inputs.sources.release, { ok: false });
      assert.deepEqual(record.rules.find((x) => x.rule === 'RELEASE_SCOPE_COMPLETE'), { rule: 'RELEASE_SCOPE_COMPLETE', status: 'BLOCK', code: 'SOURCE_UNAVAILABLE', ids: [] });
      assert.equal(reproduce(record), true, JSON.stringify(name));
      assert.deepEqual(shown.viewer, { canOverride: false });
    }
  });
});

describe('an override the engine refuses, as the panel sees it', () => {
  test('the gate changed after the panel offered the form: the refusal carries the engine\'s reason and nothing is cited or pinned', async () => {
    site.issues = [SECURITY_BUG];
    const offered = (await invokePanel('evaluate')).data;
    assert.deepEqual([offered.canOverride, offered.viewer.canOverride], [true, true]);
    site.confluenceDown = true; // a source goes down before the form is sent
    const res = await invokePanel('override', OVERRIDE);
    assert.deepEqual([res.ok, res.code], [false, 'INVALID_OVERRIDE']);
    assert.equal(res.error, 'Invalid override: a source could not be read, and an override never covers what could not be checked.');
    assert.equal(site.comments.length, 0);
    assert.equal(overridesStored().length, 0);
    assert.ok(runsStored().every((x) => x.pinned === false));
    // The next run tells the viewer the same thing before they try again.
    const now = (await invokePanel('evaluate')).data;
    assert.deepEqual([now.canOverride, now.viewer.canOverride], [false, false]);
    assert.equal(ruleOf(now, 'OVERRIDE_CHECK').message, 'A source could not be read. Overrides never cover that.');
  });

  test('a second override while one applies is refused with the reason, and the first receipt stays the cited one', async () => {
    site.issues = [SECURITY_BUG];
    const blocked = (await invokePanel('evaluate')).data;
    assert.equal((await invokePanel('override', OVERRIDE)).ok, true);
    const again = await invokePanel('override', OVERRIDE);
    assert.deepEqual([again.ok, again.code], [false, 'INVALID_OVERRIDE']);
    assert.match(again.error, /an override already covers the current failures/);
    assert.equal(site.comments.length, 1);
    assert.equal(overridesStored().length, 1);
    assert.deepEqual(runsStored().filter((x) => x.pinned).map((x) => x.fingerprint), [blocked.receipt]);
    assert.deepEqual((await invokePanel('evaluate')).data.viewer, { canOverride: false });
  });
});

// ---------------------------------------------------------------------------
// Which runs get a receipt: only targets that exist
// ---------------------------------------------------------------------------
describe('history is kept only for targets that exist', () => {
  const NOTE = 'No receipt for this run. Receipts are kept for an issue, for a whole project, and for a release whose exact name exists in the project, when no service name is given.';
  const UNCONFIRMED = 'No receipt for this run. Janus could not confirm that the release exists in the project.';
  const historyKeys = () => [...store.keys()].filter((k) => k.startsWith('gate-'));
  const versionCalls = () => calls.filter((c) => /\/project\/[^/]+\/versions$/.test(c.path));

  test('many made-up release tags write nothing, and each run still gets its verdict', async () => {
    site.issues = [SECURITY_BUG];
    for (let n = 0; n < 60; n += 1) {
      const r = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: `made-up-${n}` }, DEV);
      assert.equal(r.verdict, 'BLOCK', String(n));
      assert.equal(r.score, 60);
      assert.equal(r.receipt, null);
      assert.equal(r.stateSince, null);
      assert.match(r.policyHash, FP);
      assert.deepEqual(historyWarnings(r), [{ rule: 'HISTORY', message: NOTE }]);
    }
    assert.deepEqual(historyKeys(), []);
    assert.equal(store.size, 0);
  });

  test('many made-up service names write nothing, for a project and for a release that exists', async () => {
    for (let n = 0; n < 60; n += 1) {
      const forProject = await evaluateReleaseGate({ projectKey: 'SHIP', serviceName: `svc-${n}` }, DEV);
      const forRelease = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0', serviceName: `svc-${n}` }, DEV);
      for (const r of [forProject, forRelease]) {
        assert.ok(['PASS', 'WARN', 'BLOCK'].includes(r.verdict));
        assert.equal(r.receipt, null);
        assert.deepEqual(historyWarnings(r), [{ rule: 'HISTORY', message: NOTE }]);
      }
    }
    assert.deepEqual(historyKeys(), []);
    // A service name settles it without asking Jira anything more.
    assert.equal(versionCalls().length, 0);
  });

  test('an empty service name is the same as none: the run is recorded', async () => {
    const forProject = await evaluateReleaseGate({ projectKey: 'SHIP', serviceName: '' }, DEV);
    const forRelease = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0', serviceName: '   ' }, DEV);
    for (const r of [forProject, forRelease]) {
      assert.match(r.receipt, FP);
      assert.deepEqual(historyWarnings(r), []);
    }
    assert.deepEqual(runsStored().map((x) => x.target).sort(), ['project:SHIP', 'release:SHIP:v2.4.0']);
  });

  test('if Jira never answers the version lookup, the verdict still comes back in time, unrecorded', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    site.issues = [SECURITY_BUG];
    site.versionsHang = true;
    const pending = evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, DEV);
    let settled = false;
    pending.then(() => { settled = true; });
    for (let i = 0; i < 20 && !settled; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    t.mock.timers.tick(2000);
    const r = await pending;
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.receipt, null);
    assert.deepEqual(historyWarnings(r), [{ rule: 'HISTORY', message: UNCONFIRMED }]);
    assert.deepEqual(historyKeys(), []);
  });

  test('a tag that differs from a real version only in case or spacing is not that version', async () => {
    for (const tag of ['V2.4.0', 'v2.4.0 ', ' v2.4.0', 'v2.4', 'v2.4.0+a', 'v2.4.0/a']) {
      const r = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: tag }, DEV);
      // Surrounding spaces are trimmed on the way in, so those two are the real version.
      const real = tag.trim() === 'v2.4.0';
      assert.equal(r.receipt === null, !real, JSON.stringify(tag));
    }
    assert.deepEqual(runsStored().map((x) => x.target), ['release:SHIP:v2.4.0']);
  });

  test('what does get a receipt: an issue, a whole project, and a release that exists', async () => {
    const forIssue = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const forProject = await evaluateReleaseGate({ projectKey: 'SHIP' }, DEV);
    const forRelease = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, DEV);
    for (const r of [forIssue, forProject, forRelease]) {
      assert.match(r.receipt, FP);
      assert.deepEqual(historyWarnings(r), []);
    }
    assert.deepEqual(runsStored().map((x) => x.target).sort(), ['SHIP-1', 'project:SHIP', 'release:SHIP:v2.4.0']);
    // Jira is asked for the versions once, as the app, and only for the release gate.
    assert.deepEqual(versionCalls().map((c) => [c.as, c.path]), [['app', '/rest/api/3/project/SHIP/versions']]);
  });

  test('an issue keeps its one history whatever service or release a caller adds: the issue\'s own values are used', async () => {
    const plain = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    for (let n = 0; n < 20; n += 1) {
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: `svc-${n}`, releaseTag: `tag-${n}` }, DEV);
      assert.equal(r.receipt, plain.receipt);
    }
    assert.equal(runsStored().length, 1);
    assert.equal(versionCalls().length, 0);
  });

  test('if Jira cannot list the versions, the run is not recorded and says so; the verdict is unchanged', async () => {
    site.issues = [SECURITY_BUG];
    const recorded = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, DEV);
    for (const arrange of [() => { site.versionsDown = true; }, () => { site.versionsDown = false; site.versionsReply = { values: [] }; }]) {
      store.clear();
      arrange();
      const r = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, DEV);
      assert.equal(decided(r), decided(recorded));
      assert.equal(r.receipt, null);
      assert.deepEqual(historyWarnings(r), [{ rule: 'HISTORY', message: UNCONFIRMED }]);
      assert.deepEqual(historyKeys(), []);
    }
  });

  test('the verdict is the same whether or not the run is recorded', async () => {
    site.issues = [SECURITY_BUG];
    site.pages = [page('Payments rollback runbook', daysAgo(45))];
    site.versions = ['v2.4.0', 'made-up'];
    const recorded = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'made-up' }, DEV);
    assert.match(recorded.receipt, FP);
    store.clear();
    site.versions = ['v2.4.0'];
    const unrecorded = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'made-up' }, DEV);
    assert.equal(unrecorded.receipt, null);
    assert.equal(decided(unrecorded), decided(recorded));
  });

  test('nothing in the MCP input can say "this version exists"', async () => {
    const claims = { projectVersions: ['made-up'], knownVersions: ['made-up'], record: true, versions: ['made-up'], via: 'board', unrecordedNote: null };
    const r = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'made-up', ...claims }, DEV);
    assert.equal(r.receipt, null);
    assert.deepEqual(historyWarnings(r), [{ rule: 'HISTORY', message: NOTE }]);
    assert.deepEqual(historyKeys(), []);
    assert.equal(versionCalls().length, 1); // Jira was still asked
  });

  test('a server-side caller that has just read the versions passes them in, and Jira is not asked again', async () => {
    const { runGate } = await import('../src/lib/gate.js');
    const reader = fakeRequester('app');
    const known = await runGate({ projectKey: 'SHIP', releaseTag: 'v9.9.9' }, { reader, via: 'board', projectVersions: ['v2.4.0', 'v9.9.9'] });
    assert.match(known.receipt, FP);
    assert.equal(runsStored()[0].via, 'board');
    const unknown = await runGate({ projectKey: 'SHIP', releaseTag: 'v0.0.1' }, { reader, via: 'board', projectVersions: ['v2.4.0', 'v9.9.9'] });
    assert.equal(unknown.receipt, null);
    assert.deepEqual(historyWarnings(unknown), [{ rule: 'HISTORY', message: NOTE }]);
    assert.equal(versionCalls().length, 0);
    // Anything that is not a list is not an answer: Jira is asked.
    await runGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, { reader, via: 'board', projectVersions: 'v2.4.0' });
    assert.equal(versionCalls().length, 1);
  });

  test('the workflow validator asks nothing about versions and stays silent about receipts', async () => {
    site.issues = [SECURITY_BUG];
    const refused = await validateTransition({ issue: { id: '1', key: 'SHIP-1' } });
    assert.equal(refused.result, false);
    assert.doesNotMatch(refused.errorMessage, /receipt/i);
    assert.equal(versionCalls().length, 0);
    assert.deepEqual(historyKeys(), []);
  });
});

describe('one history per issue, and a change of what was checked is shown', () => {
  test('moving the issue to another service is a scope change in "what changed", not a mystery', async () => {
    site.pages = [{ content: { id: '424242', type: 'page', title: 'Payments rollback runbook', _links: { webui: '/x' } }, lastModified: daysAgo(2) }];
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })];
    const before = (await invokePanel('evaluate')).data;
    assert.equal(before.verdict, 'BLOCK');
    site.gated['SHIP-1'] = { labels: ['service:search'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    const after = (await invokePanel('evaluate')).data;
    assert.equal(after.verdict, 'PASS');
    assert.notEqual(after.receipt, before.receipt);

    const h = (await invokePanel('history')).data;
    assert.equal(h.runs.length, 2); // one stream for the issue
    assert.deepEqual(h.changes.scope, { releaseTag: null, serviceName: { from: 'payments', to: 'search' } });
    assert.deepEqual(h.changes.rules.find((r) => r.rule === 'NO_ACTIVE_INCIDENTS').removed, ['OPS-3']);
    assert.deepEqual(runsStored().map((x) => x.target), ['SHIP-1', 'SHIP-1']);
  });

  test('moving the issue to another release is a scope change too', async () => {
    await invokePanel('evaluate');
    site.gated['SHIP-1'] = { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.5.0' }] };
    await invokePanel('evaluate');
    const h = (await invokePanel('history')).data;
    assert.deepEqual(h.changes.scope, { releaseTag: { from: 'v2.4.0', to: 'v2.5.0' }, serviceName: null });
    assert.equal(h.changes.changed, true);
  });
});

describe('what the history resolver returns about evidence', () => {
  test('ids only: an issue the viewer cannot see is named by its key, as on every verdict, and never by its text', async () => {
    site.pages = [{ content: { id: '424242', type: 'page', title: 'MARKER-TITLE rollback runbook', _links: { webui: '/x' } }, lastModified: daysAgo(2) }];
    await invokePanel('evaluate');
    site.issues = [issue('SHIP-7', { summary: 'MARKER-SUMMARY sql injection', labels: ['security-critical'] })];
    site.hiddenFromViewer = ['SHIP-7'];
    const shown = (await invokePanel('evaluate')).data;
    // The verdict itself already gives this viewer the key and withholds the summary.
    assert.equal(shown.rules[0].evidence[0].label, 'SHIP-7');
    const res = await invokePanel('history');
    assert.equal(res.ok, true);
    const serialised = JSON.stringify(res);
    assert.ok(serialised.includes('"SHIP-7"'));
    assert.ok(serialised.includes('"424242"'));
    assert.doesNotMatch(serialised, /MARKER-|"summary"|"title"|"label"|"safeLabel"|"url"|"evidence"|https?:|acc-/i);
    // Each rule is exactly a rule id, a status, a reason code and a list of ids.
    for (const run of res.data.runs) for (const rule of run.rules) assert.deepEqual(Object.keys(rule), ['rule', 'status', 'code', 'ids']);
    assert.deepEqual(res.data.changes.rules[0], { rule: 'NO_OPEN_BLOCKERS', status: { from: 'PASS', to: 'BLOCK' }, code: { from: 'OK', to: 'OPEN_BLOCKERS' }, added: ['SHIP-7'], removed: [] });
  });
});

describe('caller permission checks that do not need the app to be an admin', () => {
  const OUTSIDER = asCaller('acc-outsider'); // not granted anything by the app-side lookup
  const userChecks = () => calls.filter((c) => c.as === 'user' && c.path.startsWith('/rest/api/3/mypermissions'));

  test('evaluate: a caller who holds Browse Projects as themselves is served when the app-side lookup is refused', async () => {
    site.permissionLookupDown = true; // user/permission/search needs Administer: 403 for the app
    site.userPerms = { BROWSE_PROJECTS: true };
    site.grants.BROWSE_PROJECTS.SHIP.push('acc-outsider'); // the issue is visible to this user (bulkfetch as the user)
    const byIssue = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, OUTSIDER);
    assert.equal(byIssue.verdict, 'PASS');
    const byProject = await evaluateReleaseGate({ projectKey: 'SHIP' }, OUTSIDER);
    assert.equal(byProject.verdict, 'PASS');
    assert.equal(visibilityChecks()[0], 'SHIP-1');
    assert.ok(userChecks().some((c) => param(c.path, 'permissions') === 'BROWSE_PROJECTS' && param(c.path, 'projectKey') === 'SHIP'));
  });

  test('evaluate: the caller check is not trusted past a no: a no from both checks is refused', async () => {
    site.permissionLookupDown = true;
    site.userPerms = { BROWSE_PROJECTS: false };
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, OUTSIDER);
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(searches().length, 0);
  });

  test('evaluate: an error from the caller check, with the lookup also failing, is refused', async () => {
    site.permissionLookupDown = true;
    site.userPerms = { BROWSE_PROJECTS: true };
    site.userPermsDown = true;
    const r = await evaluateReleaseGate({ projectKey: 'SHIP' }, OUTSIDER);
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(searches().length, 0);
  });

  test('evaluate: the existing lookup is still the fallback when the caller check cannot answer', async () => {
    site.bulkfetchDown = true;
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'PASS');
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, OUTSIDER)).error, 'FORBIDDEN');
  });

  test('override: Administer Projects held as the caller is enough when the app-side lookup is refused', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    site.userPerms = { BROWSE_PROJECTS: true, ADMINISTER_PROJECTS: true };
    const out = await recordGateOverride({ issueKey: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 }, OUTSIDER);
    assert.equal(out.error, undefined);
    assert.equal(site.comments.length, 1);
    const asked = userChecks().find((c) => param(c.path, 'permissions') === 'ADMINISTER_PROJECTS');
    assert.equal(param(asked.path, 'issueKey'), 'SHIP-1');
  });

  test('override: without Administer Projects as the caller and no lookup, nothing is stored', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    site.userPerms = { ADMINISTER_PROJECTS: false };
    const out = await recordGateOverride({ issueKey: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 }, DEV);
    assert.equal(out.error, 'FORBIDDEN');
    assert.equal(site.comments.length, 0);
    assert.equal(store.size, 0);
  });

  test('evaluate: an issue the caller cannot see is withheld even when the caller holds Browse Projects on its project', async () => {
    site.issues = [SECURITY_BUG];
    site.userPerms = { BROWSE_PROJECTS: true }; // a project-level check would say yes, and so does the app-side lookup
    site.hiddenFromViewer = ['SHIP-7']; // issue security: bulkfetch as the caller does not return it
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.evidenceRedacted, true);
    assert.ok(!JSON.stringify(r).includes('SQL injection'));
    assert.ok(r.evidenceLinks.some((l) => l.label === 'SHIP-7'));
  });

  test('evaluate: an issue the caller cannot see is final: the app-side lookup is not asked', async () => {
    site.grants.BROWSE_PROJECTS.SHIP.push('acc-outsider'); // the lookup would say yes
    site.hiddenFromViewer = ['SHIP-1'];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, OUTSIDER);
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(permissionLookups().length, 0);
  });

  test('evaluate: a caller who has not authorised the app is told to, and still refused', async () => {
    site.permissionLookupDown = true;
    site.needsConsent = true;
    for (const input of [{ issueKey: 'SHIP-1' }, { projectKey: 'SHIP' }]) {
      const r = await evaluateReleaseGate(input, DEV);
      assert.equal(r.error, 'FORBIDDEN');
      assert.equal(r.verdict, 'BLOCK');
      assert.match(r.message, /Authorise the Janus app/);
    }
    assert.equal(searches().length, 0);
  });

  test('evaluate: any other failure keeps the plain refusal, without the authorise advice', async () => {
    site.permissionLookupDown = true;
    site.bulkfetchDown = true;
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.error, 'FORBIDDEN');
    assert.doesNotMatch(r.message, /Authorise/);
  });

  // The caller's own check could not answer, the app-side lookup grants Browse: the verdict is
  // served, but nothing issue-specific is. Evidence summaries, the override reason and the
  // recorder are all withheld, because the lookup answers at project level.
  for (const [name, fault] of [['has not authorised the app', 'needsConsent'], ['own issue check fails with a 500', 'bulkfetchDown']]) {
    test(`evaluate: a caller whose ${name} gets the verdict but no summary, override reason or recorder`, async () => {
      site.issues = [SECURITY_BUG];
      const rec = await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN);
      assert.equal(rec.error, undefined);
      site[fault] = true;
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV); // DEV is granted Browse by the lookup
      assert.equal(r.verdict, 'PASS');
      assert.equal(r.evidenceRedacted, true);
      const text = JSON.stringify(r);
      for (const secret of ['SQL injection', OVERRIDE.reason, 'acc-admin']) assert.ok(!text.includes(secret), secret);
      assert.equal(r.override.reason, null);
      assert.equal(r.override.recordedBy, null);
    });
  }

  test('evaluate: a reply that does not say whether the permission is held is a no', async () => {
    site.permissionLookupDown = true;
    site.userPerms = {};
    site.userPermsMalformed = true;
    assert.equal((await evaluateReleaseGate({ projectKey: 'SHIP' }, DEV)).error, 'FORBIDDEN');
  });

  test('override: a caller who has not authorised the app is told to, and nothing is stored', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    site.needsConsent = true;
    const out = await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN);
    assert.equal(out.error, 'FORBIDDEN');
    assert.match(out.message, /Authorise the Janus app/);
    assert.equal(site.comments.length, 0);
    assert.equal(store.size, 0);
  });

  test('override: a clear no as the caller with the lookup failing is FORBIDDEN, not GATE_ERROR', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    site.userPerms = { ADMINISTER_PROJECTS: false };
    assert.equal((await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN)).error, 'FORBIDDEN');
  });

  test('override: a no as the caller is not final: the app-side lookup can still grant it (existing behaviour, pinned)', async () => {
    site.issues = [SECURITY_BUG];
    site.userPerms = { ADMINISTER_PROJECTS: false };
    assert.equal((await recordGateOverride({ issueKey: 'SHIP-1', ...OVERRIDE }, ADMIN)).error, undefined);
  });
});

describe('caller identity from the Forge context', () => {
  test('an account id on the context argument itself is accepted', async () => {
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, { accountId: 'acc-dev' })).verdict, 'PASS');
  });

  test('the principal wins over a different account id on the context', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, { accountId: 'acc-dev', principal: { accountId: 'acc-outsider' } });
    assert.equal(r.error, 'FORBIDDEN');
  });

  test('no account id in the context means refused, whatever the payload says', async () => {
    const payload = { issueKey: 'SHIP-1', accountId: 'acc-dev', context: { accountId: 'acc-dev' }, principal: { accountId: 'acc-dev' } };
    for (const ctx of [undefined, {}, { accountId: '  ' }, { accountId: 42 }, { principal: {}, accountId: null }]) {
      const r = await evaluateReleaseGate(payload, ctx);
      assert.equal(r.error, 'FORBIDDEN');
      assert.equal(r.verdict, 'BLOCK');
    }
    assert.equal((await recordGateOverride({ ...payload, approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 }, {})).error, 'FORBIDDEN');
    assert.equal(calls.length, 0);
  });
});

describe('a project or release gate confirms the app can read the project', () => {
  const sourceCode = (r) => ruleOf(r, 'NO_OPEN_BLOCKERS').code;

  test('a project the app cannot read is "could not verify", never a pass with zero issues', async () => {
    for (const status of [403, 404, 500]) {
      site.unreadableProjects = ['SHIP'];
      site.unreadableStatus = status;
      site.issues = []; // what a search the app cannot browse would show
      for (const input of [{ projectKey: 'SHIP' }, { projectKey: 'SHIP', releaseTag: 'v2.4.0' }]) {
        const r = await evaluateReleaseGate(input, DEV);
        assert.equal(r.verdict, 'BLOCK', `${status} ${JSON.stringify(input)}`);
        assert.equal(sourceCode(r), 'SOURCE_UNAVAILABLE', `${status} ${JSON.stringify(input)}`);
      }
      assert.equal(searches().filter((c) => !/issuetype in/.test(JSON.parse(c.init.body).jql)).length, 0, 'no blocker search is made for a project that could not be read');
      calls.length = 0;
    }
  });

  test('a project that fails with a thrown error is also "could not verify"', async () => {
    site.explodeProject = true;
    const r = await evaluateReleaseGate({ projectKey: 'SHIP' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(sourceCode(r), 'SOURCE_UNAVAILABLE');
  });

  test('a readable project is gated as before, and the project is read as the app', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'SHIP' }, DEV);
    assert.equal(r.verdict, 'PASS');
    const read = calls.filter((c) => /^\/rest\/api\/3\/project\/SHIP$/.test(c.path));
    assert.equal(read.length, 1);
    assert.equal(read[0].as, 'app');
  });

  test('an issue gate does not read the project: it already read the issue', async () => {
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(calls.filter((c) => /^\/rest\/api\/3\/project\/[^/]+$/.test(c.path)).length, 0);
  });
});

const { shortHash } = await import('../src/policy/panel.js');
const { policyHash: policyHashOf } = await import('../src/policy/receipt.js');

describe('one policy fingerprint on every surface', () => {
  const stateOfPolicyPage = async () => {
    const { normalizePolicy } = await import('../src/policy/defaults.js');
    const { safePolicyHash } = await import('../src/lib/history.js');
    const { loadStoredPolicy } = await import('../src/lib/store.js');
    // What the policy page and the setup check compute (resolvers/admin.js).
    return safePolicyHash(normalizePolicy(await loadStoredPolicy()).policy);
  };

  test('panel, MCP verdict, get-policy-rules and the policy page agree for a policy from the variable plus storage', async () => {
    process.env.JANUS_POLICY = JSON.stringify({ maxStaleDocDays: 7, blockerLabels: ['sev1'] });
    store.set('policy:v1', { maxOpenBlockers: 2, warnOnActiveP2: false });
    site.issues = [SECURITY_BUG];
    const panelHash = (await invokePanel('evaluate')).data.policyHash;
    const mcp = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const rules = await getPolicyRules();
    const page = await stateOfPolicyPage();
    assert.match(panelHash, /^[0-9a-f]{64}$/);
    assert.notEqual(panelHash.slice(0, 12), policyHashOf({}).slice(0, 12), 'not the default policy');
    for (const same of [mcp.policyHash, rules.policyHash, page]) assert.equal(same, panelHash);
    // The 12 characters the panel and the policy page show are the ones the MCP tools hand back.
    for (const short of [mcp.policyHashShort, rules.policyHashShort]) assert.equal(short, shortHash(panelHash));
    assert.equal(mcp.policyHashShort.length, 12);
  });

  test('the same holds when stored values are invalid and fall back to defaults', async () => {
    process.env.JANUS_POLICY = '{not json';
    store.set('policy:v1', { maxStaleDocDays: -4, maxOpenBlockers: 1 });
    const panelHash = (await invokePanel('evaluate')).data.policyHash;
    const mcp = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(mcp.policyHash, panelHash);
    assert.equal((await getPolicyRules()).policyHash, panelHash);
    assert.equal(await stateOfPolicyPage(), panelHash);
    assert.equal(mcp.policyHashShort, shortHash(panelHash));
  });

  test('changing the policy changes the fingerprint on every surface at once', async () => {
    const before = (await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).policyHashShort;
    store.set('policy:v1', { maxOpenBlockers: 3 });
    const after = (await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).policyHashShort;
    assert.notEqual(after, before);
    assert.equal(shortHash((await invokePanel('evaluate')).data.policyHash), after);
    assert.equal((await getPolicyRules()).policyHashShort, after);
  });
});
