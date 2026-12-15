// Shared gate runner used by the Jira panel resolver and the MCP actions.
//
// `reader` is always api.asApp(): the verdict must be complete and the same for every
// caller, so it never depends on what one person can see. What each caller is then shown
// is limited separately (policy/redact.js). `writer` posts the audit comment.

import { randomUUID } from 'node:crypto';
import { evaluateGate, buildOverride, coverageFor, overrideRefusal, releaseName } from '../policy/engine.js';
import { normalizePolicy } from '../policy/defaults.js';
import { parseGateInput, gateTarget, isProjectKey, InputError } from '../policy/inputs.js';
import { CONCURRENCY } from '../policy/board.js';
import { overrideAuditAdf } from '../policy/audit.js';
import { loadPolicyLayers, loadOverrides, saveOverride } from './store.js';
import { recordRun, pinRun, safePolicyHash, NOT_RECORDED, RECORD_BUDGET_MS } from './history.js';
import { issueContext, jiraBaseUrl, checkProjectReadable, fetchBlockers, fetchIncidents, fetchRunbooks, fetchVersionNames, fetchVersions, postIssueComment } from './sources.js';

// Said on a run that gets no receipt by design. Plain, so an agent can repeat it.
export const NO_RECEIPT_FOR_SCOPE =
  'No receipt for this run. Receipts are kept for an issue, for a whole project, and for a release whose exact name exists in the project, when no service name is given.';
export const NO_RECEIPT_RELEASE_UNCONFIRMED = 'No receipt for this run. Janus could not confirm that the release exists in the project.';
// Confirming the release must not hold a verdict up. Past this, the run is not recorded.
export const VERSION_LOOKUP_BUDGET_MS = 2000;

/** The project's fix version names, or `{ ok: false }` if Jira has not answered in time. */
function versionNamesInTime(reader, projectKey) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, names: [] }), VERSION_LOOKUP_BUDGET_MS);
  });
  return Promise.race([fetchVersionNames(reader, projectKey), late]).finally(() => clearTimeout(timer));
}

export class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.code = 'FORBIDDEN';
  }
}

/**
 * Work out what is being gated. For an issue, the release and service come from the issue
 * and nowhere else: its first fix version, and its first `service:<name>` label or else its
 * first component. A caller cannot pass a release or service for an issue, because any such
 * value could only narrow the check and hide a blocker or an incident. Caller-supplied
 * release and service apply to project-level gates only.
 *
 * `scope` is what goes into the searches. `release` is what the release scope rule counts
 * against: normally the same fix version. When the issue's fix version name has characters
 * the gate will not put in a query, the search is not narrowed by it, and the rule still
 * counts against that name, compared in code. If nothing usable is left of the name, the
 * rule is told the release could not be read, so it can never pass as "no release".
 */
async function resolveScope(rawInput, reader) {
  const asked = parseGateInput(rawInput);
  if (!asked.issueKey) return { scope: asked, notes: [], release: { name: asked.releaseTag, unreadable: false } };

  const notes = [];
  const ctx = await issueContext(reader, asked.issueKey); // throws if the issue cannot be read
  let scope = { ...asked, releaseTag: null, serviceName: null };
  const release = { name: null, unreadable: false };
  // True when the issue's own value was taken into the scope the searches use.
  const narrowBy = (field) => {
    const narrowed = parseGateInput({ ...scope, [field]: ctx[field] }); // throws on characters kept out of queries
    if (!narrowed[field]) return false;
    scope = narrowed;
    return true;
  };
  for (const field of ['releaseTag', 'serviceName']) {
    // A fix version with an empty name is still a fix version; an empty service is no service.
    const present = field === 'releaseTag' ? typeof ctx[field] === 'string' : Boolean(ctx[field]);
    if (present) {
      let used = false;
      let rejected = false;
      try {
        used = narrowBy(field);
      } catch {
        rejected = true;
      }
      if (rejected || (field === 'releaseTag' && !used)) {
        // The issue's value has characters the gate will not put in a query: check wider instead.
        notes.push({ rule: 'SCOPE', message: `The issue's ${field} could not be used, so the check was not narrowed by it.` });
      }
      if (field === 'releaseTag' && !used) {
        release.name = releaseName(ctx.releaseTag) || null;
        release.unreadable = release.name === null;
      }
    }
    if (asked[field] && asked[field] !== scope[field]) {
      notes.push({ rule: 'SCOPE', message: `${field} "${asked[field]}" was ignored: for an issue, the gate uses the issue's own value.` });
    }
  }
  if (scope.releaseTag) release.name = scope.releaseTag;
  return { scope, notes, release };
}

