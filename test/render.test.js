// Renders the issue panel offline. UI Kit itself needs the Forge bridge, so its components
// are replaced by plain host elements with the same names, and the panel's own code runs for
// real: every state is rendered, buttons are clicked and the clock is moved.
//
// This proves the panel's logic and wiring. It cannot prove how Jira draws a component.
import { test, describe, mock, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { evaluateGate } from '../src/policy/engine.js';
import { redactForCaller } from '../src/policy/redact.js';
import { describeRun, diffRuns } from '../src/policy/receipt.js';
import { V1_SITUATIONS } from './fixtures/v1-situations.js';

const require = createRequire(import.meta.url);
// The Forge CLI's own TypeScript turns the JSX into plain modules, as its bundler does.
const ts = createRequire(require.resolve('@forge/cli/package.json'))('typescript');
const React = require('react');
const TestRenderer = require('react-test-renderer');
const { act } = TestRenderer;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const url = (path) => pathToFileURL(path).href;
const src = (path) => new URL(`../src/${path}`, import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'janus-render-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function build(name, source, imports) {
  let code = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [from, to] of Object.entries(imports)) {
    assert.ok(code.includes(`'${from}'`), `${name} imports ${from}`);
    code = code.replaceAll(`'${from}'`, `'${to}'`);
  }
  const file = join(dir, name);
  writeFileSync(file, code);
  return url(file);
}

// Each UI Kit component becomes a host element named after it. A table renders its cells
// and its empty view, so what sits inside them runs too.
const detailSource = readFileSync(src('frontend/gate-detail.jsx'), 'utf8');
const componentNames = /import \{([^}]+)\} from '@forge\/react';/.exec(detailSource)[1].split(',').map((s) => s.trim()).filter((n) => n && n !== 'xcss');
const reactUrl = url(require.resolve('react'));
const uiKit = build(
  'ui-kit.mjs',
  `import React from 'react';
${componentNames.filter((n) => n !== 'DynamicTable').map((n) => `export const ${n} = '${n}';`).join('\n')}
export const xcss = (style) => style;
export const DynamicTable = ({ caption, head, rows, emptyView }) =>
  React.createElement('DynamicTable', { caption },
    React.createElement('TableHead', null, head.cells.map((c) => React.createElement('HeadCell', { key: c.key }, c.content))),
    rows.length === 0 ? emptyView : rows.map((r) => React.createElement('Row', { key: r.key }, r.cells.map((c) => React.createElement('Cell', { key: c.key }, c.content)))));
const ForgeReconciler = { render: (element) => { globalThis.__janusRoot = element; } };
export default ForgeReconciler;
`,
  { react: reactUrl },
);
const bridge = build(
  'bridge.mjs',
  `export const invoke = (name, payload) => globalThis.__janusInvoke(name, payload);
export const showFlag = (options) => globalThis.__janusFlag(options);
`,
  {},
);
const panelUrl = url(src('policy/panel.js').pathname);
const detailUrl = build('gate-detail.mjs', detailSource, { react: reactUrl, '@forge/react': uiKit, '../policy/panel.js': panelUrl });
const entryUrl = build('index.mjs', readFileSync(src('frontend/index.jsx'), 'utf8'), {
  react: reactUrl,
  '@forge/react': uiKit,
  '@forge/bridge': bridge,
  './gate-detail.jsx': detailUrl,
  '../policy/panel.js': panelUrl,
});
const { GateDetail } = await import(detailUrl);

// ---------------------------------------------------------------------------
// Reading a rendered tree
// ---------------------------------------------------------------------------
// The text a person would read, in order: an element's own text-bearing properties, then its
// children. Pieces of one sentence are joined as written; separate elements get a space.
const TEXT_PROPS = ['title', 'label', 'content', 'ariaLabel', 'value', 'caption', 'accountId'];
function textOfInstance(n) {
  if (typeof n === 'string') return n;
  const own = TEXT_PROPS.map((p) => n.props?.[p]).filter((v) => typeof v === 'string' && v !== '');
  const inner = n.children.map((c) => (typeof c === 'string' ? c : ` ${textOfInstance(c)} `)).join('');
  return [...own, inner].join(' ').replace(/\s+/g, ' ').trim();
}
const text = (r) => textOfInstance(r.root);
const all = (r, type) => r.root.findAll((n) => n.type === type);
const button = (r, label) => r.root.findAll((n) => (n.type === 'Button' || n.type === 'LoadingButton') && textOfInstance(n) === label);
const headings = (r, as) => all(r, 'Heading').filter((h) => h.props.as === as).map(textOfInstance);
// Every screen a test mounts is unmounted after it, so no timer or state outlives its test.
const mounted = [];
const mountElement = async (element) => {
  let r;
  await act(async () => {
    r = TestRenderer.create(element);
  });
  mounted.push(r);
  return r;
};
const render = (props) => mountElement(React.createElement(GateDetail, props));
const click = (node) => act(async () => node.props.onClick());

