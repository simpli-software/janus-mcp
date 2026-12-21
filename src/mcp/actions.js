// Rovo MCP action handlers (exposed by the `rovo:mcp` module `janus-mcp`).
//
// The verdict is read with api.asApp(), so it is complete and identical for every caller.
// Who may ask is not: the caller is checked as themselves (api.asUser()), which for an
// external MCP client such as Claude Code needs the user to have authorised the app. Without
// that the caller is refused with a message saying so, or served by the app-side lookup.
//
// The app can see more than the caller, so each handler checks the caller itself:
//  - The caller is identified only from the platform's invocation context, never from the
//    payload. An unidentified caller is refused.
//  - evaluate: the caller must be able to see the gated issue, or have Browse Projects on the
//    gated project. Issue summaries are returned only for issues the caller can see
//    (policy/redact.js).
//  - override: the tool the gated agent could reach is held to a higher bar than the Jira
//    panel. The caller must have Administer Projects, and policy can turn it off.

import api from '@forge/api';
import { normalizePolicy } from '../policy/defaults.js';
import { ENGINE_VERSION } from '../policy/engine.js';
import { parseGateInput } from '../policy/inputs.js';
import { safePolicyHash } from '../lib/history.js';
import { shortHash } from '../policy/panel.js';
import { redactForCaller, evidenceIssueKeys } from '../policy/redact.js';
import { runGate, recordOverride } from '../lib/gate.js';
import { loadStoredPolicy, loadPolicyHistory } from '../lib/store.js';
import { accountHasPermission, viewerHasPermission, viewerCanBrowseProject, viewerSeesIssue } from '../lib/sources.js';

const KNOWN_CODES = new Set(['INVALID_INPUT', 'INVALID_OVERRIDE', 'FORBIDDEN']);
const MAX_VISIBILITY_CHECKS = 10;
// The Rovo agent and external MCP clients call the same action handlers, and the invocation
// carries nothing that reliably tells them apart, so both are recorded as `mcp`.
const VIA = 'mcp';

// Forge passes the invoking user in the second argument. The principal form is documented on
// the function-arguments page; the top-level accountId form is not confirmed there.
// Payload fields are caller input and are never trusted for identity.
const callerAccountId = (context) => {
  const id = context?.principal?.accountId ?? context?.accountId;
  return typeof id === 'string' && id.trim() !== '' ? id : null;
};

// An agent that cannot read a verdict must treat the gate as closed, so errors carry BLOCK.
const fail = (e, withVerdict = true) => ({
  error: KNOWN_CODES.has(e.code) ? e.code : 'GATE_ERROR',
  message: KNOWN_CODES.has(e.code) ? e.message : 'Janus could not complete the request.',
  ...(withVerdict ? { verdict: 'BLOCK' } : {}),
});

const forbidden = (message, withVerdict = true) => ({ error: 'FORBIDDEN', message, ...(withVerdict ? { verdict: 'BLOCK' } : {}) });

const CONSENT_MESSAGE =
  'Janus could not check your access as you. Authorise the Janus app for your Atlassian account (Connected apps), then try again.';

// Forge signals a user who has not authorised the app with NeedsAuthenticationError (name
// NEEDS_AUTHENTICATION_ERR, status 401). Atlassian does not document the exact error a remote
// MCP call raises, so any 401 from the as-user call is treated the same way.
const needsConsent = (e) => e?.name === 'NEEDS_AUTHENTICATION_ERR' || e?.status === 401;

// Can the caller do this? Asked as the calling user first, which needs no admin right for the
// app. Whether an issue is visible (bulkfetch applies Browse Projects and issue security) is
// final: a clear no is a no. Any other no, or an error, falls through to the app-side lookup,
// which may admit the caller to the verdict but never counts as seeing the issue (`note.seen`).
// `note.consent` is set when the as-user call failed because the user has not authorised the app.
// `note.seen` is set when the as-user call itself confirmed the issue is visible.
const can = async (reader, accountId, permission, where, note = {}) => {
  try {
    const user = api.asUser();
    if (permission === 'BROWSE_PROJECTS' && where.issueKey) {
      note.seen = await viewerSeesIssue(user, where.issueKey);
      return note.seen;
    }
    if (permission === 'BROWSE_PROJECTS') {
      if (await viewerCanBrowseProject(user, where.projectKey)) return true;
    } else if (where.issueKey && (await viewerHasPermission(user, permission, where.issueKey))) return true;
  } catch (e) {
    note.consent = needsConsent(e);
  }
  try {
    return (await accountHasPermission(reader, accountId, permission, where)) === true;
  } catch {
    return false; // could not check: not allowed
  }
};

// Evidence summaries need the caller's own confirmation: an error is a no, with no fallback to
// the app-side lookup, whose project-level answer is looser than "can see this issue".
const seesAsUser = async (issueKey) => {
  try {
    return (await viewerSeesIssue(api.asUser(), issueKey)) === true;
  } catch {
    return false;
  }
};

