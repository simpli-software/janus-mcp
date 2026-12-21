// The body of a gate screen: verdict slab, scope, notices, override strip, rule cards,
// history, footer and the override form. The issue panel renders it; other screens can too.
//
// It decides nothing. Labels, ordering, counts and times come from policy/panel.js, and
// whether an override can be recorded comes from the engine result. The clock here re-words
// two times the engine returned. It asks for a new run in one case only: once, when an
// override's time runs out, because the verdict on screen would otherwise be out of date.

import React, { useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  DynamicTable,
  ErrorMessage,
  Heading,
  HelperMessage,
  Icon,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  LoadingButton,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  ProgressBar,
  RequiredAsterisk,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  TextArea,
  Textfield,
  Tooltip,
  User,
  xcss,
} from '@forge/react';
import {
  blockingRules,
  cardRules,
  changeLines,
  countdown,
  countsLine,
  defaultHours,
  displayText,
  evidenceLabel,
  hourOptions,
  notRecorded,
  overrideAction,
  overrideFormErrors,
  policyNotes,
  relativeTime,
  ruleKind,
  ruleLozenge,
  ruleName,
  scopeNotes,
  scopeText,
  shortHash,
  topReason,
  unverifiedText,
  utcLabel,
  utcTime,
  verdictView,
  viaLabel,
} from '../policy/panel.js';

const TICK_MS = 60 * 1000;
const EVIDENCE_SHOWN = 3;
const EVIDENCE_MAX = 50;
const HISTORY_ROWS = 5;

// One bold block per screen. Each bold background is paired with the text token made for it.
export const SLAB = {
  blocked: { bg: 'color.background.danger.bold', heading: 'color.text.inverse', text: 'color.text.inverse', icon: 'color.icon.inverse', bar: 'inverse', glyph: 'cross-circle' },
  warn: { bg: 'color.background.warning.bold', heading: 'color.text.warning.inverse', text: 'color.text.warning.inverse', icon: 'color.icon.warning.inverse', bar: 'default', glyph: 'warning' },
  clear: { bg: 'color.background.success.bold', heading: 'color.text.inverse', text: 'color.text.inverse', icon: 'color.icon.inverse', bar: 'inverse', glyph: 'check-circle' },
  overridden: { bg: 'color.background.discovery.bold', heading: 'color.text.inverse', text: 'color.text.inverse', icon: 'color.icon.inverse', bar: 'inverse', glyph: 'lock-unlocked' },
};
export const VERDICT_LOZENGE = { blocked: 'removed', warn: 'moved', clear: 'success', overridden: 'discovery' };

const slab = xcss({ padding: 'space.200', borderRadius: 'radius.medium' });
const cardBase = { padding: 'space.150', borderRadius: 'radius.small', borderStyle: 'solid', borderWidth: 'border.width' };
const strip = xcss({ ...cardBase, borderColor: 'color.border.discovery' });

// "Could not verify" is drawn apart from a failure: grey fill, one red edge, a question
// mark and a lozenge that is not bold. It says "we do not know", not "this is wrong".
const CARD = {
  blocked: { style: xcss({ ...cardBase, borderColor: 'color.border.danger' }), bg: 'color.background.danger', glyph: 'cross-circle', icon: 'color.icon.danger', lozenge: 'removed', bold: true },
  unverified: {
    style: xcss({ ...cardBase, borderColor: 'color.border', borderInlineStartColor: 'color.border.danger', borderInlineStartWidth: 'border.width.selected' }),
    bg: 'color.background.neutral',
    glyph: 'question-circle',
    icon: 'color.icon.danger',
    lozenge: 'removed',
    bold: false,
  },
  warn: { style: xcss({ ...cardBase, borderColor: 'color.border.warning' }), bg: 'color.background.warning', glyph: 'warning', icon: 'color.icon.warning', lozenge: 'moved', bold: true },
  pass: { style: xcss({ ...cardBase, borderColor: 'color.border' }), bg: undefined, glyph: 'check-circle', icon: 'color.icon.success', lozenge: 'success', bold: false },
  off: { style: xcss({ ...cardBase, borderColor: 'color.border' }), bg: undefined, glyph: 'info', icon: 'color.icon.subtle', lozenge: 'default', bold: false },
};