// ---------------------------------------------------------------------------
// Results to render
// ---------------------------------------------------------------------------
const T0 = Date.parse('2026-12-10T12:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
const SCOPE = { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: 'v2.4.0', serviceName: 'payments' };
const blocker = (n) => ({ key: `SHIP-${n}`, summary: `Blocker ${n}`, priority: 'Highest', labels: [], fixVersions: [], statusCategory: 'new', url: `https://x/browse/SHIP-${n}` });
const DOC = { id: '9001', title: 'Payments rollback runbook', lastUpdated: at(-60 * 48), url: 'https://x/wiki/9001' };
const STALE = { ...DOC, lastUpdated: at(-60 * 24 * 45) };
const OVERRIDE = { id: 'o-1', target: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved hotfix', recordedBy: 'acc-ana', createdAt: at(-60), expiresAt: at(180), covers: [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }] };
const engineInput = (over = {}) => ({ target: 'SHIP-1', serviceName: 'payments', releaseTag: 'v2.4.0', gatedIssueKey: 'SHIP-1', now: at(0), issues: [], incidents: [], docs: [DOC], overrides: [], sources: {}, ...over });
// A result as the panel resolver returns it: redacted for a viewer who can see everything.
function gate(over = {}, extra = {}) {
  const result = evaluateGate(engineInput(over));
  const keys = result.rules.flatMap((r) => r.evidence.filter((e) => e.kind === 'issue').map((e) => e.id));
  const shown = redactForCaller(result, { visibleIds: new Set(keys), targetVisible: true });
  return { ...shown, scope: SCOPE, receipt: 'ab'.repeat(32), stateSince: at(-30), policyHash: 'cd'.repeat(32), viewer: { canOverride: result.canOverride }, ...extra };
}
const record = (over) => {
  const input = engineInput(over);
  return describeRun(evaluateGate(input), { scope: SCOPE, input });
};
const shownRun = (r, via = 'panel') => ({ at: r.at, via, verdict: r.verdict, rawVerdict: r.rawVerdict, verdictLabel: r.verdictLabel, score: r.score, rules: r.rules, overridden: Boolean(r.overrideId), policyHash: r.policyHash, receipt: r.fingerprint });
const historyOf = (...newestFirst) => ({ status: 'ready', data: { runs: newestFirst.map((r) => shownRun(r)), changes: newestFirst.length ? diffRuns(newestFirst[1], newestFirst[0]) : null, kept: 50 } });
const LOADING = { status: 'loading', data: null };

// The clock is fixed and only moves when a test moves it.
beforeEach(() => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 });
});
afterEach(async () => {
  for (const r of mounted.splice(0)) await act(async () => r.unmount());
  mock.timers.reset();
});

describe('states', () => {
  test('loading: the checking slab, and no checks, tabs or buttons', async () => {
    const r = await render({ gate: null, error: null, history: LOADING, onRun: () => {} });
    assert.match(text(r), /Checking release gate Checking Reading Jira issues, incidents and Confluence\./);
    assert.equal(all(r, 'Tabs').length, 0);
    assert.equal(all(r, 'LoadingButton').length, 0);
    assert.equal(all(r, 'ProgressBar')[0].props.isIndeterminate, true);
  });

  test('the gate could not run: shown as BLOCKED with the reason, re-run is the primary action, nothing else', async () => {
    const r = await render({ gate: null, error: 'Janus could not reach the app. Try again.', errorCode: 'ERROR', history: LOADING, onRun: () => {} });
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.match(text(r), /The gate could not run Janus could not reach the app\. Try again\./);
    assert.equal(all(r, 'Tabs').length, 0);
    assert.equal(button(r, 'Re-run gate')[0].props.appearance, 'primary');
    assert.doesNotMatch(text(r), /CLEAR TO SHIP|Verdict receipt/);
  });

  test('an error wins over a verdict that is still in memory: no answer is never shown as a pass', async () => {
    const r = await render({ gate: gate(), error: 'Janus could not run the gate. Try again.', history: LOADING });
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.doesNotMatch(text(r), /CLEAR TO SHIP/);
  });

  test('no permission: a notice, and no verdict at all', async () => {
    const r = await render({ gate: null, error: 'You do not have permission.', errorCode: 'FORBIDDEN', history: LOADING, onRun: () => {} });
    assert.match(text(r), /You cannot see this gate Janus shows the gate to people who can browse this issue's project\./);
    assert.equal(all(r, 'Heading').length, 0);
    assert.equal(all(r, 'LoadingButton').length, 0);
  });

  test('every situation in the engine fixtures renders, with the title and score the engine gave', async () => {
    const TITLES = { BLOCK: 'BLOCKED', WARN: 'WARN', PASS: 'CLEAR TO SHIP', 'PASS (OVERRIDDEN)': 'CLEAR TO SHIP (OVERRIDDEN)' };
    for (const { name, input } of V1_SITUATIONS) {
      const result = evaluateGate(input);
      for (const visibleIds of [new Set(), new Set(result.rules.flatMap((x) => x.evidence.map((e) => e.id)))]) {
        const shown = { ...redactForCaller(result, { visibleIds, targetVisible: visibleIds.size > 0 }), scope: SCOPE, receipt: null, stateSince: null, policyHash: null, viewer: { canOverride: false } };
        const r = await render({ gate: shown, history: LOADING, onRun: () => {}, onRecordOverride: async () => ({ ok: true }) });
        assert.deepEqual(headings(r, 'h2'), [TITLES[result.verdictLabel]], name);
        assert.ok(text(r).includes(`${result.score} /100`), name);
        assert.equal(all(r, 'ProgressBar')[0].props.value, result.score / 100, name);
        assert.equal(headings(r, 'h3').length, 5, `${name}: one card per rule, the override check is not a card`);
      }
    }
  });
});

describe('the verdict slab', () => {
  test('BLOCKED: counts, the top reason, the score bar and one h2', async () => {
    const r = await render({ gate: gate({ issues: [blocker(7)], docs: [STALE] }), history: LOADING });
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.match(text(r), /BLOCKED BLOCKED 45 \/100 1 failing, 1 warning 1 open blocker issue; policy allows 0\. Score 45 out of 100/);
    const slab = all(r, 'Box')[0];
    assert.equal(slab.props.backgroundColor, 'color.background.danger.bold');
    assert.equal(all(r, 'Icon')[0].props.label, 'BLOCKED'); // the verdict is in words on the icon too
  });

  test('each verdict has its own bold colour, and the words carry it too', async () => {
    const cases = [
      [gate({ docs: [STALE] }), 'WARN', 'color.background.warning.bold', 'color.text.warning.inverse'],
      [gate(), 'CLEAR TO SHIP', 'color.background.success.bold', 'color.text.inverse'],
      [gate({ issues: [blocker(7)], overrides: [OVERRIDE] }), 'CLEAR TO SHIP (OVERRIDDEN)', 'color.background.discovery.bold', 'color.text.inverse'],
    ];
    for (const [g, title, bg, color] of cases) {
      const r = await render({ gate: g, history: LOADING });
      assert.deepEqual(headings(r, 'h2'), [title]);
      assert.equal(all(r, 'Box')[0].props.backgroundColor, bg);
      assert.equal(all(r, 'Heading')[0].props.color, color);
    }
  });

  test('the scope line says what was checked, with the hint only when the check is wide', async () => {
    const narrow = await render({ gate: gate(), history: LOADING });
    assert.match(text(narrow), /Checked: SHIP-1, release v2\.4\.0, service payments/);
    assert.doesNotMatch(text(narrow), /to narrow the check/);
    const wide = await render({ gate: gate({}, { scope: { ...SCOPE, releaseTag: null, serviceName: null } }), history: LOADING });
    assert.match(text(wide), /Checked: SHIP-1, all open issues in the project, any service Add a fix version, or a label such as service:payments, to narrow the check\./);
  });

  test('notices: scope notes, invalid policy values and withheld issue text, only when present', async () => {
    const quiet = await render({ gate: gate(), history: LOADING });
    assert.equal(all(quiet, 'SectionMessage').length, 0);
    const g = gate({ policy: { maxOpenBlockers: -1 } }, { issueTextRedacted: true });
    g.warnings.push({ rule: 'SCOPE', message: 'releaseTag "v9" was ignored: for an issue, the gate uses the issue\'s own value.' });
    const r = await render({ gate: g, history: LOADING });
    assert.deepEqual(all(r, 'SectionMessage').map((m) => [m.props.appearance, m.props.title]), [['information', 'Scope note'], ['warning', 'Policy has invalid values'], ['information', undefined]]);
    assert.match(text(r), /was ignored/);
    // The setting is named as the policy page names it, not by its key.
    assert.match(text(r), /defaults used\): "Open blockers allowed"\. An admin can fix this on the Janus policy page\./);
    assert.doesNotMatch(text(r), /maxOpenBlockers/);
    assert.match(text(r), /Some evidence is in issues you cannot open\. Those show the issue key only\./);
    assert.match(text(r), /No failures, no warnings/); // notices are not counted as warnings
  });
});

