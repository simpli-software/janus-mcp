// Atlassian product lookups. Each fetch* returns { ok, items, error } and never throws, so
// a failing source becomes an explicit "could not verify" rule result (fail closed).
//
// `requester` is api.asApp() for everything the verdict is built from, and api.asUser()
// only for the checks made on behalf of the person looking at a Jira page.

import { route } from '@forge/api';
import { blockerJql, incidentJql, runbookCql, isProjectKey, PROBE_JQL } from '../policy/inputs.js';
import { selectVersions } from '../policy/board.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const ISSUE_FIELDS = ['summary', 'priority', 'labels', 'status', 'components', 'fixVersions'];
const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

// An error whose message is written here and is safe to show a caller. Anything else that
// is thrown (network or platform errors) may carry internals, so it is reported generically.
class SourceError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}
const safeMessage = (e) => (e instanceof SourceError ? e.message : 'request failed');

async function readJson(res, what) {
  // Status only: response bodies can echo issue data and are never logged or returned.
  if (!res.ok) throw new SourceError(`${what} returned HTTP ${res.status}`, res.status);
  return res.json();
}

export async function jiraBaseUrl(requester) {
  try {
    const info = await readJson(await requester.requestJira(route`/rest/api/3/serverInfo`), 'Jira serverInfo');
    return String(info.baseUrl || '').replace(/\/$/, '');
  } catch {
    return '';
  }
}

/**
 * Every match for a JQL query. Throws when the result is larger than the cap: a partial
 * read could hide a blocker, so the caller treats it as "could not verify".
 */
async function searchAll(requester, jql) {
  const issues = [];
  let nextPageToken;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const body = { jql, fields: ISSUE_FIELDS, maxResults: PAGE_SIZE, ...(nextPageToken ? { nextPageToken } : {}) };
    const res = await requester.requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    const data = await readJson(res, 'Jira search');
    // A reply without an issue list is not "zero issues": treat it as unreadable.
    if (!Array.isArray(data.issues)) throw new SourceError('Jira search returned an unexpected reply');
    // Each issue must come with its key and the fields that were asked for. One that does
    // not would be read as an issue with no priority, label or fix version: as no blocker.
    const whole = (i) => i !== null && typeof i === 'object' && typeof i.key === 'string' && i.key !== '' && i.fields !== null && typeof i.fields === 'object';
    if (!data.issues.every(whole)) throw new SourceError('Jira search returned an unexpected reply');
    issues.push(...data.issues);
    nextPageToken = data.nextPageToken;
    if (!nextPageToken || data.isLast === true) return issues;
  }
  throw new SourceError(`Jira search matched more than ${PAGE_SIZE * MAX_PAGES} issues; narrow the scope`);
}

function toIssue(raw, baseUrl) {
  const f = raw.fields || {};
  return {
    key: raw.key,
    summary: f.summary || '',
    priority: f.priority?.name || null,
    labels: f.labels || [],
    components: (f.components || []).map((c) => c.name),
    fixVersions: (f.fixVersions || []).map((v) => v?.name).filter((n) => typeof n === 'string'),
    statusCategory: f.status?.statusCategory?.key || null,
    url: baseUrl ? `${baseUrl}/browse/${raw.key}` : null,
  };
}

/**
 * Can the app read this project? JQL silently leaves out what the app cannot browse, so an
 * unreadable project would look like one with no blockers. Any failure is a failed read,
 * in the same shape fetchBlockers gives.
 */
export async function checkProjectReadable(requester, projectKey) {
  try {
    await readJson(await requester.requestJira(route`/rest/api/3/project/${projectKey}`, { headers: { Accept: 'application/json' } }), 'Jira project read');
    return { ok: true };
  } catch (e) {
    return { ok: false, items: [], error: safeMessage(e) };
  }
}

export async function fetchBlockers(requester, scope, baseUrl) {
  try {
    const issues = await searchAll(requester, blockerJql(scope));
    return { ok: true, items: issues.map((i) => toIssue(i, baseUrl)) };
  } catch (e) {
    return { ok: false, items: [], error: safeMessage(e) };
  }
}

// The issue types named in policy.incidentIssueTypes that exist on the site.
async function incidentTypes(requester, policy) {
  const types = await readJson(
    await requester.requestJira(route`/rest/api/3/issuetype`, { headers: { Accept: 'application/json' } }),
    'Jira issue types',
  );
  const wanted = policy.incidentIssueTypes.map((n) => n.trim().toLowerCase());
  return (types || []).filter((t) => wanted.includes(String(t.name).trim().toLowerCase()));
}

