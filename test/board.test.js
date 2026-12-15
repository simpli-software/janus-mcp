// The release board: which versions it lists, how it reads them, who may see it and what it
// returns. Pure helpers first, then `runGatesForReleases` and the board resolver against a
// fake Atlassian site. @forge/kvs and @forge/api are mocked; the engine, the query builders,
// the fetchers and the real @forge/resolver are used as shipped.
import { test, describe, mock, beforeEach, afterEach } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { blockerJql, isVersionId } from '../src/policy/inputs.js';
import { evaluateGate } from '../src/policy/engine.js';
import {
  MAX_VERSIONS,
  CONCURRENCY,
  ROW_ERROR,
  BOARD_OVERRIDE_NOTE,
  selectVersions,
  boardGate,
  boardResponse,
  rowName,
  rowView,
  sortRows,
  summaryCounts,
  spotlight,
  spotlightTitle,
  dateLabel,
  dueView,
  truncationNote,
  boardOverrideNote,
  endedOverrides,
  noReceiptNote,
} from '../src/policy/board.js';

const RealResolver = createRequire(import.meta.url)('@forge/resolver').default;
mock.module('@forge/resolver', { defaultExport: RealResolver });

// ---------------------------------------------------------------------------
// Fake storage
// ---------------------------------------------------------------------------
const store = new Map();
let failQueryFor = null; // a key prefix whose query throws
let hangQueryFor = null; // a key prefix whose query never answers
let hangGetFor = null; // a key whose read never answers
const kvsQueries = [];
const clone = (v) => (v === undefined ? v : structuredClone(v));
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => (hangGetFor && k === hangGetFor ? new Promise(() => {}) : clone(store.get(k))),
      set: async (k, v) => void store.set(k, clone(v)),
      delete: async (k) => void store.delete(k),
      batchDelete: async (items) => {
        for (const { key } of items) store.delete(key);
      },
      transact: () => {
        const sets = [];
        const t = {
          set: (k, v) => (sets.push([k, clone(v)]), t),
          execute: async () => {
            for (const [k, v] of sets) store.set(k, v);
          },
        };
        return t;
      },
      query: () => {
        let prefix = '';
        const q = {
          where: (_f, c) => ((prefix = c.beginsWith), q),
          limit: () => q,
          cursor: () => q,
          getMany: async () => {
            kvsQueries.push(prefix);
            if (hangQueryFor && prefix.startsWith(hangQueryFor)) return new Promise(() => {});
            if (failQueryFor && prefix.startsWith(failQueryFor)) throw new Error('storage down: query');
            return { results: [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: clone(value) })) };
          },
        };
        return q;
      },
    },
  },
});

// ---------------------------------------------------------------------------
// Fake site
// ---------------------------------------------------------------------------
let site;
const calls = [];
let inFlight = 0;
let maxInFlight = 0;
let versionsInFlight = 0;
let maxVersionsInFlight = 0;
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
const never = new Promise(() => {});

function fakeRequester(as) {
  const pathOf = (r) => r.value_ ?? String(r);
  return {
    async requestJira(r, init = {}) {
      const path = pathOf(r);
      calls.push({ as, path, init });
      if (site.hangPath && path.startsWith(site.hangPath)) return never;
      if (path === '/rest/api/3/serverInfo') return json(200, { baseUrl: 'https://demo.atlassian.net' });
      if (path === '/rest/api/3/issuetype') return json(200, site.issueTypes);
      if (/^\/rest\/api\/3\/project\/[^/?]+$/.test(path)) return json(200, { key: path.split('/')[5] });
      if (path.startsWith('/rest/api/3/mypermissions')) {
        if (site.myPermissionsDown) return json(500, {});
        return json(200, site.myPermissionsReply ?? { permissions: { BROWSE_PROJECTS: { havePermission: site.canBrowse } } });
      }
      const versions = /^\/rest\/api\/3\/project\/([^/]+)\/versions$/.exec(path);
      if (versions) {
        if (site.versionsStatus) return json(site.versionsStatus, { errorMessages: ['versions body'] });
        return json(200, site.versionsReply ?? site.versions);
      }
      if (path === '/rest/api/3/search/jql') {
        const { jql } = JSON.parse(init.body);
        if (/^(project in .* AND )?issuetype in/.test(jql)) {
          return site.incidentsDown ? json(500, {}) : json(200, { issues: site.incidents, isLast: true });
        }
        const byId = / AND fixVersion = (\d+) /.exec(jql);
        const byName = / AND fixVersion = "([^"]+)" /.exec(jql);
        const id = byId ? byId[1] : byName ? String(site.versions.find((v) => v.name === byName[1])?.id) : 'project';
        if (site.hang.includes(id)) return never;
        if (site.slowSearch) {
          const one = id === 'project' ? 0 : 1;
          inFlight += 1;
          versionsInFlight += one;
          maxInFlight = Math.max(maxInFlight, inFlight);
          maxVersionsInFlight = Math.max(maxVersionsInFlight, versionsInFlight);
          await new Promise((resolve) => setImmediate(resolve));
          inFlight -= 1;
          versionsInFlight -= one;
        }
        if (site.searchThrows.includes(id)) throw new Error('socket hang up: secret-host');
        if (site.searchDown.includes(id)) return json(503, { errorMessages: ['search body'] });
        return json(200, { issues: site.issuesBy[id] || [], isLast: true });
      }
      return json(404, {});
    },
    async requestConfluence(r) {
      calls.push({ as, path: pathOf(r) });
      if (site.hangPath && pathOf(r).startsWith(site.hangPath)) return never;
      if (site.confluenceDown) return json(401, {});
      return json(200, { _links: { base: 'https://demo.atlassian.net/wiki' }, results: site.pages });
    },
  };
}

mock.module('@forge/api', {
  defaultExport: { asApp: () => fakeRequester('app'), asUser: () => fakeRequester('user') },
  namedExports: { route: (await import('@forge/api')).route },
});

const { handler: board } = await import('../src/resolvers/board.js');
const { runGatesForReleases, runGate, VersionsUnavailableError, BoardTimeoutError, NO_RECEIPT_FOR_SCOPE, BOARD_BUDGET_MS } = await import('../src/lib/gate.js');
const { RECORD_BUDGET_MS, NOT_RECORDED } = await import('../src/lib/history.js');
const { fetchVersions, viewerCanBrowseProject } = await import('../src/lib/sources.js');
const { savePolicy } = await import('../src/lib/store.js');
const { normalizePolicy } = await import('../src/policy/defaults.js');

const issue = (key, over = {}) => ({
  key,
  fields: { summary: `${key} summary`, priority: { name: 'Medium' }, labels: [], components: [], fixVersions: [], status: { statusCategory: { key: 'new' } }, ...over },
});
const blocker = (key, version, summary = `${key} summary`) => issue(key, { summary, labels: ['security-critical'], fixVersions: version ? [{ name: version }] : [] });
const page = (title, lastModified) => ({ content: { id: '9001', type: 'page', title, _links: { webui: `/spaces/OPS/pages/9001/${title.replaceAll(' ', '+')}` } }, lastModified });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const version = (id, name, over = {}) => ({ id: String(id), name, released: false, archived: false, ...over });
const many = (n) => Array.from({ length: n }, (_, i) => version(20001 + i, `r${String(i + 1).padStart(2, '0')}`, { releaseDate: `2027-01-${String(i + 1).padStart(2, '0')}` }));

const invoke = (payload, context = { extension: { project: { key: 'SHIP' } } }, accountId = 'acc-dev') =>
  board({ call: { functionKey: 'listGates', payload }, context }, { principal: { accountId } });
const ALLOW = async () => true;
// A test that waits on the board's time budget has a limit of its own: if the budget were ever
// taken away, the test fails instead of waiting for ever.
const WAITS = { timeout: 10000 };
const run = (options = {}) => runGatesForReleases('SHIP', { reader: fakeRequester('app'), canBrowse: ALLOW, ...options });
const searches = () => calls.filter((c) => c.path === '/rest/api/3/search/jql').map((c) => JSON.parse(c.init.body).jql);
const blockerSearches = () => searches().filter((jql) => !jql.includes('issuetype in'));
const byName = (res, name) => res.rows.find((r) => r.name === name);
const ruleOf = (row, rule) => row.gate.rules.find((r) => r.rule === rule);
const stored = (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix));
const runs = () => [...store.entries()].filter(([k]) => k.startsWith('gate-run:v1:')).map(([, v]) => v);
const historyNotes = (row) => row.gate.warnings.filter((w) => w.rule === 'HISTORY').map((w) => w.message);
const RECEIPT = /^[0-9a-f]{64}$/;