describe('rule cards', () => {
  test('worst first, with "Could not verify" drawn apart from a failure', async () => {
    const g = gate({ issues: [blocker(7)], docs: [STALE], sources: { incidents: { ok: false, error: 'Jira search returned HTTP 500' } } });
    const r = await render({ gate: g, history: LOADING });
    assert.deepEqual(headings(r, 'h3'), ['No active incidents', 'No open blockers', 'Rollback runbook fresh', 'No change freeze', 'Release scope complete']);
    assert.deepEqual(all(r, 'Lozenge').map((l) => [textOfInstance(l), l.props.appearance, l.props.isBold]), [
      ['Could not verify', 'removed', false],
      ['Blocked', 'removed', true],
      ['Warn', 'moved', true],
      ['Pass', 'success', false],
      ['Not checked', 'default', false],
    ]);
    assert.match(text(r), /Janus could not read incidents, so it cannot say this check passes\. No override can cover this\. Ask a Jira admin to run the setup check on the Janus policy page\. It shows whether Janus can read incidents\. Error: Jira search returned HTTP 500/);
    assert.match(text(r), /Could not verify incidents\. The release is blocked until Janus can read it\./); // the slab's top reason
    const cards = all(r, 'Box').filter((b) => b.props.xcss?.borderStyle === 'solid');
    assert.deepEqual(cards.map((c) => c.props.backgroundColor), ['color.background.neutral', 'color.background.danger', 'color.background.warning', undefined, undefined]);
    assert.equal(cards[0].props.xcss.borderInlineStartColor, 'color.border.danger');
    // The lozenge says the status, so the icon beside it is decoration.
    assert.ok(cards.every((c) => c.findAllByType('Icon')[0].props.label === ''));
  });

  test('evidence: links that open in a new tab, three shown, the rest behind a button', async () => {
    const r = await render({ gate: gate({ issues: [5, 6, 7, 8, 9].map(blocker) }), history: LOADING });
    const links = () => all(r, 'Link').map((l) => [textOfInstance(l), l.props.href, l.props.openNewTab]);
    assert.deepEqual(links().slice(0, 3), [['SHIP-5: Blocker 5', 'https://x/browse/SHIP-5', true], ['SHIP-6: Blocker 6', 'https://x/browse/SHIP-6', true], ['SHIP-7: Blocker 7', 'https://x/browse/SHIP-7', true]]);
    assert.equal(links().length, 4); // three blockers and the runbook
    await click(button(r, 'Show 2 more')[0]);
    assert.equal(links().length, 6);
    await click(button(r, 'Show fewer')[0]);
    assert.equal(links().length, 4);
  });

  test('withheld text shows the key only, and a page title is never shown', async () => {
    const result = evaluateGate(engineInput({ issues: [blocker(7)] }));
    const shown = { ...redactForCaller(result, { visibleIds: new Set(), targetVisible: false }), scope: SCOPE, receipt: null, viewer: { canOverride: false } };
    const r = await render({ gate: shown, history: LOADING });
    assert.deepEqual(all(r, 'Link').map(textOfInstance), ['SHIP-7', 'Runbook page (2 days old)']);
    assert.doesNotMatch(text(r), /Blocker 7|Payments rollback runbook/);
  });
});