/**
 * Which runs get a history record and a receipt. Storage must not grow with what a caller
 * types, so a record is kept only for a target that exists:
 *   - an issue (its release and service come from the issue itself);
 *   - a whole project, with no service name given;
 *   - a release, with no service name given, whose fix version exists in the project.
 * A made-up release tag or service name never writes anything. Every other run gets the
 * same verdict with `receipt: null` and a note saying which runs get receipts.
 *
 * `projectVersions` is for a caller that has itself just read the project's fix version
 * names from Jira as the app (the release board). It is a server-side argument only: no
 * entry point passes caller input into it. Without it the names are read here, and if Jira
 * cannot answer, the run is not recorded.
 *
 * Returns `{ record, note }`. Never throws.
 */
async function historyPlan(scope, { reader, projectVersions = null }) {
  if (scope.issueKey) return { record: true, note: null };
  if (scope.serviceName) return { record: false, note: NO_RECEIPT_FOR_SCOPE };
  if (!scope.releaseTag) return { record: true, note: null };
  const versions = Array.isArray(projectVersions) ? { ok: true, names: projectVersions } : await versionNamesInTime(reader, scope.projectKey);
  if (!versions.ok) return { record: false, note: NO_RECEIPT_RELEASE_UNCONFIRMED };
  // The exact name: a tag that differs only in case would be a second target for one release.
  return versions.names.includes(scope.releaseTag) ? { record: true, note: null } : { record: false, note: NO_RECEIPT_FOR_SCOPE };
}

/**
 * Evaluate, then record the run if its state is new (lib/history.js).
 *
 * The engine result is complete before history is touched, and history only adds to it:
 * `receipt`, `stateSince`, `policyHash`, and a HISTORY warning when the run could not be
 * recorded. The verdict, score and rules are the same with history on, off or failing.
 *
 * `record: false` skips history: no read, no write and no receipt. `unrecordedNote` is then
 * added as a HISTORY warning when given, so the caller is told why there is no receipt.
 *
 * `recordBudgetMs` shortens the time recording may take, for a caller with a budget of its
 * own (the release board). Left out, history's own limit applies.
 */
export async function evaluateAndRecord(engineInput, { scope, via, record = true, notes = [], unrecordedNote = null, recordBudgetMs = null }) {
  const result = evaluateGate(engineInput);
  result.warnings.push(...notes);
  if (!record) {
    if (unrecordedNote) result.warnings.push({ rule: 'HISTORY', message: unrecordedNote });
    return { ...result, scope, receipt: null, stateSince: null, policyHash: safePolicyHash(result.policy) };
  }

  const history = await recordRun({ result, scope, input: engineInput, via, ...(recordBudgetMs === null ? {} : { budgetMs: recordBudgetMs }) });
  if (history.warning) result.warnings.push({ rule: 'HISTORY', message: history.warning });
  return { ...result, scope, receipt: history.receipt, stateSince: history.stateSince, policyHash: history.policyHash };
}

/**
 * `via` says which surface asked (`panel`, `mcp`, `rovo`, `validator`, `board`) and is kept
 * on the run record. Every caller passes it.
 *
 * `excludeIssueKey` leaves one issue out of the blocker and incident lists. Only the workflow
 * validator sets it, to ask "may this issue move?": an issue must not block its own
 * transition, or an open blocker could never be closed. The panel and the MCP tools never
 * set it, so every surface that reports on a release counts every open item.
 *
 * A run with `excludeIssueKey` is never recorded. It answers a different question about the
 * same target, so writing it to that target's history would show the panel an answer to a
 * question the panel did not ask, and the two would overwrite each other's "current state".
 *
 * Other runs are recorded only for a target that exists (see historyPlan). `projectVersions`
 * is passed on to it.
 */