const CHANGE_ICON = {
  scope: { glyph: 'info', color: 'color.icon.subtle' },
  verdict: { glyph: 'arrow-right', color: 'color.icon' },
  override: { glyph: 'lock-unlocked', color: 'color.icon.discovery' },
  added: { glyph: 'add', color: 'color.icon.danger' },
  removed: { glyph: 'check-circle', color: 'color.icon.success' },
  rule: { glyph: 'warning', color: 'color.icon.warning' },
  policy: { glyph: 'info', color: 'color.icon.subtle' },
};

const Subtle = ({ children }) => (
  <Text size="small" color="color.text.subtle">
    {children}
  </Text>
);

// ---------------------------------------------------------------------------
// Verdict slab
// ---------------------------------------------------------------------------
// `headingLevel` is `h2` on the issue panel. A screen that puts the slab under a heading of
// its own passes `h3`.
export function VerdictSlab({ gate, now, headingLevel = 'h2' }) {
  const view = verdictView({ verdict: gate.verdict, overridden: Boolean(gate.override) });
  const tok = SLAB[view.key];
  return (
    <Box xcss={slab} backgroundColor={tok.bg}>
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap space="space.100">
          <Inline space="space.100" alignBlock="center">
            <Icon glyph={tok.glyph} label={view.title} color={tok.icon} />
            <Heading size="large" as={headingLevel} color={tok.heading}>
              {view.title}
            </Heading>
          </Inline>
          <Inline space="space.050" alignBlock="baseline">
            <Heading size="large" as="span" color={tok.heading}>
              {gate.score}
            </Heading>
            <Text color={tok.text}>/100</Text>
          </Inline>
        </Inline>
        <Text color={tok.text}>{countsLine(gate)}</Text>
        <Text weight="medium" color={tok.text} maxLines={2}>
          {topReason(gate, now)}
        </Text>
        <ProgressBar value={Math.max(0, Math.min(1, gate.score / 100))} appearance={tok.bar} ariaLabel={`Score ${gate.score} out of 100`} />
      </Stack>
    </Box>
  );
}

function LoadingSlab({ headingLevel = 'h2' }) {
  return (
    <Box xcss={slab} backgroundColor="color.background.neutral">
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="medium" label="Checking release gate" />
          <Heading size="large" as={headingLevel}>
            Checking
          </Heading>
        </Inline>
        <Text color="color.text.subtle">Reading Jira issues, incidents and Confluence.</Text>
        <ProgressBar isIndeterminate ariaLabel="Checking release gate" />
      </Stack>
    </Box>
  );
}