describe('recording an override', () => {
  const blocked = () => gate({ issues: [blocker(7)] });
  const field = (r, id) => r.root.findAll((n) => n.props.id === id)[0];
  const open = async (props = {}) => {
    const calls = [];
    const r = await render({ gate: blocked(), history: LOADING, onRun: () => {}, onRecordOverride: async (form) => (calls.push(form), { ok: true }), ...props });
    await click(button(r, 'Record override')[0]);
    return { r, calls };
  };

  test('the button is offered only when the engine and the viewer both allow it', async () => {
    const cases = [
      [blocked(), true, null],
      [gate({ issues: [blocker(7)] }, { viewer: { canOverride: false } }), false, 'You need Edit issues permission to record an override.'],
      [gate({ issues: [blocker(7)], policy: { allowOverrides: false } }), false, 'Overrides disabled by policy.'],
      [gate({ sources: { jira: { ok: false } } }, { viewer: { canOverride: true } }), false, 'A source could not be read. Overrides never cover that.'],
      [gate({ docs: [STALE] }), false, null],
      [gate(), false, null],
      [gate({ issues: [blocker(7)], overrides: [OVERRIDE] }), false, null],
    ];
    for (const [g, offered, note] of cases) {
      const r = await render({ gate: g, history: LOADING, onRun: () => {}, onRecordOverride: async () => ({ ok: true }) });
      assert.equal(button(r, 'Record override').length, offered ? 1 : 0, g.verdictLabel);
      if (note) assert.ok(text(r).includes(note), note);
      assert.equal(all(r, 'Modal').length, 0);
    }
    // A read-only screen (no way to record) never offers it.
    assert.equal(button(await render({ gate: blocked(), history: LOADING }), 'Record override').length, 0);
  });

  test('the form names what the override covers, and how long it may last', async () => {
    const { r } = await open();
    const modal = all(r, 'Modal')[0];
    assert.equal(all(r, 'ModalTitle')[0].props.appearance, 'warning');
    assert.match(textOfInstance(modal), /Record an audited override This lets SHIP-1 ship while these failures stay open: No open blockers: 1 open blocker issue; policy allows 0\./);
    assert.deepEqual(field(r, undefined) && all(r, 'Select')[0].props.options.map((o) => o.value), [1, 2, 4, 8, 24, 48, 72]);
    assert.deepEqual(all(r, 'Select')[0].props.value, { label: '4 hours', value: 4 });
    assert.match(textOfInstance(modal), /Longest allowed: 72 hours\./);
  });

  test('an empty form is stopped at the fields and nothing is sent', async () => {
    const { r, calls } = await open();
    await click(all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0]);
    assert.deepEqual(all(r, 'ErrorMessage').map(textOfInstance), ['Enter who approved this.', 'Write at least 10 characters.']);
    assert.equal(field(r, 'sf-approver').props.isInvalid, true);
    assert.deepEqual(calls, []);
    assert.equal(all(r, 'Modal').length, 1);
  });

  test('a filled form is sent as typed, and the form closes when it is recorded', async () => {
    const { r, calls } = await open();
    await act(async () => field(r, 'sf-approver').props.onChange({ target: { value: 'Ana Lead' } }));
    await act(async () => field(r, 'sf-reason').props.onChange({ target: { value: 'CAB approved emergency fix' } }));
    await act(async () => all(r, 'Select')[0].props.onChange({ label: '8 hours', value: 8 }));
    await click(all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0]);
    assert.deepEqual(calls, [{ approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 8 }]);
    assert.equal(all(r, 'Modal').length, 0);
  });

  test('a click handler from before the typing still reads the typed values, and flags only the short reason', async () => {
    const { r, calls } = await open();
    const submitButton = () => all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0];
    const stale = submitButton().props.onClick; // what UI Kit may still hold when the click arrives
    await act(async () => field(r, 'sf-approver').props.onChange({ target: { value: 'Smoke Tester' } }));
    await act(async () => field(r, 'sf-reason').props.onChange({ target: { value: 'short' } }));
    await act(async () => stale());
    assert.deepEqual(all(r, 'ErrorMessage').map(textOfInstance), ['Write at least 10 characters.']);
    assert.equal(field(r, 'sf-approver').props.isInvalid, false);
    assert.deepEqual(calls, []);
  });

  test('an error goes when its field becomes valid, and the other stays until it is fixed', async () => {
    const { r, calls } = await open();
    await click(all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0]);
    assert.equal(all(r, 'ErrorMessage').length, 2);
    await act(async () => field(r, 'sf-approver').props.onChange({ target: { value: 'Ana Lead' } }));
    assert.deepEqual(all(r, 'ErrorMessage').map(textOfInstance), ['Write at least 10 characters.']);
    assert.equal(field(r, 'sf-approver').props.isInvalid, false);
    await act(async () => field(r, 'sf-reason').props.onChange({ target: { value: 'CAB approved' } }));
    assert.equal(all(r, 'ErrorMessage').length, 0);
    assert.equal(field(r, 'sf-reason').props.isInvalid, false);
    // Going bad again shows nothing until the next submit.
    await act(async () => field(r, 'sf-approver').props.onChange({ target: { value: '' } }));
    assert.equal(all(r, 'ErrorMessage').length, 0);
    await click(all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0]);
    assert.deepEqual(all(r, 'ErrorMessage').map(textOfInstance), ['Enter who approved this.']);
    assert.deepEqual(calls, []);
  });

  test('a refusal from the app stays in the form, under its own title', async () => {
    const { r } = await open({ onRecordOverride: async () => ({ ok: false, error: 'You do not have permission to record an override on SHIP-1.' }) });
    await act(async () => field(r, 'sf-approver').props.onChange({ target: { value: 'Ana Lead' } }));
    await act(async () => field(r, 'sf-reason').props.onChange({ target: { value: 'CAB approved emergency fix' } }));
    await click(all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0]);
    assert.equal(all(r, 'Modal').length, 1);
    const message = all(r, 'Modal')[0].findAll((n) => n.type === 'SectionMessage')[0];
    assert.deepEqual([message.props.appearance, message.props.title], ['error', 'Override not recorded']);
    assert.match(textOfInstance(message), /You do not have permission/);
  });

  test('cancel closes the form and sends nothing', async () => {
    const { r, calls } = await open();
    await click(button(r, 'Cancel')[0]);
    assert.equal(all(r, 'Modal').length, 0);
    assert.deepEqual(calls, []);
  });
});