beforeEach(() => {
  store.clear();
  calls.length = 0;
  failQueryFor = null;
  hangQueryFor = null;
  hangGetFor = null;
  kvsQueries.length = 0;
  inFlight = 0;
  maxInFlight = 0;
  versionsInFlight = 0;
  maxVersionsInFlight = 0;
  delete process.env.JANUS_POLICY;
  site = {
    canBrowse: true,
    versions: [
      version(10001, 'v2.4.0', { releaseDate: '2026-12-12' }),
      version(10002, 'v2.4.1', { releaseDate: '2026-12-19' }),
      version(10003, 'v2.5.0'),
      version(10000, 'v2.3.0', { released: true, releaseDate: '2026-11-01' }),
      version(9999, 'v1-archived', { archived: true }),
    ],
    issuesBy: {
      10001: [blocker('SHIP-7', 'v2.4.0', 'SQL injection in refund endpoint'), blocker('SHIP-8', 'v2.4.0')],
      10002: [blocker('SHIP-9', 'v2.4.1')],
      10003: [issue('SHIP-10', { fixVersions: [{ name: 'v2.5.0' }] })],
      project: [blocker('SHIP-7', 'v2.4.0', 'SQL injection in refund endpoint'), blocker('SHIP-8', 'v2.4.0'), blocker('SHIP-9', 'v2.4.1'), issue('SHIP-10', { fixVersions: [{ name: 'v2.5.0' }] }), issue('SHIP-11')],
    },
    incidents: [],
    issueTypes: [{ id: '10005', name: '[System] Incident' }],
    pages: [page('Payments rollback runbook', daysAgo(2))],
    searchDown: [],
    searchThrows: [],
    hang: [],
  };
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
describe('a version id is the only thing about a version that goes into a query', () => {
  test('digits only, as text or as a whole number', () => {
    for (const good of ['1', '10001', 10001, '123456789012345678']) assert.equal(isVersionId(good), true, String(good));
    for (const bad of ['', '0', '01', '1 OR 1=1', '10001"', 'v1', '-1', '1.5', 1.5, -1, null, undefined, {}, [1], '1234567890123456789', Number.MAX_SAFE_INTEGER + 2]) {
      assert.equal(isVersionId(bad), false, String(bad));
    }
  });

  test('the blocker query names the version by id, with no quotes and no name', () => {
    assert.equal(
      blockerJql({ projectKey: 'SHIP', versionId: '10001' }),
      'project = "SHIP" AND fixVersion = 10001 AND statusCategory != Done ORDER BY priority DESC, key ASC',
    );
    // With an id, a release name alongside it is not used.
    assert.doesNotMatch(blockerJql({ projectKey: 'SHIP', versionId: 10001, releaseTag: 'v2.4.0' }), /v2\.4\.0/);
  });

  test('an id that is not a number is refused, never put in the query and never ignored', () => {
    for (const bad of ['1 OR project = OPS', '', '0', 'abc', 1.5]) {
      assert.throws(() => blockerJql({ projectKey: 'SHIP', versionId: bad }), (e) => e.code === 'INVALID_INPUT', String(bad));
    }
  });
});

describe('which versions the board lists', () => {
  test('unreleased and unarchived only, by release date, then name, then id; no date goes last', () => {
    const { versions, total, truncated } = selectVersions([
      version(5, 'zeta'),
      version(4, 'alpha'),
      version(3, 'late', { releaseDate: '2027-03-01' }),
      version(2, 'b-early', { releaseDate: '2027-01-01' }),
      version(1, 'a-early', { releaseDate: '2027-01-01' }),
      version(6, 'shipped', { released: true, releaseDate: '2026-01-01' }),
      version(7, 'old', { archived: true }),
      version(8, 'alpha'),
    ]);
    assert.deepEqual(versions.map((v) => `${v.name}#${v.id}`), ['a-early#1', 'b-early#2', 'late#3', 'alpha#4', 'alpha#8', 'zeta#5']);
    assert.equal(total, 6);
    assert.equal(truncated, false);
  });

  test('the first 15, with the total and a truncation flag', () => {
    assert.equal(MAX_VERSIONS, 15);
    const exact = selectVersions(many(15));
    assert.equal(exact.versions.length, 15);
    assert.equal(exact.truncated, false);
    const over = selectVersions(many(16).reverse());
    assert.equal(over.versions.length, 15);
    assert.equal(over.total, 16);
    assert.equal(over.truncated, true);
    assert.deepEqual(over.versions.map((v) => v.name), many(15).map((v) => v.name));
  });

  test('odd entries: a version with no numeric id or no readable name is kept, a date that is not a date is dropped', () => {
    const { versions } = selectVersions([
      null,
      'v1',
      { id: 'abc', name: 'no-id' },
      { id: '12', name: '  \u0007 ' },
      { id: 13, name: 'bad-date', releaseDate: '12/12/2026', overdue: 'yes' },
      { id: '14', name: 'due', releaseDate: '2026-12-01', overdue: true },
    ]);
    assert.deepEqual(versions, [
      { id: '14', name: 'due', releaseDate: '2026-12-01', overdue: true },
      { id: '12', name: '', releaseDate: null, overdue: false },
      { id: '13', name: 'bad-date', releaseDate: null, overdue: false },
      { id: null, name: 'no-id', releaseDate: null, overdue: false },
    ]);
  });

  test('a reply that is not a list selects nothing', () => {
    for (const bad of [null, undefined, {}, 'x']) assert.deepEqual(selectVersions(bad), { versions: [], total: 0, truncated: false });
  });
});

const NOW = '2026-12-10T12:00:00.000Z';
const engineIssue = (key, summary) => ({ key, summary, priority: 'Highest', labels: [], fixVersions: ['v1'], statusCategory: 'new', url: `https://x/browse/${key}` });
const DOC = { id: '9001', title: 'Payments rollback runbook', lastUpdated: '2026-12-08T12:00:00.000Z', url: 'https://x/wiki/spaces/OPS/pages/9001/Payments+rollback+runbook' };
const result = (over = {}) => ({
  ...evaluateGate({ target: 'release:SHIP:v1', releaseTag: 'v1', now: NOW, issues: [], incidents: [], docs: [DOC], overrides: [], sources: {}, ...over }),
  scope: { projectKey: 'SHIP', issueKey: null, releaseTag: 'v1', serviceName: null },
  receipt: null,
  stateSince: null,
  policyHash: 'cd'.repeat(32),
});
const row = (name, gate, over = {}) => ({ key: `version:${name}`, kind: 'version', name, versionId: '1', releaseDate: null, overdue: false, url: null, gate: gate ? boardGate(gate) : null, error: gate ? null : ROW_ERROR, ...over });
const PROJECT_ROW = { key: 'project', kind: 'project', name: null, versionId: null, releaseDate: null, overdue: false, url: null, gate: boardGate(result()), error: null };
const BLOCKED = result({ issues: [engineIssue('SHIP-7', 'SQL injection in refund endpoint')] });
const WARNED = result({ docs: [{ ...DOC, lastUpdated: '2026-10-01T00:00:00.000Z' }] });
const UNVERIFIED = result({ sources: { jira: { ok: false, error: 'Jira search returned HTTP 503' } } });

describe('what a board row returns', () => {
  test('only named fields: no policy, no evidence links, no issue summary, no page title or page link', () => {
    const shown = boardGate(BLOCKED);
    assert.deepEqual(Object.keys(shown).sort(), [
      'canOverride', 'evaluatedAt', 'evidenceRedacted', 'issueTextRedacted', 'overridable', 'override', 'policyHash', 'rawVerdict', 'receipt', 'rules', 'scope', 'score', 'stateSince', 'target', 'verdict', 'verdictLabel', 'viewer', 'warnings',
    ]);
    const text = JSON.stringify(shown);
    assert.ok(!text.includes('SQL injection'));
    assert.ok(!text.includes('Payments'));
    assert.ok(!text.includes('rollback+runbook'));
    const blockers = shown.rules.find((r) => r.rule === 'NO_OPEN_BLOCKERS');
    assert.deepEqual(blockers.evidence, [{ kind: 'issue', id: 'SHIP-7', label: 'SHIP-7', url: 'https://x/browse/SHIP-7' }]);
    assert.deepEqual(shown.rules.find((r) => r.rule === 'RUNBOOK_FRESHNESS').evidence, [{ kind: 'page', id: '9001', label: 'Runbook page (2 day(s) old)', url: null }]);
    assert.deepEqual(Object.keys(blockers).sort(), ['code', 'evidence', 'message', 'rule', 'status']);
  });

  test('a row never says it can be overridden, whatever the engine said', () => {
    assert.equal(BLOCKED.canOverride, true);
    const shown = boardGate(BLOCKED);
    assert.equal(shown.canOverride, false);
    assert.deepEqual(shown.viewer, { canOverride: false });
    // What the engine said is kept apart, only to choose the sentence under the row.
    assert.equal(shown.overridable, true);
    assert.equal(boardGate(UNVERIFIED).overridable, false);
    assert.equal(boardGate(result()).overridable, false);
    assert.equal(shown.issueTextRedacted, false);
    assert.equal(shown.evidenceRedacted, true);
  });

  test('a rule whose source could not be read keeps the source name and the status-only error', () => {
    const rule = boardGate(UNVERIFIED).rules.find((r) => r.rule === 'NO_OPEN_BLOCKERS');
    assert.equal(rule.code, 'SOURCE_UNAVAILABLE');
    assert.equal(rule.source, 'jira');
    assert.equal(rule.error, 'Jira search returned HTTP 503');
  });

  test('a row with no gate keeps its place and says the gate could not run', () => {
    const res = boardResponse({
      projectKey: 'SHIP',
      checkedAt: NOW,
      releasesUrl: null,
      versions: { shown: 1, total: 1, truncated: false },
      rows: [
        { key: 'version:1', kind: 'version', version: { id: '1', name: 'v1', releaseDate: null, overdue: false, url: null }, gate: null },
        { key: 'project', kind: 'project', version: null, gate: BLOCKED },
      ],
    });
    assert.deepEqual(res.rows[0], { key: 'version:1', kind: 'version', name: 'v1', versionId: '1', releaseDate: null, overdue: false, url: null, gate: null, error: ROW_ERROR });
    assert.equal(res.rows[1].error, null);
    assert.equal(res.rows[1].name, null);
    assert.deepEqual(res.versions, { shown: 1, total: 1, truncated: false, max: 15 });
  });
});

describe('what the board page shows', () => {
  test('a row with no gate is blocked and ranks first: no answer is never a pass', () => {
    const v = rowView(row('v1', null), NOW);
    assert.equal(v.view.key, 'blocked');
    assert.equal(v.rank, 0);
    assert.equal(v.score, null);
    assert.equal(v.failing, null);
    assert.equal(v.reason, ROW_ERROR);
  });

  test('verdict, score, main reason and failing count come from the gate', () => {
    assert.deepEqual(rowView(row('v1', BLOCKED), NOW), { view: { key: 'blocked', title: 'BLOCKED', lozenge: 'Blocked' }, unverified: false, failed: false, rank: 1, score: 60, reason: '1 open blocker issue; policy allows 0.', failing: 1 });
    const warn = rowView(row('v1', WARNED), NOW);
    assert.equal(warn.view.key, 'warn');
    assert.equal(warn.rank, 2);
    assert.equal(warn.failing, 0);
    const unverified = rowView(row('v1', UNVERIFIED), NOW);
    assert.equal(unverified.unverified, true);
    assert.equal(unverified.rank, 0);
    assert.match(unverified.reason, /^Could not verify Jira issues\./);
    assert.equal(rowView(row('v1', result()), NOW).rank, 4);
  });

  test('rows are sorted worst first, keep their order within a rank, and the project row is last', () => {
    const rows = [PROJECT_ROW, row('clear-1', result()), row('warn', WARNED), row('blocked', BLOCKED), row('clear-2', result()), row('failed', null), row('unverified', UNVERIFIED)];
    assert.deepEqual(sortRows(rows, NOW).map((r) => r.name ?? 'project'), ['failed', 'unverified', 'blocked', 'warn', 'clear-1', 'clear-2', 'project']);
    assert.deepEqual(sortRows(null, NOW), []);
  });

  test('the summary counts versions only; a row that could not be verified or could not run counts as blocked', () => {
    const rows = [PROJECT_ROW, row('a', result()), row('b', WARNED), row('c', BLOCKED), row('d', null), row('e', UNVERIFIED)];
    // The row that could not run reads "Blocked" in the table, so it is counted as blocked and not as "Could not verify".
    assert.deepEqual(summaryCounts(rows, NOW), { blocked: 3, warn: 1, clear: 1, overridden: 0, unverified: 1, versions: 5 });
    assert.deepEqual(summaryCounts([row('d', null)], NOW), { blocked: 1, warn: 0, clear: 0, overridden: 0, unverified: 0, versions: 1 });
    assert.deepEqual(summaryCounts([PROJECT_ROW], NOW), { blocked: 0, warn: 0, clear: 0, overridden: 0, unverified: 0, versions: 0 });
  });

  test('the spotlight is the first dated version that is not overdue, else the first that is not overdue, else the first, else nothing', () => {
    const overdue = row('old', result(), { releaseDate: '2026-11-01', overdue: true });
    const next = row('next', result(), { releaseDate: '2026-12-12' });
    const undated = row('someday', result());
    assert.equal(spotlight([overdue, next, undated, PROJECT_ROW]).name, 'next');
    // An overdue version is shown only when every version is overdue.
    assert.equal(spotlight([overdue, undated, PROJECT_ROW]).name, 'someday');
    assert.equal(spotlight([overdue, PROJECT_ROW]).name, 'old');
    assert.equal(spotlight([PROJECT_ROW]), null);
    assert.equal(spotlightTitle(next, 'SHIP'), 'Next to ship: next, due 12 Dec 2026');
    assert.equal(spotlightTitle(undated, 'SHIP'), 'Next to ship: someday, no release date');
    assert.equal(spotlightTitle(overdue, 'SHIP'), 'Next to ship: old, overdue since 1 Nov 2026');
  });

  test('names, dates and the truncation notice', () => {
    assert.equal(rowName(PROJECT_ROW, 'SHIP'), 'All open work in SHIP');
    assert.equal(rowName(row('v1', result()), 'SHIP'), 'v1');
    assert.equal(rowName(row('', result(), { name: '', versionId: '12' }), 'SHIP'), 'Version 12 (no readable name)');
    assert.equal(rowName(row('', result(), { name: '', versionId: null }), 'SHIP'), 'Version with no readable name');
    assert.equal(dateLabel('2026-12-05'), '5 Dec 2026');
    assert.equal(dateLabel('soon'), '');
    assert.deepEqual(dueView(row('v1', result(), { releaseDate: '2026-12-12' })), { kind: 'date', text: '12 Dec 2026' });
    assert.deepEqual(dueView(row('v1', result(), { releaseDate: '2026-12-01', overdue: true })), { kind: 'overdue', text: '1 Dec 2026' });
    assert.deepEqual(dueView(row('v1', result())), { kind: 'none', text: 'No date' });
    assert.deepEqual(dueView(PROJECT_ROW), { kind: 'none', text: '' });
    assert.equal(truncationNote({ shown: 15, total: 15, truncated: false }), null);
    assert.match(truncationNote({ shown: 15, total: 22, truncated: true }), /^Showing the first 15 of 22 unreleased versions, by release date\. The others were not checked\./);
  });

  test('a row with no receipt gives the reason the run gave; a row with one, or with no reason, gives none', () => {
    const recorded = { ...boardGate(result()), receipt: 'ab'.repeat(32) };
    assert.equal(noReceiptNote(recorded), undefined);
    assert.equal(noReceiptNote(boardGate(result())), undefined);
    const told = boardGate({ ...result(), warnings: [{ rule: 'HISTORY', message: 'This run was not recorded.' }] });
    assert.equal(noReceiptNote(told), 'This run was not recorded. The verdict is not affected.');
    assert.equal(noReceiptNote(null), undefined);
  });

  test('under a blocked row: where to record an override, only when the engine says these failures can be covered', () => {
    assert.equal(BOARD_OVERRIDE_NOTE, 'To record an override, open the release issue and use the Janus panel.');
    assert.equal(boardOverrideNote(boardGate(BLOCKED)), BOARD_OVERRIDE_NOTE);
    assert.equal(boardOverrideNote(boardGate(WARNED)), null);
    assert.equal(boardOverrideNote(boardGate(result())), null);
    assert.equal(boardOverrideNote(null), null);
  });

  test('a block no override can cover gives the engine\'s own reason and never says to record one', () => {
    const blocker = [engineIssue('SHIP-7', 'SQL injection in refund endpoint')];
    const cases = [
      [UNVERIFIED, 'A source could not be read. Overrides never cover that.'],
      [result({ issues: blocker, sources: { confluence: { ok: false, error: 'Confluence search returned HTTP 401' } } }), 'A source could not be read. Overrides never cover that.'],
      [result({ issues: blocker, policy: { allowOverrides: false } }), 'Overrides disabled by policy.'],
      [result({ issues: blocker, policy: { freezeWindows: 'nonsense' } }), 'A stored policy value is not valid. Overrides never cover that.'],
    ];
    for (const [gate, said] of cases) {
      assert.equal(gate.verdict, 'BLOCK');
      assert.equal(gate.canOverride, false);
      const note = boardOverrideNote(boardGate(gate));
      assert.equal(note, said);
      assert.doesNotMatch(note, /record an override|release issue/);
    }
  });

  test('an override on file that no longer covers the failures: the engine says so, then where to record a new one', () => {
    const stale = { id: 'o1', target: 'release:SHIP:v1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: '2026-12-10T11:00:00.000Z', expiresAt: '2026-12-10T16:00:00.000Z', covers: [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-1'] }] };
    const gate = result({ issues: [engineIssue('SHIP-7', 'SQL injection in refund endpoint')], overrides: [stale] });
    assert.equal(gate.canOverride, true);
    assert.equal(boardOverrideNote(boardGate(gate)), `An override is on file but does not cover the current failures. A new override is needed. ${BOARD_OVERRIDE_NOTE}`);
  });

  const COVERING = { id: 'o2', target: 'release:SHIP:v1', approver: 'Ana Lead', reason: 'CAB approved hotfix for the refund bug', recordedBy: 'acc-ana', createdAt: '2026-12-10T11:00:00.000Z', expiresAt: '2026-12-10T16:00:00.000Z', covers: [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }] };
  const OVERRIDDEN = result({ issues: [engineIssue('SHIP-7', 'SQL injection in refund endpoint')], overrides: [COVERING] });

  test('an override on a row is shown without its reason or who recorded it, in the override check too', () => {
    assert.equal(OVERRIDDEN.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.match(OVERRIDDEN.rules.find((r) => r.rule === 'OVERRIDE_CHECK').message, /CAB approved hotfix for the refund bug/);
    const shown = boardGate(OVERRIDDEN);
    assert.equal(shown.rules.find((r) => r.rule === 'OVERRIDE_CHECK').message, 'Audited override on file.');
    assert.deepEqual(shown.override, { id: 'o2', approver: 'Ana Lead', reason: null, recordedBy: null, createdAt: '2026-12-10T11:00:00.000Z', expiresAt: '2026-12-10T16:00:00.000Z' });
    const text = JSON.stringify(shown);
    assert.ok(!text.includes('CAB approved'));
    assert.ok(!text.includes('acc-ana'));
    assert.equal(boardOverrideNote(shown), null);
  });

  test('which overrides on the board have ended: none while they run, each end time once it has passed', () => {
    const second = result({ issues: [engineIssue('SHIP-7', 'x')], overrides: [{ ...COVERING, expiresAt: '2026-12-10T14:00:00.000Z' }] });
    const rows = [row('a', OVERRIDDEN), row('b', second), row('c', BLOCKED), row('d', null), PROJECT_ROW];
    assert.deepEqual(endedOverrides(rows, '2026-12-10T12:00:00.000Z'), []);
    assert.deepEqual(endedOverrides(rows, '2026-12-10T14:00:00.000Z'), ['2026-12-10T14:00:00.000Z']);
    assert.deepEqual(endedOverrides(rows, '2026-12-10T15:59:59.999Z'), ['2026-12-10T14:00:00.000Z']);
    assert.deepEqual(endedOverrides(rows, '2026-12-10T16:00:00.000Z'), ['2026-12-10T14:00:00.000Z', '2026-12-10T16:00:00.000Z']);
    assert.deepEqual(endedOverrides(null, NOW), []);
    // While an override has ended and the board has not been read again, the row still says overridden: that is why it is read again.
    assert.equal(rowView(row('a', OVERRIDDEN), '2026-12-10T17:00:00.000Z').view.key, 'overridden');
  });
});