/**
 * Open incidents. Incident issue types are looked up by name (policy.incidentIssueTypes)
 * and searched by id. A site with no such type has no incidents to check: that is reported
 * as `notApplicable`, which the engine states in the rule result.
 */
export async function fetchIncidents(requester, policy, baseUrl) {
  try {
    const issueTypeIds = [...new Set((await incidentTypes(requester, policy)).map((t) => String(t.id)))];
    if (issueTypeIds.length === 0) {
      // Incident projects are configured, so incidents are expected here: not finding the
      // issue type means the app cannot see it. That is a failed read, not "nothing to check".
      if (policy.incidentProjectKeys.length > 0) {
        throw new SourceError('no incident issue type is visible to the app, but incident projects are configured');
      }
      return { ok: true, items: [], notApplicable: true };
    }
    const issues = await searchAll(requester, incidentJql({ incidentProjectKeys: policy.incidentProjectKeys, issueTypeIds }));
    const items = issues.map((raw) => {
      const i = toIssue(raw, baseUrl);
      return { ...i, services: [...i.labels, ...i.components] };
    });
    return { ok: true, items };
  } catch (e) {
    return { ok: false, items: [], error: safeMessage(e) };
  }
}

/**
 * A link to a Confluence page built from its id alone. The link Confluence itself offers
 * carries the page title in its path, and page titles are never shown to a caller who may
 * not be able to open the page. A page whose id is not a number gets no link, and neither
 * does a site address that is not https.
 */
export function pageUrl(base, id) {
  const pageId = String(id ?? '');
  return /^https:\/\//.test(String(base ?? '')) && /^[0-9]+$/.test(pageId) ? `${base}/pages/viewpage.action?pageId=${pageId}` : null;
}

export async function fetchRunbooks(requester, scope) {
  try {
    const cql = runbookCql(scope);
    // Sorted newest first, so the first page always holds the freshest runbook.
    const res = await requester.requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=10`, {
      headers: { Accept: 'application/json' },
    });
    const data = await readJson(res, 'Confluence search');
    const base = String(data._links?.base || '').replace(/\/$/, '');
    const items = (data.results || [])
      .filter((r) => r.content && r.content.type === 'page')
      .map((r) => ({
        id: String(r.content.id),
        title: r.content.title || r.title || 'Untitled',
        lastUpdated: r.lastModified || r.content.version?.when || null,
        url: pageUrl(base, r.content.id),
      }));
    return { ok: true, items };
  } catch (e) {
    // `status` is the HTTP status when Confluence answered with an error. The setup check reads it.
    return { ok: false, items: [], error: safeMessage(e), status: e instanceof SourceError && Number.isInteger(e.status) ? e.status : null };
  }
}

/**
 * The names of the project's fix versions, as Jira lists them. `{ ok, names }` and never
 * throws: when Jira cannot answer, `ok` is false and the caller must not treat that as
 * "the version exists".
 */
export async function fetchVersionNames(requester, projectKey) {
  try {
    const res = await requester.requestJira(route`/rest/api/3/project/${projectKey}/versions`, { headers: { Accept: 'application/json' } });
    const data = await readJson(res, 'Jira project versions');
    if (!Array.isArray(data)) throw new SourceError('Jira project versions returned an unexpected reply');
    return { ok: true, names: data.map((v) => v?.name).filter((n) => typeof n === 'string') };
  } catch (e) {
    return { ok: false, names: [], error: safeMessage(e) };
  }
}

/**
 * A project's unreleased, unarchived versions for the release board: the first 15 by release
 * date then name, with the total and whether any were left out (policy/board.js). Returns
 * `{ ok, versions, total, truncated, names, error }` and never throws. Each version is
 * `{ id, name, releaseDate, overdue, url }`. `names` is every fix version name in the project
 * exactly as Jira lists it, released and archived ones too: what `fetchVersionNames` returns,
 * from the same read.
 */
export async function fetchVersions(requester, projectKey, baseUrl) {
  try {
    const res = await requester.requestJira(route`/rest/api/3/project/${projectKey}/versions`, { headers: { Accept: 'application/json' } });
    const raw = await readJson(res, 'Jira project versions');
    // A reply that is not a list is not "no versions": treat it as unreadable.
    if (!Array.isArray(raw)) throw new SourceError('Jira project versions returned an unexpected reply');
    const { versions, total, truncated } = selectVersions(raw);
    return {
      ok: true,
      total,
      truncated,
      versions: versions.map((v) => ({ ...v, url: baseUrl && v.id ? `${baseUrl}/projects/${projectKey}/versions/${v.id}` : null })),
      names: raw.map((v) => v?.name).filter((n) => typeof n === 'string'),
    };
  } catch (e) {
    return { ok: false, versions: [], total: 0, truncated: false, names: [], error: safeMessage(e) };
  }
}

/**
 * Release tag and service for an issue: first fix version; first `service:<name>` label,
 * else the first component. Missing values stay null. Throws if the issue cannot be read.
 * Only the first fix version is used.
 */
export async function issueContext(requester, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels,components,fixVersions`, {
    headers: { Accept: 'application/json' },
  });
  // Not found or unreadable must stop the gate: carrying on without the issue's own release
  // and service would silently change what is checked.
  const f = (await readJson(res, 'Jira issue read')).fields || {};
  const label = (f.labels || []).find((l) => /^service:/i.test(l));
  const version = f.fixVersions?.[0];
  return {
    serviceName: label ? label.slice('service:'.length) : f.components?.[0]?.name || null,
    // A fix version whose name is missing is still a fix version: '' and not null, so the
    // release scope rule cannot take it for "no release".
    releaseTag: version ? (typeof version.name === 'string' ? version.name : '') : null,
  };
}