describe('an override in force', () => {
  const overridden = (extra) => gate({ issues: [blocker(7)], overrides: [OVERRIDE] }, extra);

  test('the strip shows who approved it, the reason, when it ends, the time left and the verdict without it', async () => {
    const r = await render({ gate: overridden(), history: LOADING, onRun: () => {} });
    const t = text(r);
    assert.match(t, /Override ends in 3 h/);
    assert.match(t, /Ends 2026-12-10 15:00 UTC 2026-12-10 15:00 UTC/);
    assert.match(t, /Approved by Ana Lead\. Recorded by acc-ana Reason: CAB approved hotfix/);
    assert.match(t, /Without the override: Blocked/);
    assert.match(t, /Covers only the failures listed under Checks\. Anything new that fails blocks the gate again\./);
    assert.match(t, /Override by Ana Lead\. Ends in 3 h\./);
    assert.match(t, /Covered by the override until 2026-12-10 15:00 UTC\./);
    assert.equal(all(r, 'ProgressBar').find((p) => p.props.ariaLabel === 'Override time remaining').props.value, 0.75);
    assert.equal(all(r, 'User')[0].props.accountId, 'acc-ana');
    assert.equal(button(r, 'Re-run gate')[0].props.appearance, 'default');
  });

  test('for a viewer who cannot see the issue, the reason and the recorder are not shown', async () => {
    const r = await render({ gate: overridden({ override: { ...overridden().override, reason: null, recordedBy: null } }), history: LOADING });
    assert.match(text(r), /Approved by Ana Lead\. Audited override on file\./);
    assert.doesNotMatch(text(r), /Reason:|Recorded by/);
    assert.equal(all(r, 'User').length, 0);
  });

  test('while the override runs, the countdown is display only: time passing re-words it and never re-runs the gate', async () => {
    let runs = 0;
    const g = overridden();
    const before = JSON.stringify(g);
    const r = await render({ gate: g, history: LOADING, onRun: () => (runs += 1), onRecordOverride: async () => ({ ok: true }) });
    assert.match(text(r), /Override ends in 3 h/);

    await act(async () => mock.timers.tick(46 * 60000));
    assert.match(text(r), /Override ends in 2 h 14 min/);
    await act(async () => mock.timers.tick(120 * 60000));
    assert.match(text(r), /Override ends in 14 min/);
    await act(async () => mock.timers.tick(13 * 60000));
    assert.match(text(r), /Override ends in under a minute|Override ends in 1 min/);
    assert.deepEqual(headings(r, 'h2'), ['CLEAR TO SHIP (OVERRIDDEN)']); // still what the engine said
    // 179 minutes of ticks: nothing was asked of the app, and the engine's result is untouched.
    assert.equal(runs, 0);
    assert.equal(JSON.stringify(g), before);
  });

  test('when the override runs out with the panel open, the gate is asked again, once, and the engine decides what shows next', async () => {
    let runs = 0;
    const g = overridden();
    const r = await render({ gate: g, history: LOADING, onRun: () => (runs += 1), onRecordOverride: async () => ({ ok: true }) });
    await act(async () => mock.timers.tick(179 * 60000));
    assert.equal(runs, 0);
    await act(async () => mock.timers.tick(60000)); // the end instant
    assert.equal(runs, 1);
    // Until the answer is in, the stale parts say so and the button is the primary action.
    assert.match(text(r), /Override has ended\. Re-run gate to see the current verdict\./);
    assert.match(text(r), /Override by Ana Lead\. It has ended\./);
    assert.equal(button(r, 'Re-run gate')[0].props.appearance, 'primary');
    // More time passing does not start another run for the same override.
    await act(async () => mock.timers.tick(30 * 60000));
    assert.equal(runs, 1);
    assert.equal(button(r, 'Record override').length, 0);

    // The engine's new answer replaces the stale slab: blocked, nothing "covered".
    const blocked = gate({ issues: [blocker(7)], now: at(181) });
    await act(async () => r.update(React.createElement(GateDetail, { gate: blocked, history: LOADING, onRun: () => (runs += 1), onRecordOverride: async () => ({ ok: true }) })));
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.doesNotMatch(text(r), /OVERRIDDEN|covered by an override|Covered by the override/);
    await act(async () => mock.timers.tick(10 * 60000));
    assert.equal(runs, 1);
  });

  test('if the app says the same override still applies, the panel does not ask in a loop', async () => {
    let runs = 0;
    const onRun = () => (runs += 1);
    const r = await render({ gate: overridden(), history: LOADING, onRun });
    await act(async () => mock.timers.tick(181 * 60000));
    assert.equal(runs, 1);
    // A clock that disagrees: the reply still carries the same override.
    await act(async () => r.update(React.createElement(GateDetail, { gate: overridden(), history: LOADING, onRun })));
    await act(async () => mock.timers.tick(10 * 60000));
    assert.equal(runs, 1);
    // A new override, when its own time runs out, gets its own single run.
    const later = gate({ issues: [blocker(7)], overrides: [{ ...OVERRIDE, id: 'o-2', createdAt: at(190), expiresAt: at(250) }], now: at(195) });
    await act(async () => r.update(React.createElement(GateDetail, { gate: later, history: LOADING, onRun })));
    assert.equal(runs, 1);
    await act(async () => mock.timers.tick(60 * 60000));
    assert.equal(runs, 2);
  });

  test('a screen with no way to run the gate only re-words the ended override', async () => {
    const r = await render({ gate: overridden(), history: LOADING });
    await act(async () => mock.timers.tick(181 * 60000));
    assert.match(text(r), /Override has ended\./);
  });

  test('the timer is cleared with the screen', async () => {
    let runs = 0;
    const r = await render({ gate: overridden(), history: LOADING, onRun: () => (runs += 1) });
    await act(async () => mock.timers.tick(60 * 60000));

    await act(async () => r.unmount()); // the timer is cleared with the screen
    mounted.length = 0;
    mock.timers.tick(10 * 60000);
  });
});