// ---------------------------------------------------------------------------
// Reading the versions
// ---------------------------------------------------------------------------
describe('fetchVersions and viewerCanBrowseProject', () => {
  test('versions are read from the project in the path, with a link to each', async () => {
    const res = await fetchVersions(fakeRequester('app'), 'SHIP', 'https://demo.atlassian.net');
    assert.equal(calls[0].path, '/rest/api/3/project/SHIP/versions');
    assert.equal(res.ok, true);
    assert.deepEqual(res.versions.map((v) => v.name), ['v2.4.0', 'v2.4.1', 'v2.5.0']);
    assert.equal(res.versions[0].url, 'https://demo.atlassian.net/projects/SHIP/versions/10001');
    assert.equal((await fetchVersions(fakeRequester('app'), 'SHIP', '')).versions[0].url, null);
    // Every name Jira lists, released and archived ones too, exactly as listed: what a run is recorded against.
    assert.deepEqual(res.names, ['v2.4.0', 'v2.4.1', 'v2.5.0', 'v2.3.0', 'v1-archived']);
  });

  test('a failed read or a reply that is not a list is not "no versions"', async () => {
    site.versionsStatus = 500;
    assert.deepEqual(await fetchVersions(fakeRequester('app'), 'SHIP', ''), { ok: false, versions: [], total: 0, truncated: false, names: [], error: 'Jira project versions returned HTTP 500' });
    site.versionsStatus = null;
    site.versionsReply = { values: [] };
    const odd = await fetchVersions(fakeRequester('app'), 'SHIP', '');
    assert.equal(odd.ok, false);
    assert.equal(odd.error, 'Jira project versions returned an unexpected reply');
  });

  test('Browse Projects is asked for that project, and only a plain true counts', async () => {
    assert.equal(await viewerCanBrowseProject(fakeRequester('user'), 'SHIP'), true);
    assert.equal(calls[0].path, '/rest/api/3/mypermissions?projectKey=SHIP&permissions=BROWSE_PROJECTS');
    for (const reply of [{ permissions: { BROWSE_PROJECTS: { havePermission: 'true' } } }, { permissions: {} }, {}, { permissions: { EDIT_ISSUES: { havePermission: true } } }]) {
      site.myPermissionsReply = reply;
      assert.equal(await viewerCanBrowseProject(fakeRequester('user'), 'SHIP'), false, JSON.stringify(reply));
    }
    site.myPermissionsDown = true;
    await assert.rejects(viewerCanBrowseProject(fakeRequester('user'), 'SHIP'));
  });
});