export async function runGate(rawInput, { reader, now = new Date(), excludeIssueKey = null, via = null, projectVersions = null }) {
  const { scope, notes, release } = await resolveScope(rawInput, reader);
  const target = gateTarget(scope);
  const { storedPolicy, policy, notes: policyNotes } = await loadPolicyForRun();
  notes.push(...policyNotes);

  const baseUrl = await jiraBaseUrl(reader);
  const [blockers, incidents, runbooks, overrides, plan] = await Promise.all([
    blockersFor(reader, scope, baseUrl),
    readIncidents(reader, policy, baseUrl),
    fetchRunbooks(reader, scope),
    loadOverrides(target, now),
    // A validator run is never recorded, so nothing is asked of Jira for it here.
    excludeIssueKey ? { record: false, note: null } : historyPlan(scope, { reader, projectVersions }),
  ]);

  const engineInput = engineInputFor({ target, scope, release, storedPolicy, now, blockers, incidents, runbooks, overrides, excludeIssueKey });
  return evaluateAndRecord(engineInput, { scope, via, record: !excludeIssueKey && plan.record, notes, unrecordedNote: plan.note });
}

// An issue gate has already read its issue (resolveScope throws if it cannot). A project or
// release gate has read nothing yet, so it confirms the app can read the project first.
async function blockersFor(reader, scope, baseUrl) {
  if (!scope.issueKey) {
    const readable = await checkProjectReadable(reader, scope.projectKey);
    if (!readable.ok) return readable;
  }
  return fetchBlockers(reader, scope, baseUrl);
}

// The policy as configured, the policy the engine will use, and a note for each layer that
// could not be read. One storage read.
async function loadPolicyForRun() {
  const { raw: storedPolicy, variableUnreadable, storageUnreadable } = await loadPolicyLayers();
  const notes = [];
  const blockUntil = 'Change freezes and the unfinished-work limit block';
  if (variableUnreadable) {
    notes.push({
      rule: 'POLICY_CONFIG',
      message: `The JANUS_POLICY variable could not be read: it is not a JSON object. Nothing in it is applied. ${blockUntil} unless a saved policy sets them.`,
    });
  }
  if (storageUnreadable) {
    notes.push({
      rule: 'POLICY_CONFIG',
      message: `The stored policy could not be read: the storage record is damaged. Nothing in it is applied. ${blockUntil} until a Jira admin repairs it on the Janus policy page.`,
    });
  }
  return { storedPolicy, policy: normalizePolicy(storedPolicy).policy, notes };
}

const readIncidents = (reader, policy, baseUrl) => (policy.checkIncidents ? fetchIncidents(reader, policy, baseUrl) : { ok: true, items: [] });

// What the engine is given, from what was read. Every gate is built here, whichever surface
// asked, so two surfaces that read the same data cannot give the engine different inputs.
function engineInputFor({ target, scope, release, storedPolicy, now, blockers, incidents, runbooks, overrides, excludeIssueKey = null }) {
  const notSelf = (items) => (excludeIssueKey ? items.filter((i) => i.key !== excludeIssueKey) : items);
  return {
    target,
    serviceName: scope.serviceName,
    releaseTag: release.name,
    gatedIssueKey: scope.issueKey,
    policy: storedPolicy,
    now,
    issues: notSelf(blockers.items),
    incidents: notSelf(incidents.items),
    docs: runbooks.items,
    overrides,
    sources: {
      jira: { ok: blockers.ok, error: blockers.error },
      incidents: { ok: incidents.ok, error: incidents.error, notApplicable: incidents.notApplicable === true },
      confluence: { ok: runbooks.ok, error: runbooks.error },
      release: release.unreadable ? { ok: false, error: 'the fix version name has no usable characters' } : { ok: true },
    },
  };
}

// Does the issue list this fix version? Names are cleaned and compared as the engine does.
const carriesVersion = (issue, name) => (issue.fixVersions || []).some((v) => releaseName(v).toLowerCase() === name.toLowerCase());

export class VersionsUnavailableError extends Error {
  constructor() {
    super("Janus could not read this project's versions. Try again. If it keeps failing, ask a Jira admin to run the setup check on the Janus policy page.");
    this.code = 'VERSIONS_UNAVAILABLE';
  }
}

/** The board could not get as far as a single row inside its time budget. Nothing is shown. */
export class BoardTimeoutError extends Error {
  constructor() {
    super('Janus could not load the release gates in time. Try again.');
    this.code = 'BOARD_TIMEOUT';
  }
}