describe('footer and receipt', () => {
  test('when it was checked, the receipt in a read-only field, since when, and the policy fingerprint', async () => {
    const r = await render({ gate: gate(), history: LOADING, onRun: () => {} });
    const t = text(r);
    // The exact time is on the line itself, not only behind a hover.
    assert.match(t, /Checked just now \(12:00 UTC\)\. Fixed rules, no AI in the verdict\./);
    assert.match(t, /Verdict receipt/);
    assert.match(t, /This state since 30 min ago\. Policy cdcdcdcdcdcd\./);
    const receipt = r.root.findAll((n) => n.props.id === 'sf-receipt')[0];
    assert.deepEqual([receipt.props.value, receipt.props.isReadOnly, receipt.props.isMonospaced], ['ab'.repeat(32), true, true]);
    assert.equal(all(r, 'Label')[0].props.labelFor, 'sf-receipt');
    const help = all(r, 'Tooltip').find((x) => /stored gate record/.test(x.props.content));
    assert.match(help.props.content, /^Fingerprint of the stored gate record/);
    assert.doesNotMatch(help.props.content, /verif|proof/i);
    assert.doesNotMatch(t, /cryptographic|proof/i);
  });

  test('a run that was not recorded has no receipt field, and says the verdict is not affected', async () => {
    const g = gate({ issues: [blocker(7)] }, { receipt: null, stateSince: null });
    g.warnings.push({ rule: 'HISTORY', message: 'This run was not recorded.' });
    const r = await render({ gate: g, history: LOADING, onRun: () => {} });
    assert.match(text(r), /No receipt: this run was not recorded\. The verdict is not affected\./);
    assert.equal(r.root.findAll((n) => n.props.id === 'sf-receipt').length, 0);
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.match(text(r), /1 failing, no warnings/); // the notice is not a warning
  });

  test('relative times move with the clock; a re-run in flight says so and keeps the verdict on screen', async () => {
    const r = await render({ gate: gate(), history: LOADING, onRun: () => {}, running: true });
    assert.match(text(r), /Checking again\./);
    assert.equal(button(r, 'Re-run gate')[0].props.isLoading, true);
    assert.deepEqual(headings(r, 'h2'), ['CLEAR TO SHIP']);
    await act(async () => mock.timers.tick(3 * 60000));
    assert.match(text(r), /Checked 3 min ago \(12:00 UTC\)\./);
  });

  test('without handlers the screen is read-only: no buttons', async () => {
    const r = await render({ gate: gate({ issues: [blocker(7)] }), history: LOADING });
    assert.equal(all(r, 'LoadingButton').length + all(r, 'Button').length, 0);
  });
});