// ---------------------------------------------------------------------------
// The gates
// ---------------------------------------------------------------------------
describe('runGatesForReleases', () => {
  test('one row per unreleased version and one for all open work in the project, each with its own verdict', async () => {
    await savePolicy({ ...normalizePolicy({}).policy, maxOpenBlockers: 1 }, { by: 'acc-admin' });
    calls.length = 0;
    const res = boardResponse(await run());
    assert.deepEqual(res.rows.map((r) => [r.kind, r.name, r.gate.verdict, r.gate.score]), [
      ['version', 'v2.4.0', 'BLOCK', 60],
      ['version', 'v2.4.1', 'WARN', 85],
      ['version', 'v2.5.0', 'PASS', 100],
      ['project', null, 'BLOCK', 60],
    ]);
    assert.deepEqual(res.versions, { shown: 3, total: 3, truncated: false, max: 15 });
    assert.equal(res.projectKey, 'SHIP');
    assert.equal(byName(res, 'v2.4.0').url, 'https://demo.atlassian.net/projects/SHIP/versions/10001');
    assert.ok(calls.every((c) => c.as === 'app'));
  });

  test('policy, incidents and the runbook search are read once and shared; one blocker search per row', async () => {
    site.versions = many(15);
    await run();
    const count = (test) => calls.filter(test).length;
    assert.equal(count((c) => c.path === '/rest/api/3/serverInfo'), 1);
    assert.equal(count((c) => c.path === '/rest/api/3/project/SHIP/versions'), 1);
    assert.equal(count((c) => c.path === '/rest/api/3/issuetype'), 1);
    assert.equal(searches().filter((jql) => jql.includes('issuetype in')).length, 1);
    assert.equal(count((c) => c.path.startsWith('/wiki/')), 1);
    assert.equal(blockerSearches().length, 16);
    assert.equal(calls.length, 21);
    // The shared runbook search is the one with no service in it.
    assert.doesNotMatch(decodeURIComponent(calls.find((c) => c.path.startsWith('/wiki/')).path), /AND \(title ~/);
    // Each version is searched once, by its id, and the project once with no version.
    const ids = blockerSearches().map((jql) => / AND fixVersion = (\d+) /.exec(jql)?.[1] ?? 'project').sort();
    assert.deepEqual(ids, [...many(15).map((v) => v.id), 'project'].sort());
  });

  test('version searches run five at a time, beside the one project-wide search', async () => {
    assert.equal(CONCURRENCY, 5);
    site.versions = many(15);
    site.slowSearch = true;
    const res = await run();
    assert.equal(res.rows.length, 16);
    assert.equal(maxVersionsInFlight, 5);
    assert.equal(maxInFlight, 6);
  });

  test('a slow project-wide search holds no version up: every version is searched and judged on its own answer', WAITS, async () => {
    site.hang = ['project'];
    const res = boardResponse(await run({ budgetMs: 150 }));
    assert.equal(blockerSearches().length, 4);
    assert.deepEqual(res.rows.map((r) => [r.name, r.gate.verdict, r.gate.rules[0].code]), [
      ['v2.4.0', 'BLOCK', 'OPEN_BLOCKERS'],
      ['v2.4.1', 'BLOCK', 'OPEN_BLOCKERS'],
      ['v2.5.0', 'PASS', 'OK'],
      [null, 'BLOCK', 'SOURCE_UNAVAILABLE'],
    ]);
    assert.equal(res.rows.at(-1).gate.rules[0].error, 'the check did not finish in time');
  });

  test('a version name never enters a query, whatever it holds', async () => {
    const hostile = 'v9") OR project = "OPS';
    site.versions = [version(10001, hostile), version(10002, 'Q4 Release (EU)'), version(10003, 'x'.repeat(120))];
    site.issuesBy = { 10001: [blocker('SHIP-7', hostile), blocker('SHIP-8', hostile)], 10002: [blocker('SHIP-9', 'q4 release (eu)')], 10003: [] };
    const res = boardResponse(await run());
    assert.deepEqual(new Set(res.rows.map((r) => r.name)), new Set([hostile, 'Q4 Release (EU)', 'x'.repeat(120), null]));
    // Each row was read through its own id: the first version's two blockers are found.
    assert.equal(byName(res, hostile).gate.rules[0].message, '2 open blocker issue(s); policy allows 0.');
    for (const jql of searches()) {
      assert.ok(!jql.includes('OPS') && !jql.includes('Q4') && !jql.includes('xxx'), jql);
    }
    assert.deepEqual(blockerSearches().map((jql) => / AND fixVersion = (\S+) /.exec(jql)?.[1] ?? 'project').sort(), ['10001', '10002', '10003', 'project']);
    // The name is still what the release rule counts against, compared in code.
    assert.equal(byName(res, hostile).gate.scope.releaseTag, hostile);
  });

  test('16 unreleased versions: 15 rows and the project row, the 16th is not searched, and the answer says so', async () => {
    site.versions = many(16).reverse();
    const res = boardResponse(await run());
    assert.equal(res.rows.filter((r) => r.kind === 'version').length, 15);
    assert.equal(res.rows.length, 16);
    assert.deepEqual(res.versions, { shown: 15, total: 16, truncated: true, max: 15 });
    assert.equal(byName(res, 'r16'), undefined);
    assert.ok(blockerSearches().every((jql) => !jql.includes('fixVersion = 20016 ')));
    assert.match(truncationNote(res.versions), /first 15 of 16/);
  });

  test('a blocker search that fails for one version blocks that row; it is not dropped and the others are unaffected', async () => {
    site.searchDown = ['10003'];
    const res = boardResponse(await run());
    assert.equal(res.rows.length, 4);
    const failed = byName(res, 'v2.5.0');
    assert.equal(failed.gate.verdict, 'BLOCK');
    assert.equal(failed.gate.rawVerdict, 'BLOCK');
    const rule = ruleOf(failed, 'NO_OPEN_BLOCKERS');
    assert.deepEqual([rule.status, rule.code, rule.source, rule.error], ['BLOCK', 'SOURCE_UNAVAILABLE', 'jira', 'Jira search returned HTTP 503']);
    assert.equal(rowView(failed, Date.now()).unverified, true);
    assert.equal(byName(res, 'v2.4.0').gate.rules[0].code, 'OPEN_BLOCKERS');
    assert.equal(byName(res, 'v2.4.1').gate.rules[0].code, 'OPEN_BLOCKERS');
    assert.ok(!JSON.stringify(res).includes('search body'));
  });

  test('with failClosed turned off in policy an unreadable row warns, as on every other surface, and is still not a pass', async () => {
    await savePolicy({ ...normalizePolicy({}).policy, failClosed: false }, { by: 'acc-admin' });
    site.searchDown = ['10003'];
    const res = boardResponse(await run());
    const failed = byName(res, 'v2.5.0');
    assert.equal(failed.gate.verdict, 'WARN');
    assert.deepEqual([failed.gate.rules[0].status, failed.gate.rules[0].code], ['WARN', 'SOURCE_UNAVAILABLE']);
    assert.notEqual(rowView(failed, Date.now()).view.key, 'clear');
  });

  test('a blocker search that throws is the same: blocked, with a general reason and nothing of what was thrown', async () => {
    site.searchThrows = ['10001', 'project'];
    const res = boardResponse(await run());
    assert.equal(res.rows.length, 4);
    for (const r of [byName(res, 'v2.4.0'), res.rows.at(-1)]) {
      assert.equal(r.gate.verdict, 'BLOCK');
      assert.deepEqual([r.gate.rules[0].code, r.gate.rules[0].error], ['SOURCE_UNAVAILABLE', 'request failed']);
    }
    assert.ok(!JSON.stringify(res).includes('secret-host'));
    assert.equal(byName(res, 'v2.5.0').gate.verdict, 'PASS');
  });

  test('a row whose gate throws is returned with no gate: the page shows it as blocked', async () => {
    failQueryFor = 'override:v1:RELEASE:SHIP:V2.5.0:';
    const res = boardResponse(await run());
    assert.equal(res.rows.length, 4);
    const failed = byName(res, 'v2.5.0');
    assert.equal(failed.gate, null);
    assert.equal(failed.error, ROW_ERROR);
    assert.equal(rowView(failed, Date.now()).view.key, 'blocked');
    assert.equal(byName(res, 'v2.4.1').gate.verdict, 'BLOCK');
  });

  test('a search that returns an issue from another version is not a read of this release: blocked, not counted', async () => {
    // As if Jira had read the id as some other version's name.
    site.issuesBy[10003] = [issue('SHIP-10', { fixVersions: [{ name: 'v2.5.0' }] }), issue('SHIP-11', { fixVersions: [{ name: 'v9.9.9' }] })];
    site.issuesBy[10002] = [issue('SHIP-12', { fixVersions: [] })];
    const res = boardResponse(await run());
    for (const name of ['v2.5.0', 'v2.4.1']) {
      const r = byName(res, name);
      assert.equal(r.gate.verdict, 'BLOCK', name);
      assert.deepEqual([r.gate.rules[0].code, r.gate.rules[0].error, r.gate.rules[0].evidence], ['SOURCE_UNAVAILABLE', 'the search returned issues from another version', []], name);
    }
    // An issue in two versions, or one whose version name differs only by case or stray spaces, is in this version.
    site.issuesBy[10003] = [issue('SHIP-10', { fixVersions: [{ name: 'v1.0' }, { name: ' V2.5.0 ' }] })];
    site.issuesBy[10002] = [blocker('SHIP-9', 'v2.4.1')];
    const again = boardResponse(await run());
    assert.equal(byName(again, 'v2.5.0').gate.verdict, 'PASS');
    assert.equal(byName(again, 'v2.4.1').gate.rules[0].code, 'OPEN_BLOCKERS');
  });

  test('a version with no numeric id is blocked as unreadable, and nothing is searched for it', async () => {
    site.versions = [{ id: 'abc', name: 'strange' }, version(10003, 'v2.5.0')];
    const res = boardResponse(await run());
    const strange = byName(res, 'strange');
    assert.equal(strange.gate.verdict, 'BLOCK');
    assert.deepEqual([strange.gate.rules[0].code, strange.gate.rules[0].error], ['SOURCE_UNAVAILABLE', 'the version has no numeric id']);
    assert.equal(strange.versionId, null);
    assert.equal(blockerSearches().length, 2);
  });

  test('a version with no readable name is blocked as unreadable: its answer could not be checked, so it is not searched', async () => {
    site.versions = [version(10003, '\u0007'), version(10002, 'v2.4.1')];
    const res = boardResponse(await run());
    const nameless = res.rows.find((r) => r.versionId === '10003');
    assert.equal(nameless.name, '');
    assert.equal(nameless.gate.target, 'release:SHIP:');
    assert.equal(nameless.gate.verdict, 'BLOCK');
    assert.deepEqual([nameless.gate.rules[0].code, nameless.gate.rules[0].error], ['SOURCE_UNAVAILABLE', 'the version has no readable name']);
    assert.ok(blockerSearches().every((jql) => !jql.includes('fixVersion = 10003 ')));
    // It is not a release Jira lists by a name, so it is not recorded either.
    assert.equal(nameless.gate.receipt, null);
    assert.deepEqual(historyNotes(nameless), [NO_RECEIPT_FOR_SCOPE]);
    assert.ok(runs().every((r) => r.target !== 'release:SHIP:'));
  });

  test('a shared read that fails blocks every row, never one row only', async () => {
    site.confluenceDown = true;
    let res = boardResponse(await run());
    assert.ok(res.rows.every((r) => r.gate.verdict === 'BLOCK' && ruleOf(r, 'RUNBOOK_FRESHNESS').code === 'SOURCE_UNAVAILABLE'));
    site.confluenceDown = false;
    site.incidentsDown = true;
    res = boardResponse(await run());
    assert.ok(res.rows.every((r) => r.gate.verdict === 'BLOCK' && ruleOf(r, 'NO_ACTIVE_INCIDENTS').code === 'SOURCE_UNAVAILABLE'));
  });

  test('searches that do not answer inside the budget are reported as not read: blocked, and every row is still there', WAITS, async () => {
    site.versions = many(7);
    site.hang = ['20001'];
    const res = boardResponse(await run({ budgetMs: 150 }));
    assert.equal(res.rows.length, 8);
    const codes = Object.fromEntries(res.rows.map((r) => [r.name ?? 'project', [r.gate.verdict, r.gate.rules[0].code, r.gate.rules[0].error ?? null]]));
    assert.deepEqual(codes.r01, ['BLOCK', 'SOURCE_UNAVAILABLE', 'the check did not finish in time']);
    // The four rows that ran beside it finished. The rows after the budget were not searched.
    for (const name of ['r02', 'r03', 'r04', 'r05']) assert.deepEqual(codes[name], ['PASS', 'OK', null], name);
    for (const name of ['r06', 'r07']) assert.deepEqual(codes[name], ['BLOCK', 'SOURCE_UNAVAILABLE', 'the check did not finish in time'], name);
    // The project search ran beside the first five and answered, so its row has its answer.
    assert.equal(codes.project[0], 'BLOCK');
    assert.equal(codes.project[1], 'OPEN_BLOCKERS');
    assert.equal(blockerSearches().length, 6);
    // The budget was spent on reading, so nothing is recorded: no receipt, and every row says so.
    for (const r of res.rows) {
      assert.equal(r.gate.receipt, null);
      assert.deepEqual(historyNotes(r), [NOT_RECORDED]);
    }
    assert.equal(runs().length, 0);
  });

  test('the incident read not answering inside the budget blocks every row: it is never read as "no incidents"', WAITS, async () => {
    await savePolicy({ ...normalizePolicy({}).policy, incidentProjectKeys: ['OPS'] }, { by: 'acc-admin' });
    calls.length = 0;
    site.hangPath = '/rest/api/3/issuetype';
    const res = boardResponse(await run({ budgetMs: 150 }));
    assert.equal(res.rows.length, 4);
    for (const r of res.rows) {
      const rule = ruleOf(r, 'NO_ACTIVE_INCIDENTS');
      assert.equal(r.gate.verdict, 'BLOCK');
      assert.deepEqual([rule.status, rule.code, rule.error], ['BLOCK', 'SOURCE_UNAVAILABLE', 'the check did not finish in time']);
    }
  });

  test('the budget is the only limit and it stays under what Forge gives a resolver', () => {
    assert.ok(BOARD_BUDGET_MS <= 20000, `BOARD_BUDGET_MS is ${BOARD_BUDGET_MS}`);
    assert.ok(BOARD_BUDGET_MS >= RECORD_BUDGET_MS * 4);
    const resolver = readFileSync(new URL('../src/resolvers/board.js', import.meta.url), 'utf8');
    assert.ok(!resolver.includes('budgetMs'), 'the resolver passes no budget of its own');
    assert.match(resolver, /runGatesForReleases\(projectKey, \{ reader: api\.asApp\(\), via: VIA, canBrowse \}\)/);
  });

  test('a shared read that does not answer inside the budget is not read either: every row is blocked, and nothing more is started', WAITS, async () => {
    site.hangPath = '/wiki/';
    const res = boardResponse(await run({ budgetMs: 150 }));
    assert.equal(res.rows.length, 4);
    for (const r of res.rows) {
      assert.equal(r.gate.verdict, 'BLOCK');
      assert.deepEqual([ruleOf(r, 'RUNBOOK_FRESHNESS').code, ruleOf(r, 'RUNBOOK_FRESHNESS').error], ['SOURCE_UNAVAILABLE', 'the check did not finish in time']);
      assert.deepEqual([r.gate.rules[0].code, r.gate.rules[0].error], ['SOURCE_UNAVAILABLE', 'the check did not finish in time']);
    }
    assert.equal(blockerSearches().length, 0);
  });

  test('a version list that does not answer inside the budget is a board that cannot be shown', WAITS, async () => {
    site.hangPath = '/rest/api/3/project/';
    await assert.rejects(run({ budgetMs: 100 }), (e) => e instanceof VersionsUnavailableError);
    assert.equal(blockerSearches().length, 0);
  });

  test('if the version list cannot be read there is no board at all, and no row is searched', async () => {
    site.versionsStatus = 503;
    await assert.rejects(run(), (e) => e instanceof VersionsUnavailableError && e.code === 'VERSIONS_UNAVAILABLE');
    assert.equal(blockerSearches().length, 0);
  });

  test('the viewer must be shown to hold Browse Projects: no check, a no, an odd answer or a check that throws all refuse before anything is read', async () => {
    const refusals = [undefined, null, 'yes', async () => false, async () => 'true', async () => 1, async () => undefined, async () => { throw new Error('Jira said no: secret'); }, () => { throw new Error('sync'); }];
    for (const canBrowse of refusals) {
      await assert.rejects(runGatesForReleases('SHIP', { reader: fakeRequester('app'), canBrowse }), (e) => e.code === 'FORBIDDEN' && e.message === 'You need Browse projects permission in SHIP to see its release gates.', String(canBrowse));
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(kvsQueries, []);
    // It is asked for the project being read, and a plain true lets the board through.
    const asked = [];
    await runGatesForReleases('SHIP', { reader: fakeRequester('app'), canBrowse: async (key) => (asked.push(key), true) });
    assert.deepEqual(asked, ['SHIP']);
  });

  test('a permission check that does not answer inside the budget shows no board: it is not a yes, and nothing is read as the app', WAITS, async () => {
    const started = Date.now();
    await assert.rejects(run({ budgetMs: 120, canBrowse: () => new Promise(() => {}) }), (e) => e instanceof BoardTimeoutError && e.code === 'BOARD_TIMEOUT');
    assert.ok(Date.now() - started < 1500);
    assert.equal(calls.length, 0);
  });

  test('a policy read that does not answer inside the budget shows no board: no row is judged by a default policy', WAITS, async () => {
    hangGetFor = 'policy:v1';
    const started = Date.now();
    await assert.rejects(run({ budgetMs: 120 }), (e) => e instanceof BoardTimeoutError);
    assert.ok(Date.now() - started < 1500);
    assert.equal(calls.length, 0);
  });

  test('a slow permission check uses up the same budget the reads have', WAITS, async () => {
    const slow = () => new Promise((resolve) => setTimeout(() => resolve(true), 100));
    site.hang = ['10001'];
    const started = Date.now();
    const res = boardResponse(await run({ budgetMs: 300, canBrowse: slow }));
    const took = Date.now() - started;
    assert.ok(took >= 250 && took < 1500, `took ${took} ms`);
    assert.equal(byName(res, 'v2.4.0').gate.rules[0].error, 'the check did not finish in time');
  });

  test('a project key that is not a project key is refused before anything is read', async () => {
    for (const bad of ['SHIP-1', 'ship', '', null, undefined, 'SHIP" OR 1=1', { key: 'SHIP' }]) {
      await assert.rejects(runGatesForReleases(bad, { reader: fakeRequester('app'), canBrowse: ALLOW }), (e) => e.code === 'INVALID_INPUT', String(bad));
    }
    assert.equal(calls.length, 0);
  });

  test('a row says what a project-level gate for that release says: same target, scope, verdict, score and rules', async () => {
    const res = await run();
    const fromBoard = res.rows.find((r) => r.version?.name === 'v2.4.0').gate;
    const direct = await runGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, { reader: fakeRequester('app'), via: 'mcp' });
    const pick = (g) => ({ target: g.target, scope: g.scope, verdict: g.verdict, rawVerdict: g.rawVerdict, score: g.score, canOverride: g.canOverride, rules: g.rules, policyHash: g.policyHash });
    assert.deepEqual(pick(fromBoard), pick(direct));
    assert.equal(fromBoard.target, 'release:SHIP:v2.4.0');
    const projectRow = res.rows.at(-1).gate;
    const projectDirect = await runGate({ projectKey: 'SHIP' }, { reader: fakeRequester('app'), via: 'mcp' });
    assert.deepEqual(pick(projectRow), pick(projectDirect));
    assert.equal(projectRow.target, 'project:SHIP');
  });

  test('each row is recorded like any other run: one record per real version and one for the project, read as the board', async () => {
    const res = boardResponse(await run());
    for (const r of res.rows) {
      assert.match(r.gate.receipt, RECEIPT, r.name);
      assert.match(r.gate.stateSince, /^\d{4}-/);
      assert.match(r.gate.policyHash, RECEIPT);
      assert.deepEqual(historyNotes(r), []);
    }
    assert.deepEqual(runs().map((r) => [r.target, r.via]).sort(), [
      ['project:SHIP', 'board'],
      ['release:SHIP:v2.4.0', 'board'],
      ['release:SHIP:v2.4.1', 'board'],
      ['release:SHIP:v2.5.0', 'board'],
    ]);
    assert.equal(stored('gate-receipt:v1:').length, 4);
    assert.deepEqual(new Set(runs().map((r) => r.fingerprint)), new Set(res.rows.map((r) => r.gate.receipt)));
    // Records hold keys and ids only, as every run record does.
    assert.ok(!JSON.stringify(runs()).includes('SQL injection'));
    assert.ok(!JSON.stringify(runs()).includes('Payments'));
  });

  test('recording asks Jira nothing more: the board passes on the version names it has just read', async () => {
    await run();
    assert.equal(calls.filter((c) => c.path === '/rest/api/3/project/SHIP/versions').length, 1);
    assert.equal(calls.length, 5 + 4);
  });

  test('opening the board again writes nothing while nothing has changed, and a change writes one record for that release only', async () => {
    const first = boardResponse(await run());
    const before = JSON.stringify([...store.entries()]);
    const second = boardResponse(await run());
    assert.equal(JSON.stringify([...store.entries()]), before);
    assert.deepEqual(second.rows.map((r) => r.gate.receipt), first.rows.map((r) => r.gate.receipt));
    assert.deepEqual(second.rows.map((r) => r.gate.stateSince), first.rows.map((r) => r.gate.stateSince));

    site.issuesBy[10003] = [blocker('SHIP-10', 'v2.5.0')];
    site.issuesBy.project = site.issuesBy.project.map((i) => (i.key === 'SHIP-10' ? blocker('SHIP-10', 'v2.5.0') : i));
    const third = boardResponse(await run());
    assert.notEqual(byName(third, 'v2.5.0').gate.receipt, byName(first, 'v2.5.0').gate.receipt);
    assert.equal(byName(third, 'v2.4.0').gate.receipt, byName(first, 'v2.4.0').gate.receipt);
    assert.equal(runs().filter((r) => r.target === 'release:SHIP:v2.5.0').length, 2);
    assert.equal(runs().filter((r) => r.target === 'release:SHIP:v2.4.0').length, 1);
    // The project row changed too: it counts the same issue.
    assert.equal(runs().filter((r) => r.target === 'project:SHIP').length, 2);
  });

  test('the board and a project-level gate for the same release are one stream: one record, one receipt', async () => {
    const direct = await runGate({ projectKey: 'SHIP', releaseTag: 'v2.4.0' }, { reader: fakeRequester('app'), via: 'mcp' });
    assert.match(direct.receipt, RECEIPT);
    const res = boardResponse(await run());
    assert.equal(byName(res, 'v2.4.0').gate.receipt, direct.receipt);
    assert.equal(byName(res, 'v2.4.0').gate.stateSince, direct.stateSince);
    const kept = runs().filter((r) => r.target === 'release:SHIP:v2.4.0');
    assert.deepEqual(kept.map((r) => r.via), ['mcp']);
    // And the other way round: the tool quotes the record the board wrote.
    const later = await runGate({ projectKey: 'SHIP', releaseTag: 'v2.5.0' }, { reader: fakeRequester('app'), via: 'mcp' });
    assert.equal(later.receipt, byName(res, 'v2.5.0').gate.receipt);
    assert.deepEqual(runs().filter((r) => r.target === 'release:SHIP:v2.5.0').map((r) => r.via), ['board']);
  });

  test('a real version whose name the gate would not put in a query is still recorded, under its exact name', async () => {
    site.versions = [version(10002, 'Q4 Release (EU)')];
    site.issuesBy = { 10002: [], project: [] };
    const res = boardResponse(await run());
    assert.match(res.rows[0].gate.receipt, RECEIPT);
    assert.deepEqual(runs().map((r) => r.target).sort(), ['project:SHIP', 'release:SHIP:Q4 Release (EU)']);
    assert.ok(searches().every((jql) => !jql.includes('Q4')));
  });

  test('a row is recorded only for a name exactly as Jira lists it, and never two rows into one stream', async () => {
    // The first name is shown without its control character, so it is not the listed name.
    // The next two would share one target once cleaned.
    site.versions = [version(10001, 'v9\u0007'), version(10002, 'dup'), version(10003, 'dup\u0008'), version(10004, 'fine')];
    site.issuesBy = { project: [] };
    const res = boardResponse(await run());
    const receiptOf = (id) => res.rows.find((r) => r.versionId === id).gate;
    for (const id of ['10001', '10002', '10003']) {
      assert.equal(receiptOf(id).receipt, null, id);
      assert.deepEqual(receiptOf(id).warnings.filter((w) => w.rule === 'HISTORY').map((w) => w.message), [NO_RECEIPT_FOR_SCOPE], id);
      assert.equal(receiptOf(id).verdict, 'PASS', id);
    }
    assert.match(receiptOf('10004').receipt, RECEIPT);
    assert.deepEqual(runs().map((r) => r.target).sort(), ['project:SHIP', 'release:SHIP:fine']);
  });

  test('history down: every row keeps its verdict, has no receipt and says it was not recorded', async () => {
    const good = boardResponse(await run());
    store.clear();
    failQueryFor = 'gate-run:v1:';
    const res = boardResponse(await run());
    assert.deepEqual(res.rows.map((r) => [r.name, r.gate.verdict, r.gate.score]), good.rows.map((r) => [r.name, r.gate.verdict, r.gate.score]));
    for (const r of res.rows) {
      assert.equal(r.gate.receipt, null);
      assert.deepEqual(historyNotes(r), [NOT_RECORDED]);
    }
    assert.deepEqual(runs(), []);
  });

  test('slow history cannot push the board past its budget: 16 writes share it, five at a time', WAITS, async () => {
    assert.ok(RECORD_BUDGET_MS * 4 < BOARD_BUDGET_MS, 'four steps of five rows, each waiting the full history limit, fit the budget');
    site.versions = many(15);
    hangQueryFor = 'gate-run:v1:';
    const started = Date.now();
    const res = boardResponse(await run({ budgetMs: 400 }));
    const took = Date.now() - started;
    // One history limit per row would be 16 x 3 seconds. The whole run stays inside the board's own budget.
    assert.ok(took >= 350 && took < 2000, `took ${took} ms`);
    assert.equal(res.rows.length, 16);
    for (const r of res.rows) {
      assert.equal(r.gate.receipt, null);
      assert.deepEqual(historyNotes(r), [NOT_RECORDED]);
    }
    // The first five rows waited for history together. No history read was started after the budget ran out.
    assert.equal(kvsQueries.filter((p) => p.startsWith('gate-run:v1:')).length, 5);
    // The reads were done before any write, so every row still has its verdict.
    assert.equal(blockerSearches().length, 16);
    assert.ok(res.rows.slice(0, 15).every((r) => r.gate.verdict === 'PASS'));
    assert.equal(res.rows.at(-1).gate.rules[0].code, 'OPEN_BLOCKERS');
  });

  test("a version's answer is checked against the project search: a wrongly empty or short answer blocks, it never clears", async () => {
    // The project search finds SHIP-9 open in v2.4.1. The search by that version's id comes back empty.
    site.issuesBy[10002] = [];
    // And the search for v2.4.0 comes back one issue short.
    site.issuesBy[10001] = [blocker('SHIP-7', 'v2.4.0')];
    const res = boardResponse(await run());
    for (const name of ['v2.4.1', 'v2.4.0']) {
      const r = byName(res, name);
      assert.equal(r.gate.verdict, 'BLOCK', name);
      assert.deepEqual([r.gate.rules[0].code, r.gate.rules[0].error, r.gate.rules[0].evidence], ['SOURCE_UNAVAILABLE', 'the search by version did not return issues the project search found', []], name);
      assert.equal(rowView(r, Date.now()).unverified, true);
    }
    assert.equal(byName(res, 'v2.5.0').gate.verdict, 'PASS');
  });

  test('when the project search itself fails, a version row stands on its own search and the project row is blocked', async () => {
    site.searchDown = ['project'];
    site.issuesBy[10002] = [];
    const res = boardResponse(await run());
    assert.equal(byName(res, 'v2.4.1').gate.verdict, 'PASS');
    assert.equal(byName(res, 'v2.4.0').gate.rules[0].code, 'OPEN_BLOCKERS');
    assert.deepEqual([res.rows.at(-1).gate.verdict, res.rows.at(-1).gate.rules[0].code], ['BLOCK', 'SOURCE_UNAVAILABLE']);
  });

  test('a search reply that is not in the expected form is a failed read, for a version and for the project', async () => {
    const odd = [[{ id: '10' }], [{ key: 'SHIP-7' }], [{ key: '', fields: {} }], [null], ['SHIP-7'], [{ key: 'SHIP-7', fields: null }]];
    for (const issues of odd) {
      site.issuesBy[10003] = issues;
      const res = boardResponse(await run());
      const r = byName(res, 'v2.5.0');
      assert.equal(r.gate.verdict, 'BLOCK', JSON.stringify(issues));
      assert.deepEqual([r.gate.rules[0].code, r.gate.rules[0].error], ['SOURCE_UNAVAILABLE', 'Jira search returned an unexpected reply'], JSON.stringify(issues));
    }
    site.issuesBy[10003] = [];
    site.issuesBy.project = [{ id: '10' }];
    const res = boardResponse(await run());
    assert.deepEqual([res.rows.at(-1).gate.verdict, res.rows.at(-1).gate.rules[0].error], ['BLOCK', 'Jira search returned an unexpected reply']);
    // The same reply through a project-level gate from another surface is blocked too.
    const direct = await runGate({ projectKey: 'SHIP' }, { reader: fakeRequester('app'), via: 'mcp' });
    assert.equal(direct.verdict, 'BLOCK');
  });

  test('a policy layer that cannot be read is said on every row', async () => {
    process.env.JANUS_POLICY = 'not json';
    const res = boardResponse(await run());
    for (const r of res.rows) {
      assert.equal(r.gate.verdict, 'BLOCK');
      assert.equal(r.gate.warnings.filter((w) => w.rule === 'POLICY_CONFIG').length, 1);
      assert.equal(ruleOf(r, 'CHANGE_FREEZE').code, 'POLICY_INVALID');
    }
  });
});

// ---------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------
describe('board resolver: listGates', () => {
  test('the viewer is checked first, as the viewer; everything else is read as the app', async () => {
    const res = await invoke();
    assert.equal(res.ok, true);
    assert.equal(res.data.projectKey, 'SHIP');
    assert.equal(res.data.rows.length, 4);
    assert.deepEqual(calls[0], { as: 'user', path: '/rest/api/3/mypermissions?projectKey=SHIP&permissions=BROWSE_PROJECTS', init: { headers: { Accept: 'application/json' } } });
    assert.ok(calls.slice(1).every((c) => c.as === 'app'));
    assert.ok(calls.length > 5);
  });

  test('what the resolver records is marked as the board\'s, and each row comes back with its receipt', async () => {
    const res = await invoke();
    assert.ok(res.data.rows.every((r) => RECEIPT.test(r.gate.receipt)));
    assert.equal(runs().length, 4);
    assert.ok(runs().every((r) => r.via === 'board'));
    // Asked again, the same receipts come back and nothing is written.
    const before = JSON.stringify([...store.entries()]);
    const again = await invoke();
    assert.deepEqual(again.data.rows.map((r) => r.gate.receipt), res.data.rows.map((r) => r.gate.receipt));
    assert.equal(JSON.stringify([...store.entries()]), before);
  });

  test('the project comes from the Forge context; a project key in the payload is ignored', async () => {
    const res = await invoke({ projectKey: 'OPS', project: { key: 'OPS' }, key: 'OPS' });
    assert.equal(res.ok, true);
    assert.equal(res.data.projectKey, 'SHIP');
    for (const c of calls) {
      assert.ok(!c.path.includes('OPS'), c.path);
      assert.ok(!(c.init?.body || '').includes('OPS'), c.init?.body);
    }
    assert.ok(calls.some((c) => c.path === '/rest/api/3/project/SHIP/versions'));
  });

  test('no project in the context: an error, and nothing is read', async () => {
    for (const context of [{}, { extension: {} }, { extension: { project: {} } }, { extension: { project: { key: 'ship' } } }, { extension: { project: { key: 'SHIP-1' } } }, { extension: { project: { key: 'SHIP" OR 1=1' } } }, null]) {
      const res = await invoke({ projectKey: 'SHIP' }, context);
      assert.deepEqual(res, { ok: false, code: 'NO_PROJECT', error: 'Janus could not identify the project from this page.' });
    }
    assert.equal(calls.length, 0);
  });

  test('a viewer without Browse Projects is refused before anything is read as the app', async () => {
    site.canBrowse = false;
    const res = await invoke();
    assert.deepEqual(res, { ok: false, code: 'FORBIDDEN', error: 'You need Browse projects permission in SHIP to see its release gates.' });
    assert.deepEqual(calls.map((c) => c.as), ['user']);
  });

  test('if Jira cannot confirm the permission, or answers oddly, the answer is no', async () => {
    site.myPermissionsDown = true;
    assert.equal((await invoke()).code, 'FORBIDDEN');
    site.myPermissionsDown = false;
    for (const reply of [{ permissions: { BROWSE_PROJECTS: { havePermission: 'yes' } } }, { permissions: { BROWSE_PROJECTS: {} } }, {}]) {
      site.myPermissionsReply = reply;
      assert.equal((await invoke()).code, 'FORBIDDEN', JSON.stringify(reply));
    }
    assert.ok(calls.every((c) => c.as === 'user'));
  });

  test('the answer holds counts, keys and rule messages: no issue summary and no page title, in any field', async () => {
    site.incidents = [issue('OPS-3', { summary: 'Card processor outage', priority: { name: 'Highest' } })];
    const res = await invoke();
    const text = JSON.stringify(res);
    for (const secret of ['SQL injection', 'refund endpoint', 'summary', 'Card processor', 'Payments', 'rollback runbook', 'rollback+runbook']) {
      assert.ok(!text.includes(secret), secret);
    }
    // What it does hold: keys, severities, counts and links by key.
    const blocked = byName(res.data, 'v2.4.0');
    assert.deepEqual(ruleOf(blocked, 'NO_OPEN_BLOCKERS').evidence.map((e) => [e.label, e.url]), [
      ['SHIP-7', 'https://demo.atlassian.net/browse/SHIP-7'],
      ['SHIP-8', 'https://demo.atlassian.net/browse/SHIP-8'],
    ]);
    assert.equal(ruleOf(blocked, 'NO_OPEN_BLOCKERS').message, '2 open blocker issue(s); policy allows 0.');
    assert.deepEqual(ruleOf(blocked, 'NO_ACTIVE_INCIDENTS').evidence.map((e) => e.label), ['OPS-3 [P1]']);
    assert.deepEqual(ruleOf(blocked, 'RUNBOOK_FRESHNESS').evidence, [{ kind: 'page', id: '9001', label: 'Runbook page (2 day(s) old)', url: null }]);
    assert.equal(res.data.rows.every((r) => r.gate.canOverride === false && r.gate.override === null), true);
  });

  test('no unreleased versions: only the project row, and the answer says there are none', async () => {
    site.versions = [version(1, 'shipped', { released: true }), version(2, 'old', { archived: true })];
    const res = await invoke();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.versions, { shown: 0, total: 0, truncated: false, max: 15 });
    assert.deepEqual(res.data.rows.map((r) => r.kind), ['project']);
    assert.equal(spotlight(res.data.rows), null);
    assert.equal(res.data.releasesUrl, 'https://demo.atlassian.net/projects/SHIP?selectedItem=com.atlassian.jira.jira-projects-plugin:release-page');
  });

  test('16 versions: 15 rows, the project row, and the truncation flag', async () => {
    site.versions = many(16);
    const res = await invoke();
    assert.equal(res.data.rows.length, 16);
    assert.equal(res.data.versions.truncated, true);
    assert.equal(res.data.versions.total, 16);
    assert.ok(!JSON.stringify(res).includes('r16'));
  });

  test('a failed version read is its own error, with no rows', async () => {
    site.versionsStatus = 500;
    const res = await invoke();
    assert.deepEqual(res, { ok: false, code: 'VERSIONS_UNAVAILABLE', error: "Janus could not read this project's versions. Try again. If it keeps failing, ask a Jira admin to run the setup check on the Janus policy page." });
    assert.ok(!JSON.stringify(res).includes('versions body'));
  });

  describe('inside the time budget', () => {
    afterEach(() => mock.timers.reset());
    const tick = async (ms) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    test('a permission check that hangs: the resolver answers when the budget ends, with an error and no rows', async () => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-10T12:00:00.000Z') });
      site.hangPath = '/rest/api/3/mypermissions';
      let answer = null;
      invoke().then((res) => (answer = res));
      await tick(BOARD_BUDGET_MS - 1);
      assert.equal(answer, null, 'still inside the budget');
      await tick(1);
      assert.deepEqual(answer, { ok: false, code: 'BOARD_TIMEOUT', error: 'Janus could not load the release gates in time. Try again.' });
      assert.deepEqual(calls.map((c) => c.as), ['user']);
    });

    test('a policy read that hangs: the same, and nothing is read from Jira as the app', async () => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-10T12:00:00.000Z') });
      hangGetFor = 'policy:v1';
      let answer = null;
      invoke().then((res) => (answer = res));
      await tick(BOARD_BUDGET_MS);
      assert.equal(answer.code, 'BOARD_TIMEOUT');
      assert.deepEqual(calls.map((c) => c.as), ['user']);
    });

    test('a search that hangs: the resolver answers when the budget ends, with every row and none of them a pass on that read', async () => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-10T12:00:00.000Z') });
      site.hang = ['10003'];
      let answer = null;
      invoke().then((res) => (answer = res));
      await tick(BOARD_BUDGET_MS - 1);
      assert.equal(answer, null);
      await tick(1);
      assert.equal(answer.ok, true);
      assert.equal(answer.data.rows.length, 4);
      assert.deepEqual([byName(answer.data, 'v2.5.0').gate.verdict, byName(answer.data, 'v2.5.0').gate.rules[0].error], ['BLOCK', 'the check did not finish in time']);
    });
  });

  test('an unexpected failure is reported in general words', async () => {
    // The policy read itself fails.
    const original = store.get;
    store.get = () => {
      throw new Error('kvs exploded: secret detail');
    };
    try {
      const res = await invoke();
      assert.deepEqual(res, { ok: false, code: 'ERROR', error: 'Janus could not load the release gates. Try again.' });
    } finally {
      store.get = original;
    }
  });
});