/**
 * Longest the board spends on everything it does: the viewer's permission check, the policy
 * read, reading Jira and Confluence, and writing history. What has not answered by then is
 * reported as not read, and what has not been recorded is not recorded. It has to stay well
 * under Forge's 25-second limit for a resolver.
 */
export const BOARD_BUDGET_MS = 18000;
const NOT_IN_TIME = 'the check did not finish in time';
const TIMED_OUT = Symbol('timed out');

// A time budget for a set of reads. `within(start, fallback)` gives the read's own answer, or
// `fallback` if the budget runs out first. Once it has run out for one read it has run out
// for all: nothing more is started, so the total time is bounded whatever is still queued.
// `within.left()` is the time still unspent, in milliseconds, never below zero.
function timeBudget(ms) {
  const deadline = Date.now() + ms;
  let spent = false;
  function within(start, fallback) {
    const left = deadline - Date.now();
    if (spent || left <= 0) {
      spent = true;
      return Promise.resolve(fallback);
    }
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => {
        spent = true;
        resolve(fallback);
      }, left);
    });
    return Promise.race([start(), late]).finally(() => clearTimeout(timer));
  }
  within.left = () => (spent ? 0 : Math.max(0, deadline - Date.now()));
  return within;
}

/**
 * Is this the read of one version that was asked for? `found` is the answer to a search by
 * the version's numeric id. It is accepted only when it agrees with everything else the
 * board knows, because a wrong answer here would show a release as clear:
 *
 *  - every issue in it carries that version, so Jira did not read the id as something else;
 *  - it holds every open issue of that version that the project-wide search found, so it is
 *    not wrongly short or empty. This is skipped when the project search itself failed.
 *
 * Anything else is returned as a failed read, which blocks under the default policy.
 */
function checkedVersionRead(found, name, projectFound) {
  if (!found.ok) return found;
  const failed = (error) => ({ ok: false, items: [], error });
  if (found.items.some((i) => !carriesVersion(i, name))) return failed('the search returned issues from another version');
  if (projectFound.ok) {
    const keys = new Set(found.items.map((i) => i.key));
    if (projectFound.items.some((i) => carriesVersion(i, name) && !keys.has(i.key))) return failed('the search by version did not return issues the project search found');
  }
  return found;
}

/**
 * The release board: one gate per unreleased version of a project, and one for all open
 * work in the project.
 *
 * `canBrowse(projectKey)` is required: each entry point must prove the viewer may see the
 * project. It is asked first, before anything is read as the app. Anything but a plain true
 * is a refusal. If it has not answered when the budget runs out, the board is not shown.
 *
 * The same engine, policy and inputs as `runGate` for a project-level gate with no service,
 * read as the app, so a row says what any other surface says about that release. What is
 * different is how much is read:
 *
 *  - Policy, the Jira base URL, the version list, the incidents and the runbook search are
 *    read once and shared by every row. None of them depends on the version.
 *  - Each row adds one blocker search. A version's search is by the version's numeric id, so
 *    a version name is never put in a query. The engine still counts unfinished work against
 *    the version's name, compared in code.
 *  - At most 15 versions are gated (policy/board.js). Their searches run five at a time,
 *    beside the one project-wide search, so a slow project search holds no version up. Then
 *    the rows are judged and recorded five at a time.
 *  - Everything runs inside `budgetMs`: the permission check, the policy read, every search
 *    and every history write. A source or a search that has not answered by then is reported
 *    as not read. A row's history write gets what is left of the budget, and never more than
 *    history's own limit, so the writes of 16 rows cannot add up past it. A run that is not
 *    recorded in time has no receipt and says so. If the permission check or the policy read
 *    is what ran out of time, this throws `BoardTimeoutError`: no row is shown at all.
 *
 * Every version that was listed gets a row. Each version's own answer is checked against the
 * project-wide search once both are in (checkedVersionRead). A search that fails, does not
 * finish or does not pass that check gives the engine an unreadable Jira source, which
 * blocks under the default policy. So does a version with no numeric id or no readable name:
 * it is not searched. A row whose gate throws comes back with `gate: null`: the board shows
 * it as blocked. A row is never left out and never passes on a failed read.
 *
 * If the version list itself cannot be read, this throws `VersionsUnavailableError` before
 * any row is run: the board cannot say which releases exist.
 *
 * Which rows are recorded is decided by `historyPlan`, as for every other run. The board
 * passes it the version names it has just read from Jira, so no row asks Jira again. The
 * project row is a project run with no service. A version row is a release run and is
 * recorded when its exact name is in that list. A row is not recorded when its version has
 * no readable name, or when two rows would share one target: one stream of state changes
 * per real version, never two rows writing into the same one.
 */