describe('history tab', () => {
  const tabs = (r) => all(r, 'Tab').map(textOfInstance);
  const panel = (r) => all(r, 'TabPanel')[1];

  test('Checks and History tabs; a screen with no history has neither', async () => {
    assert.deepEqual(tabs(await render({ gate: gate(), history: LOADING })), ['Checks', 'History']);
    const bare = await render({ gate: gate() });
    assert.equal(all(bare, 'Tabs').length, 0);
    assert.equal(headings(bare, 'h3').length, 5);
  });

  test('loading, failed and not allowed each say so, and the verdict above is unchanged', async () => {
    const loading = await render({ gate: gate(), history: LOADING });
    assert.equal(panel(loading).findAllByType('Spinner')[0].props.label, 'Loading gate history');
    const failed = await render({ gate: gate(), history: { status: 'error', data: null } });
    assert.match(textOfInstance(panel(failed)), /History could not be loaded\. The verdict above is current\./);
    assert.deepEqual(headings(failed, 'h2'), ['CLEAR TO SHIP']);
    const refused = await render({ gate: gate(), history: { status: 'forbidden', data: null } });
    assert.match(textOfInstance(panel(refused)), /You cannot see this history Janus shows gate history to people who can see this issue\./);
  });

  test('empty and first-state words', async () => {
    const empty = await render({ gate: gate(), history: historyOf() });
    assert.match(textOfInstance(panel(empty)), /No recorded state yet\. It is recorded on the next run\./);
    assert.match(textOfInstance(panel(empty)), /No recorded states yet\./);
    const first = await render({ gate: gate(), history: historyOf(record()) });
    assert.match(textOfInstance(panel(first)), /This is the first recorded state for this gate\. Changes show here when the verdict or its evidence changes\./);
  });

  test('what changed since the state before, then the list of state changes', async () => {
    const clean = record({ now: at(-120) });
    const blocked = record({ issues: [blocker(7)], now: at(-5) });
    const r = await render({ gate: gate({ issues: [blocker(7)] }), history: historyOf(blocked, clean) });
    const t = textOfInstance(panel(r));
    assert.match(t, /What changed Compared with the state recorded 2 h ago \(2026-12-10 10:00 UTC\)\./);
    assert.match(t, /Verdict changed from Clear to Blocked\. New: SHIP-7 \(No open blockers\)\. No open blockers: Pass to Blocked\. Score 100 to 60\./);
    assert.match(t, /State changes A row is added only when the verdict or its evidence changes\. The newest 50 are kept\./);
    const rows = panel(r).findAll((n) => n.type === 'Row');
    assert.equal(rows.length, 2);
    // The exact time is in the row itself, under the relative time.
    assert.match(textOfInstance(rows[0]), new RegExp(`5 min ago 2026-12-10 11:55 UTC Issue panel Blocked 60 ${blocked.fingerprint} ${blocked.fingerprint.slice(0, 12)}`));
    assert.match(textOfInstance(rows[1]), /2 h ago 2026-12-10 10:00 UTC Issue panel Clear 100/);
    assert.deepEqual(panel(r).findAll((n) => n.type === 'HeadCell').map(textOfInstance), ['First seen', 'Verdict', 'Score', 'Receipt']);
    assert.doesNotMatch(t, /Blocker 7/); // history has keys, never summaries
  });

  test('two recorded states that do not differ say so', async () => {
    const a = record({ now: at(-60) });
    const b = record({ now: at(-10) });
    const r = await render({ gate: gate(), history: historyOf(b, a) });
    assert.match(textOfInstance(panel(r)), /Nothing differs from the state recorded 1 h ago\./);
  });
});