// A gate that could not run is shown as blocked: no answer is not a pass.
export function ErrorSlab({ error, headingLevel = 'h2' }) {
  const tok = SLAB.blocked;
  return (
    <Box xcss={slab} backgroundColor={tok.bg}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center">
          <Icon glyph={tok.glyph} label="BLOCKED" color={tok.icon} />
          <Heading size="large" as={headingLevel} color={tok.heading}>
            BLOCKED
          </Heading>
        </Inline>
        <Text color={tok.text}>The gate could not run</Text>
        <Text weight="medium" color={tok.text}>
          {error}
        </Text>
      </Stack>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Scope and notices
// ---------------------------------------------------------------------------
// What was checked, so nobody has to guess which release or service the verdict is about.
function ScopeLine({ scope }) {
  const text = scopeText(scope);
  if (!text) return null;
  return (
    <Stack space="space.050">
      <Subtle>{text.line}</Subtle>
      {text.wide && <Subtle>Add a fix version, or a label such as service:payments, to narrow the check.</Subtle>}
    </Stack>
  );
}

function Notices({ gate }) {
  const scope = scopeNotes(gate);
  const policy = policyNotes(gate);
  return (
    <>
      {scope.length > 0 && (
        <SectionMessage appearance="information" title="Scope note">
          {scope.map((message) => (
            <Text key={message}>{message}</Text>
          ))}
        </SectionMessage>
      )}
      {policy.length > 0 && (
        <SectionMessage appearance="warning" title="Policy has invalid values">
          {policy.map((message) => (
            <Text key={message}>{message} An admin can fix this on the Janus policy page.</Text>
          ))}
        </SectionMessage>
      )}
      {gate.issueTextRedacted === true && (
        <SectionMessage appearance="information">
          <Text>Some evidence is in issues you cannot open. Those show the issue key only.</Text>
        </SectionMessage>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Override strip
// ---------------------------------------------------------------------------
function OverrideStrip({ gate, now }) {
  const o = gate.override;
  const left = countdown(o, now);
  const raw = verdictView({ verdict: gate.rawVerdict });
  return (
    <Box xcss={strip} backgroundColor="color.background.discovery">
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap space="space.100">
          <Inline space="space.075" alignBlock="center">
            <Icon glyph="clock" label="" color="color.icon.discovery" />
            <Text weight="semibold">{left.label}</Text>
          </Inline>
          <Tooltip content={`Ends ${utcLabel(o.expiresAt)}`}>
            <Text size="small">{utcLabel(o.expiresAt)}</Text>
          </Tooltip>
        </Inline>
        {left.fraction !== null && <ProgressBar value={left.fraction} ariaLabel="Override time remaining" />}
        {o.reason === null ? (
          <Text>Approved by {o.approver}. Audited override on file.</Text>
        ) : (
          <>
            <Inline space="space.050" alignBlock="center" shouldWrap>
              <Text>Approved by {o.approver}. Recorded by</Text>
              {o.recordedBy ? <User accountId={o.recordedBy} /> : <Text>unknown</Text>}
            </Inline>
            <Text>Reason: {o.reason}</Text>
          </>
        )}
        <Inline space="space.075" alignBlock="center">
          <Subtle>Without the override:</Subtle>
          <Lozenge appearance={VERDICT_LOZENGE[raw.key]} isBold>
            {raw.lozenge}
          </Lozenge>
        </Inline>
        <Subtle>Covers only the failures listed under Checks. Anything new that fails blocks the gate again.</Subtle>
      </Stack>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Rule cards
// ---------------------------------------------------------------------------
function EvidenceList({ items }) {
  const [open, setOpen] = useState(false);
  const all = (items || []).slice(0, EVIDENCE_MAX);
  if (all.length === 0) return null;
  const shown = open ? all : all.slice(0, EVIDENCE_SHOWN);
  const more = all.length - EVIDENCE_SHOWN;
  return (
    <Stack space="space.050">
      {shown.map((e) =>
        e.url ? (
          <Link key={`${e.kind}-${e.id}`} href={e.url} openNewTab>
            {evidenceLabel(e)}
          </Link>
        ) : (
          <Text key={`${e.kind}-${e.id}`}>{evidenceLabel(e)}</Text>
        ),
      )}
      {more > 0 && (
        <Inline>
          <Button appearance="subtle" spacing="compact" onClick={() => setOpen(!open)}>
            {open ? 'Show fewer' : `Show ${more} more`}
          </Button>
        </Inline>
      )}
    </Stack>
  );
}

function RuleCard({ rule, coveredUntil }) {
  const kind = ruleKind(rule);
  const look = CARD[kind];
  const unverified = kind === 'unverified' ? unverifiedText(rule) : null;
  return (
    <Box xcss={look.style} backgroundColor={look.bg}>
      <Stack space="space.075">
        <Inline spread="space-between" alignBlock="center" shouldWrap space="space.100">
          <Inline space="space.075" alignBlock="center">
            {/* The lozenge says the status in words, so the icon is decoration only. */}
            <Icon glyph={look.glyph} label="" color={look.icon} />
            <Heading size="xsmall" as="h3">
              {ruleName(rule.rule)}
            </Heading>
          </Inline>
          <Lozenge appearance={look.lozenge} isBold={look.bold}>
            {ruleLozenge(rule)}
          </Lozenge>
        </Inline>
        <Text>{unverified ? unverified.body : displayText(rule.message)}</Text>
        {unverified && unverified.error && <Subtle>{unverified.error}</Subtle>}
        <EvidenceList items={rule.evidence} />
        {kind === 'blocked' && coveredUntil && <Subtle>Covered by the override until {coveredUntil}.</Subtle>}
      </Stack>
    </Box>
  );
}

function RuleList({ gate }) {
  const coveredUntil = gate.override ? utcLabel(gate.override.expiresAt) : null;
  return (
    <Stack space="space.100">
      {cardRules(gate).map((rule) => (
        <RuleCard key={rule.rule} rule={rule} coveredUntil={coveredUntil} />
      ))}
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------
function ChangeList({ history, now }) {
  const { runs, changes } = history;
  if (runs.length === 0) return <Text>No recorded state yet. It is recorded on the next run.</Text>;
  if (runs.length === 1) return <Text>This is the first recorded state for this gate. Changes show here when the verdict or its evidence changes.</Text>;
  const lines = changeLines(changes);
  if (lines.length === 0) return <Text>Nothing differs from the state recorded {relativeTime(runs[1].at, now)}.</Text>;
  return (
    <Stack space="space.075">
      <Subtle>
        Compared with the state recorded {relativeTime(runs[1].at, now)} ({utcLabel(runs[1].at)}).
      </Subtle>
      {lines.map((line) => (
        <Inline key={line.text} space="space.075" alignBlock="center">
          {CHANGE_ICON[line.kind] && <Icon glyph={CHANGE_ICON[line.kind].glyph} label="" color={CHANGE_ICON[line.kind].color} size="small" />}
          <Text>{line.text}</Text>
        </Inline>
      ))}
    </Stack>
  );
}

function GateHistory({ history, now }) {
  if (!history || history.status === 'loading') return <Spinner size="small" label="Loading gate history" />;
  if (history.status === 'forbidden') {
    return (
      <SectionMessage appearance="warning" title="You cannot see this history">
        <Text>Janus shows gate history to people who can see this issue.</Text>
      </SectionMessage>
    );
  }
  if (history.status !== 'ready') {
    return (
      <SectionMessage appearance="warning">
        <Text>History could not be loaded. The verdict above is current.</Text>
      </SectionMessage>
    );
  }
  const { runs, kept } = history.data;
  const rows = runs.map((run) => {
    const view = verdictView({ verdict: run.verdict, overridden: run.overridden });
    return {
      key: run.receipt,
      cells: [
        {
          key: 'at',
          content: (
            <Stack space="space.0">
              <Text>{relativeTime(run.at, now)}</Text>
              <Subtle>{utcLabel(run.at)}</Subtle>
              <Subtle>{viaLabel(run.via)}</Subtle>
            </Stack>
          ),
        },
        {
          key: 'verdict',
          content: (
            <Lozenge appearance={VERDICT_LOZENGE[view.key]} isBold>
              {view.lozenge}
            </Lozenge>
          ),
        },
        { key: 'score', content: <Text>{run.score}</Text> },
        {
          key: 'receipt',
          content: (
            <Tooltip content={run.receipt}>
              <Text size="small">{shortHash(run.receipt)}</Text>
            </Tooltip>
          ),
        },
      ],
    };
  });
  return (
    <Stack space="space.150">
      <Heading size="xsmall" as="h3">
        What changed
      </Heading>
      <ChangeList history={history.data} now={now} />
      <Heading size="xsmall" as="h3">
        State changes
      </Heading>
      <Subtle>A row is added only when the verdict or its evidence changes. The newest {kept} are kept.</Subtle>
      <DynamicTable
        caption="Gate state changes, newest first"
        head={{
          cells: [
            { key: 'at', content: 'First seen' },
            { key: 'verdict', content: 'Verdict' },
            { key: 'score', content: 'Score' },
            { key: 'receipt', content: 'Receipt' },
          ],
        }}
        rows={rows}
        rowsPerPage={HISTORY_ROWS}
        emptyView={<Text>No recorded states yet.</Text>}
      />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// Footer and receipt
// ---------------------------------------------------------------------------
const RECEIPT_HELP =
  'Fingerprint of the stored gate record: this verdict, its evidence and the policy. It stays the same until something changes. Paste it into a change ticket to show which check was run.';

function Receipt({ gate, now, receiptNote }) {
  if (notRecorded(gate)) {
    return <Subtle>{receiptNote || 'No receipt: this run was not recorded. The verdict is not affected.'}</Subtle>;
  }
  return (
    <Stack space="space.050">
      <Inline space="space.075" alignBlock="center" shouldWrap>
        <Label labelFor="sf-receipt">Verdict receipt</Label>
        <Tooltip content={RECEIPT_HELP}>
          <Icon glyph="question-circle" label="What is a verdict receipt?" size="small" />
        </Tooltip>
      </Inline>
      <Textfield id="sf-receipt" value={gate.receipt} isReadOnly isCompact isMonospaced />
      <Tooltip content={`${utcLabel(gate.stateSince)}. Policy fingerprint ${gate.policyHash || 'not available'}.`}>
        <Subtle>
          This state since {relativeTime(gate.stateSince, now)}. Policy {shortHash(gate.policyHash) || 'not available'}.
        </Subtle>
      </Tooltip>
    </Stack>
  );
}

function PanelFooter({ gate, running, onRun, onOpenOverride, canRecord, now, overrideNote, receiptNote }) {
  const action = overrideAction(gate);
  // A screen that can never record an override says why in its own words.
  const note = overrideNote === undefined ? action.note : overrideNote;
  const ended = Boolean(gate.override) && countdown(gate.override, now).ended;
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        {onRun && (
          <LoadingButton appearance={ended ? 'primary' : 'default'} onClick={onRun} isLoading={running}>
            Re-run gate
          </LoadingButton>
        )}
        {/* The engine decides whether an override can be recorded; the screen only reads it. */}
        {canRecord && gate.canOverride === true && action.show && (
          <Button appearance="warning" onClick={onOpenOverride}>
            Record override
          </Button>
        )}
      </Inline>
      {running && <Subtle>Checking again.</Subtle>}
      {note && <Subtle>{note}</Subtle>}
      <Subtle>
        Checked {relativeTime(gate.evaluatedAt, now)} ({utcTime(gate.evaluatedAt)}). Fixed rules, no AI in the verdict.
      </Subtle>
      <Receipt gate={gate} now={now} receiptNote={receiptNote} />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// Override form
// ---------------------------------------------------------------------------
function OverrideModal({ gate, onSubmit, onClose }) {
  const options = hourOptions(gate.policy.maxOverrideHours);
  const [approver, setApprover] = useState('');
  const [reason, setReason] = useState('');
  const [hours, setHours] = useState(defaultHours(gate.policy.maxOverrideHours));
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState(null);
  // The latest typed values. UI Kit hands a button the handler from an earlier render, so
  // the click must read what was typed from here, not from the state that handler closed over.
  const typed = useRef({ approver: '', reason: '', hours: defaultHours(gate.policy.maxOverrideHours) });

  // A field's message goes as soon as its own value is good, without waiting for the next submit.
  const edit = (field, value) => {
    typed.current = { ...typed.current, [field]: value };
    const found = overrideFormErrors(typed.current);
    setErrors((shown) => Object.fromEntries(Object.entries(shown).filter(([key]) => found[key])));
  };

  const submit = async () => {
    const now = typed.current;
    const found = overrideFormErrors({ approver: now.approver, reason: now.reason });
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setSaving(true);
    setServerError(null);
    const res = await onSubmit({ approver: now.approver, reason: now.reason, expiresHours: now.hours });
    setSaving(false);
    if (!res.ok) setServerError(res.error);
  };

  return (
    <Modal onClose={onClose} width="small">
      <ModalHeader>
        <ModalTitle appearance="warning">Record an audited override</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.150">
          <Text>This lets {gate.scope?.issueKey || gate.target} ship while these failures stay open:</Text>
          <List type="unordered">
            {blockingRules(gate).map((r) => (
              <ListItem key={r.rule}>
                {ruleName(r.rule)}: {displayText(r.message)}
              </ListItem>
            ))}
          </List>
          <Subtle>Anything new that fails ends the override. An audit comment is posted on this issue.</Subtle>
          <Stack space="space.050">
            <Label labelFor="sf-approver">
              Approved by
              <RequiredAsterisk />
            </Label>
            <Textfield id="sf-approver" value={approver} isInvalid={Boolean(errors.approver)} maxLength={128} onChange={(e) => (setApprover(e.target.value), edit('approver', e.target.value))} />
            {errors.approver && <ErrorMessage>{errors.approver}</ErrorMessage>}
            <HelperMessage>The person who accepted the risk.</HelperMessage>
          </Stack>
          <Stack space="space.050">
            <Label labelFor="sf-hours">
              Ends after
              <RequiredAsterisk />
            </Label>
            <Select inputId="sf-hours" options={options} value={options.find((o) => o.value === hours)} onChange={(o) => (setHours(o.value), edit('hours', o.value))} />
            <HelperMessage>Longest allowed: {gate.policy.maxOverrideHours} hours.</HelperMessage>
          </Stack>
          <Stack space="space.050">
            <Label labelFor="sf-reason">
              Reason
              <RequiredAsterisk />
            </Label>
            <TextArea id="sf-reason" value={reason} isInvalid={Boolean(errors.reason)} maxLength={1000} onChange={(e) => (setReason(e.target.value), edit('reason', e.target.value))} />
            {errors.reason && <ErrorMessage>{errors.reason}</ErrorMessage>}
            <HelperMessage>At least 10 characters. Shown in the audit comment.</HelperMessage>
          </Stack>
          {serverError && (
            <SectionMessage appearance="error" title="Override not recorded">
              <Text>{serverError}</Text>
            </SectionMessage>
          )}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>
          Cancel
        </Button>
        <LoadingButton appearance="warning" onClick={submit} isLoading={saving}>
          Record override
        </LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// The whole body
// ---------------------------------------------------------------------------
/**
 * `gate` is a result as a resolver returns it, or null while the first run is in flight.
 * `error` is the message when the gate could not run; `errorCode` is `FORBIDDEN` when the
 * viewer may not see it. `history` is `{ status, data }`, or left out for a screen with no
 * history tab. `onRun` and `onRecordOverride` are optional: without them the screen is
 * read-only. `onRecordOverride(form)` resolves to `{ ok, error }`.
 *
 * `headingLevel` is the level of the verdict heading (`h2` unless the screen has a heading
 * above it). `overrideNote` replaces the line that explains a missing override button, for a
 * screen that never offers one; null shows no line. `receiptNote` replaces the line shown
 * when a run has no receipt.
 */
export function GateDetail({ gate, error, errorCode, running = false, history, onRun, onRecordOverride, headingLevel = 'h2', overrideNote, receiptNote }) {
  const [now, setNow] = useState(() => Date.now());
  const [overrideOpen, setOverrideOpen] = useState(false);

  // Display only: once a minute the relative times and the countdown are worded again.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    setNow(Date.now());
  }, [gate]);

  // When an override's time runs out with the screen open, the verdict on it is no longer
  // true. The gate is asked again, once for that override, and the engine decides what the
  // screen says next. This is the only run the clock ever starts; a tick never starts another.
  const endedOverride = useRef(null);
  const overrideEnd = gate && gate.override ? gate.override.expiresAt : null;
  const overrideEnded = overrideEnd !== null && countdown(gate.override, now).ended;
  useEffect(() => {
    if (!overrideEnded || !onRun || endedOverride.current === overrideEnd) return;
    endedOverride.current = overrideEnd;
    onRun();
  }, [overrideEnded, overrideEnd, onRun]);

  if (errorCode === 'FORBIDDEN') {
    return (
      <SectionMessage appearance="warning" title="You cannot see this gate">
        <Text>Janus shows the gate to people who can browse this issue's project.</Text>
      </SectionMessage>
    );
  }
  if (!gate && !error) return <LoadingSlab headingLevel={headingLevel} />;
  if (error) {
    return (
      <Stack space="space.150">
        <ErrorSlab error={error} headingLevel={headingLevel} />
        {onRun && (
          <Inline>
            <LoadingButton appearance="primary" onClick={onRun} isLoading={running}>
              Re-run gate
            </LoadingButton>
          </Inline>
        )}
      </Stack>
    );
  }

  const submitOverride = async (form) => {
    const res = await onRecordOverride(form);
    if (res.ok) setOverrideOpen(false);
    return res;
  };

  return (
    <Stack space="space.150">
      <VerdictSlab gate={gate} now={now} headingLevel={headingLevel} />
      <ScopeLine scope={gate.scope} />
      <Notices gate={gate} />
      {gate.override && <OverrideStrip gate={gate} now={now} />}
      {history === undefined ? (
        <RuleList gate={gate} />
      ) : (
        <Tabs id="sf-gate-tabs">
          <TabList>
            <Tab>Checks</Tab>
            <Tab>History</Tab>
          </TabList>
          <TabPanel>
            <Box paddingBlockStart="space.150">
              <RuleList gate={gate} />
            </Box>
          </TabPanel>
          <TabPanel>
            <Box paddingBlockStart="space.150">
              <GateHistory history={history} now={now} />
            </Box>
          </TabPanel>
        </Tabs>
      )}
      <PanelFooter
        gate={gate}
        running={running}
        onRun={onRun}
        onOpenOverride={() => setOverrideOpen(true)}
        canRecord={typeof onRecordOverride === 'function'}
        now={now}
        overrideNote={overrideNote}
        receiptNote={receiptNote}
      />
      <ModalTransition>{overrideOpen && <OverrideModal gate={gate} onSubmit={submitOverride} onClose={() => setOverrideOpen(false)} />}</ModalTransition>
    </Stack>
  );
}
