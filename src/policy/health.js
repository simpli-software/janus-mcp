// The setup check on the admin page: what each probe found, as a row with a status, one
// sentence and one fix. Pure: no Forge imports, no clock. The probes themselves are in
// lib/sources.js and lib/store.js; this file only words what they returned.
//
// A row is `{ id, name, status, detail, fix }`. `status` is `ok`, `warn` or `fail` for a row
// that checked something. Every `warn` and `fail` has a fix. `info` is for a row that checked
// nothing (a check that is turned off, or something the app cannot detect): it claims nothing.
//
// A probe result that is missing or not in the expected form is a `fail`. Nothing is `ok`
// unless a probe said so. A failed probe is described by its HTTP status and nothing else.

import { docAgeDays } from './engine.js';
import { POLICY_LABELS, shortHash } from './panel.js';

export const HEALTH = Object.freeze({ OK: 'ok', WARN: 'warn', FAIL: 'fail', INFO: 'info' });

const ok = (id, name, detail) => ({ id, name, status: HEALTH.OK, detail, fix: null });
const warn = (id, name, detail, fix) => ({ id, name, status: HEALTH.WARN, detail, fix });
const fail = (id, name, detail, fix) => ({ id, name, status: HEALTH.FAIL, detail, fix });
const info = (id, name, detail, fix = null) => ({ id, name, status: HEALTH.INFO, detail, fix });

// The one thing a failed probe may say about the failure.
const errorText = (probe) => (Number.isInteger(probe?.httpStatus) ? `HTTP ${probe.httpStatus}` : 'request failed');
const AGAIN = 'Run the setup check again. If it keeps failing, check that Janus is installed on Jira and the site is up.';

// What a gate does about a source it cannot read is a policy setting ("Block when a source
// cannot be read"). The rows say what this site's gates do, not what the default would do.
const gatesAre = (policy) => (policy?.failClosed === false ? 'warns' : 'is blocked');
const days = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;
const label = (key) => (Object.hasOwn(POLICY_LABELS, key) ? `"${POLICY_LABELS[key]}"` : 'a setting this page does not know');

function jiraRow(probe, policy) {
  const name = 'Jira search';
  if (probe?.ok === true) return ok('jira', name, 'Janus can search Jira issues.');
  return fail('jira', name, `Janus could not search Jira issues (${errorText(probe)}). Every gate ${gatesAre(policy)} until it can.`, AGAIN);
}

function confluenceRow(probe) {
  const name = 'Confluence search';
  if (probe?.ok === true) return ok('confluence', name, 'Janus can search Confluence.');
  return fail(
    'confluence',
    name,
    `Janus could not search Confluence (${errorText(probe)}). The runbook rule cannot be checked.`,
    'Install Janus on Confluence for this site, then run the setup check again.',
  );
}

function runbookRow(probe, policy, now) {
  const name = 'Rollback runbook';
  if (probe?.ok !== true || !Array.isArray(probe.pages)) {
    return fail('runbook', name, `Could not be checked, because the Confluence search failed. Every gate ${gatesAre(policy)} on the runbook rule until it can.`, 'Fix the Confluence search first. This row follows it.');
  }
  if (probe.pages.length === 0) {
    const none = 'No page labelled or titled runbook or rollback was found.';
    return policy.requireRollbackRunbook
      ? fail('runbook', name, `${none} Policy requires one, so every gate is blocked.`, 'Add the label runbook to the rollback page in Confluence. A new page can take a minute to appear in search.')
      : ok('runbook', name, `${none} Policy does not require one.`);
  }
  const age = Math.min(...probe.pages.map((p) => docAgeDays(p, now)));
  if (!Number.isFinite(age)) {
    return warn('runbook', name, 'A runbook page was found, but its last-updated date could not be read. Gates warn.', 'Edit and publish the runbook page so it has a date.');
  }
  if (age > policy.maxStaleDocDays) {
    return warn(
      'runbook',
      name,
      `A runbook page was found, but the freshest is ${days(age)} old. The limit is ${days(policy.maxStaleDocDays)}. Gates warn.`,
      'Update the runbook page, or raise "Runbook is stale after (days)" on the Policy tab.',
    );
  }
  return ok('runbook', name, `A runbook page was found. The freshest is ${days(age)} old.`);
}