export async function runGatesForReleases(projectKeyInput, { reader, canBrowse, now = new Date(), via = 'board', budgetMs = BOARD_BUDGET_MS }) {
  if (!isProjectKey(projectKeyInput)) throw new InputError('projectKey is not a valid Jira project key.');
  const projectKey = projectKeyInput;
  const within = timeBudget(budgetMs);
  const notRead = { ok: false, items: [], error: NOT_IN_TIME };

  // A check that fails is a no. A check that has not answered in time is not an answer.
  const allowed = typeof canBrowse === 'function' ? await within(() => Promise.resolve().then(() => canBrowse(projectKey)).catch(() => false), TIMED_OUT) : false;
  if (allowed === TIMED_OUT) throw new BoardTimeoutError();
  if (allowed !== true) throw new ForbiddenError(`You need Browse projects permission in ${projectKey} to see its release gates.`);

  // Without the policy there is nothing to judge by, and a default policy could be a looser one.
  const loaded = await within(() => loadPolicyForRun(), TIMED_OUT);
  if (loaded === TIMED_OUT) throw new BoardTimeoutError();
  const { storedPolicy, policy, notes: policyNotes } = loaded;

  const baseUrl = await within(() => jiraBaseUrl(reader), '');
  const [listed, incidents, runbooks] = await Promise.all([
    within(() => fetchVersions(reader, projectKey, baseUrl), { ok: false }),
    within(() => readIncidents(reader, policy, baseUrl), notRead),
    within(() => fetchRunbooks(reader, { serviceName: null }), notRead),
  ]);
  if (!listed.ok) throw new VersionsUnavailableError();

  // What each row gates: its scope, its target and the name the release rule counts against.
  const describe = (version) => {
    const base = { projectKey, issueKey: null, releaseTag: null, serviceName: null };
    if (!version) return { scope: base, release: { name: null, unreadable: false }, target: gateTarget(base) };
    // The name is only compared in code and shown. Where the gate's own input rules accept
    // it, the scope and the target are the ones a project-level gate for that release has.
    const name = version.name || null;
    let scope = { ...base, releaseTag: name };
    try {
      scope = parseGateInput({ projectKey, releaseTag: version.name });
    } catch {
      // A name the gate would not put in a query. It is never put in one here either.
    }
    // A version always has a release target, also when its name could not be read.
    return { scope, release: { name, unreadable: name === null }, target: scope.releaseTag ? gateTarget(scope) : `release:${projectKey}:` };
  };
  const jobs = [
    ...listed.versions.map((version, i) => ({ key: version.id ? `version:${version.id}` : `version:unnumbered-${i}`, kind: 'version', version })),
    { key: 'project', kind: 'project', version: null },
  ].map((job) => ({ ...job, ...describe(job.version) }));
  const rowsWithTarget = (target) => jobs.filter((job) => job.target === target).length;
  const inSteps = async (list, run) => {
    const done = [];
    for (let i = 0; i < list.length; i += CONCURRENCY) done.push(...(await Promise.all(list.slice(i, i + CONCURRENCY).map(run))));
    return done;
  };

  // The project-wide search is started now and not waited for: the version searches run
  // beside it, so a project search that pages for a long time holds none of them up.
  const projectRead = within(() => fetchBlockers(reader, { projectKey }, baseUrl), notRead).catch(() => ({ ok: false, items: [], error: 'request failed' }));
  const searchVersion = async ({ version, release }) => {
    if (version.id === null) return { ok: false, items: [], error: 'the version has no numeric id' };
    if (release.name === null) return { ok: false, items: [], error: 'the version has no readable name' };
    try {
      return await within(() => fetchBlockers(reader, { projectKey, versionId: version.id }, baseUrl), notRead);
    } catch {
      return { ok: false, items: [], error: 'request failed' };
    }
  };
  const versionJobs = jobs.filter((job) => job.version);
  const versionReads = new Map((await inSteps(versionJobs, async (job) => [job.key, await searchVersion(job)])).map(([key, found]) => [key, found]));
  const projectFound = await projectRead;

  const runRow = async ({ key, kind, version, scope, release, target }) => {
    try {
      // A version's answer is judged only now, with the project-wide answer beside it.
      const blockers = version ? checkedVersionRead(versionReads.get(key), release.name, projectFound) : projectFound;
      // Overrides are read inside the budget too. With none read the row is judged without one,
      // which can only be stricter. (An override is recorded on an issue, never on these targets.)
      const overrides = await within(() => loadOverrides(target, now), []);
      const engineInput = engineInputFor({ target, scope, release, storedPolicy, now, blockers, incidents, runbooks, overrides });
      const plan =
        version && (release.name === null || rowsWithTarget(target) > 1) ? { record: false, note: NO_RECEIPT_FOR_SCOPE } : await historyPlan(scope, { reader, projectVersions: listed.names });
      // Recording gets what is left of the board's budget. With none left the run is not recorded.
      const left = within.left();
      const gate = await evaluateAndRecord(engineInput, {
        scope,
        via,
        record: plan.record && left > 0,
        notes: [...policyNotes],
        unrecordedNote: plan.record ? NOT_RECORDED : plan.note,
        recordBudgetMs: Math.min(RECORD_BUDGET_MS, left),
      });
      return { key, kind, version, gate };
    } catch (e) {
      // No answer for this row is not a pass, and the row is not dropped.
      console.error('release board row failed', e?.name);
      return { key, kind, version, gate: null };
    }
  };

  const rows = await inSteps(jobs, runRow);
  return {
    projectKey,
    checkedAt: new Date(now).toISOString(),
    releasesUrl: baseUrl ? `${baseUrl}/projects/${projectKey}?selectedItem=com.atlassian.jira.jira-projects-plugin:release-page` : null,
    versions: { shown: listed.versions.length, total: listed.total, truncated: listed.truncated },
    rows,
  };
}