/** Post an Atlassian Document Format comment on an issue. Throws on failure. */
export async function postIssueComment(requester, issueKey, adf) {
  const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ body: adf }),
  });
  return readJson(res, 'Jira add comment');
}

/**
 * Does this Atlassian account hold a permission? Asked as the app (MCP path). Pass exactly
 * one of issueKey or projectKey. Throws if Jira cannot answer.
 */
export async function accountHasPermission(requester, accountId, permission, { issueKey, projectKey }) {
  const res = issueKey
    ? await requester.requestJira(
        route`/rest/api/3/user/permission/search?permissions=${permission}&issueKey=${issueKey}&accountId=${accountId}&maxResults=1`,
        { headers: { Accept: 'application/json' } },
      )
    : await requester.requestJira(
        route`/rest/api/3/user/permission/search?permissions=${permission}&projectKey=${projectKey}&accountId=${accountId}&maxResults=1`,
        { headers: { Accept: 'application/json' } },
      );
  const users = await readJson(res, 'Jira permission check');
  return Array.isArray(users) && users.some((u) => u.accountId === accountId);
}

/**
 * Which of these issue keys can the current user see? Asked as the user (panel path), so
 * project permissions and issue security levels both apply. Returns a Set; empty on error.
 */
export async function viewerVisibleKeys(requester, keys) {
  const wanted = [...new Set(keys)].slice(0, 100);
  if (wanted.length === 0) return new Set();
  try {
    const res = await requester.requestJira(route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ issueIdsOrKeys: wanted, fields: ['summary'] }),
    });
    const data = await readJson(res, 'Jira bulk fetch');
    return new Set((data.issues || []).map((i) => String(i.key)).filter((k) => wanted.includes(k)));
  } catch {
    return new Set();
  }
}

/**
 * Can the current user see this one issue? Asked as the user. Unlike viewerVisibleKeys this
 * throws when Jira cannot answer, so a caller can tell "not visible" from "could not ask".
 */
export async function viewerSeesIssue(requester, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/issue/bulkfetch`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ issueIdsOrKeys: [issueKey], fields: ['summary'] }),
  });
  const data = await readJson(res, 'Jira bulk fetch');
  if (!Array.isArray(data.issues)) throw new SourceError('Jira bulk fetch returned an unexpected reply');
  return data.issues.some((i) => String(i.key) === issueKey);
}

/** Does the current user hold a permission on the issue? Asked as the user (panel path). */
export async function viewerHasPermission(requester, permission, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${permission}`, {
    headers: { Accept: 'application/json' },
  });
  const data = await readJson(res, 'Jira permission check');
  return data.permissions?.[permission]?.havePermission === true;
}

/** Is the current user a Jira administrator? Asked as the user. Throws if Jira cannot answer. */
export async function viewerIsJiraAdmin(requester) {
  const res = await requester.requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`, {
    headers: { Accept: 'application/json' },
  });
  const data = await readJson(res, 'Jira permission check');
  return data.permissions?.ADMINISTER?.havePermission === true;
}

/** Does the current user hold Browse Projects on the project? Asked as the user (release board). Throws if Jira cannot answer. */
export async function viewerCanBrowseProject(requester, projectKey) {
  const res = await requester.requestJira(route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=BROWSE_PROJECTS`, {
    headers: { Accept: 'application/json' },
  });
  const data = await readJson(res, 'Jira permission check');
  return data.permissions?.BROWSE_PROJECTS?.havePermission === true;
}