export async function evaluateReleaseGate(payload = {}, context) {
  try {
    const { projectKey, issueKey } = parseGateInput(payload);
    const accountId = callerAccountId(context);
    if (!accountId) return forbidden('Janus needs an identified Atlassian user.');

    const reader = api.asApp();
    const where = issueKey ? { issueKey } : { projectKey };
    const note = {};
    if (!(await can(reader, accountId, 'BROWSE_PROJECTS', where, note))) {
      return forbidden(note.consent ? CONSENT_MESSAGE : `Your access to ${issueKey || projectKey} could not be confirmed.`);
    }

    const result = await runGate(payload, { reader, via: VIA });
    const keys = evidenceIssueKeys(result).slice(0, MAX_VISIBILITY_CHECKS);
    const seen = await Promise.all(keys.map(seesAsUser));
    const r = redactForCaller(result, {
      visibleIds: new Set(keys.filter((_, i) => seen[i])),
      targetVisible: note.seen === true, // the caller's own check confirmed the gated issue (the override reason and recorder are released only then)
    });

    return {
      verdict: r.verdict,
      verdictLabel: r.verdictLabel,
      rawVerdict: r.rawVerdict,
      score: r.score,
      failedRules: r.failedRules,
      warnings: r.warnings,
      evidenceLinks: r.evidenceLinks,
      override: r.override,
      rules: r.rules.map(({ rule, status, code, message }) => ({ rule, status, code, message })),
      target: r.target,
      scope: r.scope,
      evaluatedAt: r.evaluatedAt,
      evidenceRedacted: r.evidenceRedacted,
      // The receipt is the fingerprint of the stored run with this state, or null when the
      // run could not be recorded (a HISTORY warning says so). `stateSince` is when that
      // state was first recorded. `policyHash` identifies the policy the verdict used, and
      // `policyHashShort` is the part of it the panel and the policy page show, so a person and
      // an agent can check they used the same policy. Both come from the one function
      // (safePolicyHash) that the panel and the policy page use.
      receipt: r.receipt,
      stateSince: r.stateSince,
      policyHash: r.policyHash,
      policyHashShort: shortHash(r.policyHash),
    };
  } catch (e) {
    if (!KNOWN_CODES.has(e.code)) console.error('evaluate-release-gate failed', e.name);
    return fail(e);
  }
}

// The policy is not secret: it says how the gate decides, and every caller is entitled to
// know why a release blocks. Only the change history (who changed it) is admin-only.
export async function getPolicyRules() {
  try {
    const { policy, invalid, blocking } = normalizePolicy(await loadStoredPolicy());
    const lastChange = (await loadPolicyHistory())[0];
    const policyHash = safePolicyHash(policy);
    return {
      policy,
      // The fingerprint of this policy: the same value `evaluate-release-gate` returns as
      // `policyHash`, and the same one the policy page shows in short form.
      policyHash,
      policyHashShort: shortHash(policyHash),
      invalidStoredKeys: invalid,
      // Invalid stored keys with no safe default: their rule blocks until an admin fixes them.
      blockingStoredKeys: blocking,
      policyLastChangedAt: lastChange ? lastChange.at : null,
      engine: 'deterministic',
      version: ENGINE_VERSION,
    };
  } catch (e) {
    console.error('get-policy-rules failed', e.name);
    return { error: 'GATE_ERROR', message: 'Could not read policy.' };
  }
}

export async function recordGateOverride(payload = {}, context) {
  try {
    const accountId = callerAccountId(context);
    if (!accountId) return forbidden('Overrides need an identified Atlassian user.', false);

    const { policy } = normalizePolicy(await loadStoredPolicy());
    if (!policy.allowMcpOverrides) {
      return forbidden('Overrides through MCP are turned off by policy. Use the Janus panel on the Jira issue.', false);
    }

    const reader = api.asApp();
    const o = await recordOverride(payload, {
      reader,
      writer: reader,
      recordedBy: accountId,
      via: VIA,
      canEdit: async (issueKey) => {
        const note = {};
        const ok = await can(reader, accountId, 'ADMINISTER_PROJECTS', { issueKey }, note);
        if (!ok && note.consent) throw Object.assign(new Error(CONSENT_MESSAGE), { code: 'FORBIDDEN' });
        return ok;
      },
    });
    return {
      recorded: true,
      overrideId: o.id,
      issueKey: o.target,
      approver: o.approver,
      recordedBy: accountId,
      expiresAt: o.expiresAt,
      covers: o.covers,
      message: `Override recorded on ${o.target} until ${o.expiresAt}. An audit comment was posted. It covers only the current failures.`,
    };
  } catch (e) {
    if (!KNOWN_CODES.has(e.code)) console.error('record-gate-override failed', e.name);
    return fail(e, false);
  }
}