/**
 * Record an audited override on an issue.
 *
 * `canEdit(issueKey)` is required: each entry point must prove the person may do this.
 * The override is bound to the failures blocking the gate right now, as read from the
 * issue's own scope, so it cannot be recorded on a gate that is not blocked and never
 * excuses a later, new failure. It is refused whenever the gate result says `canOverride`
 * is false, before anything is posted or stored.
 *
 * The Jira comment is posted before the record is stored. If storing fails, the gate stays
 * closed (fail safe) rather than an override existing with no audit trail.
 *
 * The comment carries the receipt of the blocked run. A history failure does not stop an
 * override: the comment then says no receipt was kept.
 */
export async function recordOverride(rawInput, { reader, writer, canEdit, now = new Date(), recordedBy = null, via = null }) {
  const { issueKey } = parseGateInput({ issueKey: rawInput.issueKey });
  if (typeof canEdit !== 'function' || (await canEdit(issueKey)) !== true) {
    throw new ForbiddenError(`You do not have permission to record an override on ${issueKey}.`);
  }
  const gate = await runGate({ issueKey }, { reader, now, via });
  // The engine's `canOverride` is the one decision. Without this check, an override recorded
  // while a policy value is invalid or a source is unreadable would be stored, blocked for
  // now, and would start excusing the other failures once that was repaired.
  const refusal = overrideRefusal(gate);
  if (refusal) {
    const err = new Error(`Invalid override: ${refusal}.`);
    err.code = 'INVALID_OVERRIDE';
    err.details = [refusal];
    throw err;
  }
  const override = buildOverride(
    {
      target: issueKey,
      approver: rawInput.approver,
      reason: rawInput.reason,
      expiresHours: rawInput.expiresHours,
      now,
      id: randomUUID(),
      covers: coverageFor(gate.rules),
    },
    gate.policy,
  );
  // The comment cites the receipt of the blocked run it excuses, and only once that record
  // is pinned, so the cited record is never pruned. No stored record, no receipt in the comment.
  const receipt = gate.receipt && (await pinRun(gate.target, gate.receipt)) ? gate.receipt : null;
  await postIssueComment(writer, issueKey, overrideAuditAdf(override, { recordedBy, gate, receipt }));
  await saveOverride({ ...override, recordedBy });
  return override;
}