// ---------------------------------------------------------------------------
// Setup check probes (admin page)
// ---------------------------------------------------------------------------
// Each probe makes the same kind of call the gate makes, asks for as little as it can, and
// returns what it learned as plain fields. None throws. A failed probe says the HTTP status
// when Jira or Confluence answered, and nothing else: no response body, no thrown message.
// policy/health.js turns these into the rows the page shows.

const probeFailure = (e, extra = {}) => ({ ok: false, httpStatus: e instanceof SourceError && Number.isInteger(e.status) ? e.status : null, ...extra });

// One page of one result: enough to know the search answers.
async function searchOnce(requester, jql) {
  const res = await requester.requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ jql, maxResults: 1 }),
  });
  const data = await readJson(res, 'Jira search');
  if (!Array.isArray(data.issues)) throw new SourceError('Jira search returned an unexpected reply');
}

/** Can the app search Jira issues? `{ ok }` or `{ ok: false, httpStatus }`. */
export async function probeJiraSearch(requester) {
  try {
    await searchOnce(requester, PROBE_JQL);
    return { ok: true };
  } catch (e) {
    return probeFailure(e);
  }
}

/**
 * Can the app search Confluence, and what does the gate's own runbook search find when no
 * service narrows it? `{ ok, pages: [{ lastUpdated }] }`. Page titles and links are not returned.
 */
export async function probeRunbooks(requester) {
  // The gate's own read, so the setup check tests the call a gate makes and cannot drift from it.
  const read = await fetchRunbooks(requester, { serviceName: null });
  if (!read.ok) return { ok: false, httpStatus: Number.isInteger(read.status) ? read.status : null };
  return { ok: true, pages: read.items.map((p) => ({ lastUpdated: p.lastUpdated })) };
}

/**
 * Do the incident issue types named in policy exist, and does the incident search answer?
 * `{ ok, notApplicable, typeNames }`, or `{ ok: false, httpStatus, step }` where `step` is
 * `types` (the type list could not be read), `types-missing` (no type is visible although
 * incident projects are configured, which the gate treats as a failed read) or `search`.
 */
export async function probeIncidents(requester, policy) {
  let step = 'types';
  try {
    const types = await incidentTypes(requester, policy);
    const issueTypeIds = [...new Set(types.map((t) => String(t.id)))];
    if (issueTypeIds.length === 0) {
      return policy.incidentProjectKeys.length > 0 ? { ok: false, httpStatus: null, step: 'types-missing' } : { ok: true, notApplicable: true, typeNames: [] };
    }
    step = 'search';
    await searchOnce(requester, incidentJql({ incidentProjectKeys: policy.incidentProjectKeys, issueTypeIds }));
    return { ok: true, notApplicable: false, typeNames: [...new Set(types.map((t) => String(t.name).trim()))].sort().slice(0, 5) };
  } catch (e) {
    return probeFailure(e, { step });
  }
}

/**
 * Does the lookup the MCP and Rovo tools depend on answer for this account?
 *
 * `viewer` (the admin, asked as the user) names one project that account can browse. `app`
 * then asks Jira about the account on that project, exactly as the tools do. The account id
 * comes from the caller, who reads it from the Forge context.
 *
 * `{ tested: false, reason }` when there was nothing to test with: `no-account`,
 * `no-project`, or `project-search-failed` (with `httpStatus`). Otherwise
 * `{ tested: true, ok, found, projectKey }`, or `{ tested: true, ok: false, httpStatus, projectKey }`.
 */
export async function probePermissionLookup(app, viewer, accountId) {
  if (typeof accountId !== 'string' || accountId.trim() === '') return { tested: false, reason: 'no-account' };
  let projectKey;
  try {
    const res = await viewer.requestJira(route`/rest/api/3/project/search?action=browse&maxResults=1`, { headers: { Accept: 'application/json' } });
    const data = await readJson(res, 'Jira project search');
    projectKey = data.values?.[0]?.key;
  } catch (e) {
    return { tested: false, reason: 'project-search-failed', httpStatus: probeFailure(e).httpStatus };
  }
  if (!isProjectKey(projectKey)) return { tested: false, reason: 'no-project' };
  try {
    return { tested: true, ok: true, found: (await accountHasPermission(app, accountId, 'BROWSE_PROJECTS', { projectKey })) === true, projectKey };
  } catch (e) {
    return { tested: true, ...probeFailure(e), projectKey };
  }
}