function incidentRow(probe, policy) {
  const name = 'Incident issue type';
  if (policy.checkIncidents !== true) return info('incidents', name, 'Not checked: the incident check is turned off in policy.');
  if (probe?.ok === true && probe.notApplicable === true) {
    return warn(
      'incidents',
      name,
      'No issue type named under Incident issue types exists on this site. Incidents are not checked and every gate warns.',
      'Correct the names under Incident issue types on the Policy tab, or turn off Check incidents.',
    );
  }
  if (probe?.ok === true) {
    const names = Array.isArray(probe.typeNames) ? probe.typeNames.filter((n) => typeof n === 'string' && n !== '') : [];
    return ok('incidents', name, `${names.length > 0 ? `Found: ${names.join(', ')}. ` : ''}The incident search works.`);
  }
  if (probe?.step === 'types-missing') {
    return fail(
      'incidents',
      name,
      `No incident issue type is visible to Janus, but incident projects are set in policy. Every gate ${gatesAre(policy)}.`,
      'Correct the names under Incident issue types on the Policy tab, or check that Janus can see those projects.',
    );
  }
  if (probe?.step === 'search') {
    return fail(
      'incidents',
      name,
      `The incident search failed (${errorText(probe)}). Every gate ${gatesAre(policy)}.`,
      'Check that the projects under Incident projects on the Policy tab exist and that Janus can browse them.',
    );
  }
  return fail('incidents', name, `Janus could not read the issue types (${errorText(probe)}). Every gate ${gatesAre(policy)}.`, AGAIN);
}

function permissionRow(probe) {
  const name = 'Permission lookup (MCP and Rovo)';
  const refused = 'MCP and Rovo calls will be refused.';
  // Callers are checked as themselves first; this lookup is only the fallback for callers who
  // have not authorised the app, so a failure here is a warning, not a refusal for everyone.
  const fallback = 'Callers are checked as themselves. A caller who has not authorised the Janus app may be refused.';
  const fix = 'Nothing to change in Jira. Tell people who call Janus from an external client to authorise the app (Connected apps).';
  if (probe?.tested === true && probe.ok === true && probe.found === true) {
    return ok('permission', name, `Janus can check a caller's Jira permissions. Tested with your account on ${probe.projectKey}.`);
  }
  if (probe?.tested === true && probe.ok === true) {
    return warn('permission', name, `The fallback lookup answered but did not find your account on ${probe.projectKey}, a project you can browse. ${fallback}`, fix);
  }
  if (probe?.tested === true) {
    return warn('permission', name, `The fallback permission lookup failed (${errorText(probe)}). ${fallback}`, fix);
  }
  if (probe?.reason === 'no-account') {
    return fail('permission', name, `Janus was not told which account is asking. ${refused}`, 'Reload the page and run the setup check again.');
  }
  if (probe?.reason === 'no-project') {
    return warn('permission', name, 'Not tested: no Jira project that you can browse was found.', 'Create a Jira project, or ask for Browse projects on one, then run the setup check again.');
  }
  if (probe?.reason === 'project-search-failed') {
    return warn('permission', name, `Not tested: Janus could not look for a project you can browse (${errorText(probe)}).`, 'Run the setup check again.');
  }
  return fail('permission', name, 'The permission lookup was not run.', 'Run the setup check again.');
}

const STORAGE_STEPS = { write: 'could not write a test record', read: 'could not read its test record back', mismatch: 'read back a different value than it wrote', delete: 'could not delete its test record' };

function storageRow(probe) {
  const name = 'App storage';
  if (probe?.ok === true) return ok('storage', name, 'Janus wrote a test record, read it back and deleted it.');
  const what = Object.hasOwn(STORAGE_STEPS, probe?.step) ? STORAGE_STEPS[probe.step] : 'could not use its storage';
  return fail('storage', name, `Janus ${what}. Policy changes, overrides and receipts need storage.`, 'Run the setup check again in a few minutes. If it keeps failing, check the Atlassian status page for Forge.');
}