describe('the panel itself', () => {
  const settle = () => act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
  let calls;
  let flags;
  let replies;
  const mount = async () => {
    calls = [];
    flags = [];
    globalThis.__janusInvoke = async (name, payload) => {
      calls.push([name, payload]);
      const reply = replies[name];
      if (reply instanceof Error) throw reply;
      return typeof reply === 'function' ? reply(payload) : reply;
    };
    globalThis.__janusFlag = (options) => flags.push(options);
    await import(`${entryUrl}?${Math.random()}`);
    const r = await mountElement(globalThis.__janusRoot);
    await settle();
    return r;
  };
  const history = { ok: true, data: historyOf(record()).data };

  test('it evaluates when it opens, then reads history; payloads carry nothing', async () => {
    replies = { evaluate: { ok: true, data: gate() }, history };
    const r = await mount();
    assert.deepEqual(calls, [['evaluate', undefined], ['history', undefined]]);
    assert.deepEqual(headings(r, 'h2'), ['CLEAR TO SHIP']);
    assert.match(text(r), /This is the first recorded state/);
  });

  test('a failed re-run clears the old verdict: BLOCKED with the reason, not the stale CLEAR TO SHIP', async () => {
    replies = { evaluate: { ok: true, data: gate() }, history };
    const r = await mount();
    replies.evaluate = { ok: false, code: 'ERROR', error: 'Janus could not run the gate. Try again.' };
    await click(button(r, 'Re-run gate')[0]);
    await settle();
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.match(text(r), /The gate could not run Janus could not run the gate\. Try again\./);
    assert.doesNotMatch(text(r), /CLEAR TO SHIP/);
  });

  test('an older reply never replaces a newer one: the verdict and the history are those of the latest run', async () => {
    const waiting = [];
    const later = (reply) => () => new Promise((resolve) => waiting.push(() => resolve(reply)));
    replies = { evaluate: { ok: true, data: gate() }, history };
    const r = await mount();
    assert.deepEqual(headings(r, 'h2'), ['CLEAR TO SHIP']);

    // Two re-runs in a row. The first one's answer (BLOCKED) arrives after the second's (WARN).
    const blockedHistory = { ok: true, data: historyOf(record({ issues: [blocker(7)], now: at(-1) }), record({ now: at(-50) })).data };
    // The click is not awaited to its end here: the answer is held back on purpose.
    const press = (node) => act(async () => { node.props.onClick(); });
    replies.evaluate = later({ ok: true, data: gate({ issues: [blocker(7)] }) });
    await press(button(r, 'Re-run gate')[0]);
    replies.evaluate = later({ ok: true, data: gate({ docs: [STALE] }) });
    await press(button(r, 'Re-run gate')[0]);
    assert.equal(waiting.length, 2);
    replies.history = { ok: true, data: historyOf(record({ docs: [STALE], now: at(-1) }), record({ now: at(-50) })).data };
    await act(async () => waiting[1]());
    await settle();
    assert.deepEqual(headings(r, 'h2'), ['WARN']);
    replies.history = blockedHistory;
    await act(async () => waiting[0]());
    await settle();
    assert.deepEqual(headings(r, 'h2'), ['WARN'], 'the older BLOCKED answer was dropped');
    assert.equal(button(r, 'Re-run gate')[0].props.isLoading, false);
    assert.match(text(r), /Verdict changed from Clear to Warn\./);
    assert.doesNotMatch(text(r), /Verdict changed from Clear to Blocked\./);
    // The dropped answer did not start a history read of its own.
    assert.deepEqual(calls.map((c) => c[0]), ['evaluate', 'history', 'evaluate', 'evaluate', 'history']);
  });

  test('an older history reply never replaces a newer one', async () => {
    const waiting = [];
    replies = { evaluate: { ok: true, data: gate() }, history: () => new Promise((resolve) => waiting.push(resolve)) };
    const r = await mount();
    await click(button(r, 'Re-run gate')[0]);
    await settle();
    assert.equal(waiting.length, 2); // one history read per run, both still out
    const two = historyOf(record({ issues: [blocker(7)], now: at(-1) }), record({ now: at(-50) })).data;
    await act(async () => waiting[1]({ ok: true, data: two }));
    await settle();
    assert.match(text(r), /Verdict changed from Clear to Blocked\./);
    await act(async () => waiting[0]({ ok: false, code: 'ERROR', error: 'x' }));
    await settle();
    assert.match(text(r), /Verdict changed from Clear to Blocked\./);
    assert.doesNotMatch(text(r), /History could not be loaded/);
  });

  test('when an override runs out with the panel open, the panel asks the app once and shows what it says', async () => {
    const overriddenGate = gate({ issues: [blocker(7)], overrides: [OVERRIDE] });
    replies = { evaluate: { ok: true, data: overriddenGate }, history };
    const r = await mount();
    assert.deepEqual(headings(r, 'h2'), ['CLEAR TO SHIP (OVERRIDDEN)']);
    replies.evaluate = { ok: true, data: gate({ issues: [blocker(7)], now: at(181) }) };
    await act(async () => mock.timers.tick(181 * 60000));
    await settle();
    assert.deepEqual(calls.map((c) => c[0]), ['evaluate', 'history', 'evaluate', 'history']);
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.match(text(r), /1 failing, no warnings/);
    assert.doesNotMatch(text(r), /OVERRIDDEN|covered by an override|Covered by the override/);
    await act(async () => mock.timers.tick(60 * 60000));
    await settle();
    assert.equal(calls.length, 4);
  });

  test('a bridge that rejects is shown as a failed run, in general words', async () => {
    replies = { evaluate: new Error('network: token=abc'), history };
    const r = await mount();
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.match(text(r), /Janus could not reach the app\. Try again\./);
    assert.doesNotMatch(text(r), /token/);
    assert.deepEqual(calls.map((c) => c[0]), ['evaluate']); // no history without a verdict
  });

  test('a history failure leaves the verdict alone', async () => {
    replies = { evaluate: { ok: true, data: gate({ issues: [blocker(7)] }) }, history: { ok: false, code: 'ERROR', error: 'x' } };
    const r = await mount();
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
    assert.match(text(r), /History could not be loaded\. The verdict above is current\./);
    replies.history = { ok: false, code: 'FORBIDDEN', error: 'x' };
    await click(button(r, 'Re-run gate')[0]);
    await settle();
    assert.match(text(r), /You cannot see this history/);
    assert.deepEqual(headings(r, 'h2'), ['BLOCKED']);
  });

  test('a FORBIDDEN answer shows the no-permission notice', async () => {
    replies = { evaluate: { ok: false, code: 'FORBIDDEN', error: 'no' }, history };
    const r = await mount();
    assert.match(text(r), /You cannot see this gate/);
    assert.equal(all(r, 'Heading').length, 0);
  });

  test('recording an override sends only the form, shows a flag and runs the gate again', async () => {
    replies = { evaluate: { ok: true, data: gate({ issues: [blocker(7)] }) }, history, override: { ok: true, data: { id: 'o-1', expiresAt: at(240) } } };
    const r = await mount();
    await click(button(r, 'Record override')[0]);
    const byId = (id) => r.root.findAll((n) => n.props.id === id)[0];
    await act(async () => byId('sf-approver').props.onChange({ target: { value: 'Ana Lead' } }));
    await act(async () => byId('sf-reason').props.onChange({ target: { value: 'CAB approved emergency fix' } }));
    replies.evaluate = { ok: true, data: gate({ issues: [blocker(7)], overrides: [OVERRIDE] }) };
    await click(all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0]);
    await settle();
    assert.deepEqual(calls.map((c) => c[0]), ['evaluate', 'history', 'override', 'evaluate', 'history']);
    assert.deepEqual(calls[2][1], { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 });
    assert.deepEqual(flags.map((f) => [f.title, f.description, f.type, f.isAutoDismiss]), [['Override recorded', 'Ends 2026-12-10 16:00 UTC. The audit comment is on the issue.', 'success', true]]);
    assert.ok(flags[0].id);
    assert.deepEqual(headings(r, 'h2'), ['CLEAR TO SHIP (OVERRIDDEN)']);
    assert.equal(all(r, 'Modal').length, 0);
  });

  test('a flag that cannot be shown does not break recording', async () => {
    replies = { evaluate: { ok: true, data: gate({ issues: [blocker(7)] }) }, history, override: { ok: true, data: { id: 'o-1', expiresAt: at(240) } } };
    const r = await mount();
    globalThis.__janusFlag = () => {
      throw new Error('flags are not available here');
    };
    await click(button(r, 'Record override')[0]);
    const byId = (id) => r.root.findAll((n) => n.props.id === id)[0];
    await act(async () => byId('sf-approver').props.onChange({ target: { value: 'Ana Lead' } }));
    await act(async () => byId('sf-reason').props.onChange({ target: { value: 'CAB approved emergency fix' } }));
    await click(all(r, 'Modal')[0].findAll((n) => n.type === 'LoadingButton')[0]);
    await settle();
    assert.equal(all(r, 'Modal').length, 0);
    assert.deepEqual(calls.map((c) => c[0]).slice(-2), ['evaluate', 'history']);
  });
});