const BLOCKING_NAMES = { freezeWindows: 'the change freezes', maxUnfinishedIssues: 'the unfinished-work limit' };

function policyRows(probe) {
  const name = 'Stored policy';
  const fingerprintName = 'Policy fingerprint';
  if (probe?.ok !== true) {
    return [
      fail('policy', name, 'The stored policy could not be read. Gates cannot run without it.', 'Run the setup check again in a few minutes. If it keeps failing, check the Atlassian status page for Forge.'),
      warn('policy-hash', fingerprintName, 'Not shown: the stored policy could not be read.', 'Fix the stored policy row first.'),
    ];
  }
  const blocking = Array.isArray(probe.blocking) ? probe.blocking : [];
  const defaulted = (Array.isArray(probe.invalid) ? probe.invalid : []).filter((key) => !blocking.includes(key));
  let row;
  if (blocking.length > 0) {
    const names = blocking.map((key) => (Object.hasOwn(BLOCKING_NAMES, key) ? BLOCKING_NAMES[key] : label(key)));
    row = fail('policy', name, `A stored value is not valid, so every gate is blocked: ${names.join(', ')}.`, 'Correct it on this page. The notice under the setup check says how.');
  } else if (defaulted.length > 0) {
    row = warn('policy', name, `Some stored values are not valid, so their defaults are used: ${defaulted.map(label).join(', ')}.`, 'Click Save policy on the Policy tab to replace them.');
  } else {
    row = ok('policy', name, 'The stored policy is valid.');
  }
  const hash = typeof probe.policyHash === 'string' && probe.policyHash !== '' ? probe.policyHash : null;
  const fingerprint = hash
    ? { ...ok('policy-hash', fingerprintName, `Policy in effect: ${shortHash(hash)}. A verdict made with this policy shows the same value in its footer.`), value: hash }
    : warn('policy-hash', fingerprintName, 'The policy fingerprint could not be computed.', 'Correct the stored policy, then run the setup check again.');
  return [row, fingerprint];
}

const mcpRow = () =>
  info(
    'mcp',
    'External MCP access',
    'Not checked: Janus cannot detect whether external MCP access is switched on for this site.',
    'To check it by hand, follow "Enable the MCP tools for external clients" in the README.',
  );

/**
 * The rows of the setup check, in the order the page shows them.
 *
 * `probes` is `{ jiraSearch, runbooks, incidents, permissionLookup, storage, policy }`, each
 * as its probe returned it. `policy` is the policy in effect, for the limits the rows quote.
 */
export function healthRows(probes, { policy, now }) {
  const p = probes || {};
  return [
    jiraRow(p.jiraSearch, policy),
    confluenceRow(p.runbooks),
    runbookRow(p.runbooks, policy, now),
    incidentRow(p.incidents, policy),
    permissionRow(p.permissionLookup),
    storageRow(p.storage),
    ...policyRows(p.policy),
    mcpRow(),
  ];
}

/**
 * `{ checked, attention, line }`. Rows that checked nothing are not counted. What a failed
 * source does to a gate is said only when a row failed, and in the policy's own terms: a
 * gate is blocked, or with "Block when a source cannot be read" off, it warns.
 */
export function healthSummary(rows, { policy } = {}) {
  const checked = (rows || []).filter((r) => r.status !== HEALTH.INFO);
  const attention = checked.filter((r) => r.status !== HEALTH.OK).length;
  const failed = checked.some((r) => r.status === HEALTH.FAIL);
  const needs = `${attention} of ${checked.length} checks ${attention === 1 ? 'needs' : 'need'} attention.`;
  return {
    checked: checked.length,
    attention,
    line: attention === 0 ? `All ${checked.length} checks passed.` : failed ? `${needs} A gate that uses a failed source ${gatesAre(policy)}.` : needs,
  };
}
