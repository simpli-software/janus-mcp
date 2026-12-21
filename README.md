<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/janus-lockup-dark.svg">
  <img src="docs/brand/janus-lockup.svg" alt="Janus" width="360">
</picture>

Two faces. One verdict.

People working in Jira and AI agents that ask through MCP get the same verdict from the same fixed rules.

Janus is an Atlassian Forge app for Jira, Jira Service Management and Confluence. It decides whether a release is ready to ship. It returns PASS, WARN or BLOCK with a score, the failing rules and links to the evidence.

For one Jira issue or project, Janus reads three things: open blocker issues, active incidents for the service, and the rollback runbook in Confluence. It also checks the site's change freeze windows and, when a limit is set, unfinished work in the release. It shows the verdict in a Jira issue panel, with one line saying what was checked, and can refuse a Jira workflow transition while a release is blocked. A verdict for an issue, a whole project or an existing release carries a receipt, and the panel shows when the verdict last changed and why. It also exposes the same check as a Rovo MCP server, so Claude Code and other MCP clients can ask for a verdict before they open a pull request, merge, or deploy. The same check is available as a Rovo agent in Rovo chat.

Entered in Atlassian Codegeist 2026, category Apps for Software Teams, with the bonus for Best App with Atlassian MCP.

## Why deterministic

The verdict comes from fixed rules and fixed numbers. No language model decides pass, warn or block. The same Jira and Confluence data and the same policy give the same verdict.

The policy engine (`src/policy`) is pure code. It makes no network calls and reads no clock. The caller passes the time in. A client can ask for a verdict, but it cannot change the rules.

## How the gate decides

| Rule | BLOCK when | WARN when |
|---|---|---|
| NO_OPEN_BLOCKERS | Open blocker issues exceed `maxOpenBlockers` (default 0). | Open blockers are within a non-zero `maxOpenBlockers` allowance. |
| NO_ACTIVE_INCIDENTS | An active P1 exists and `blockOnActiveP1` is true (default). | An active P2 exists and `warnOnActiveP2` is true (default). Or a P1 exists and `blockOnActiveP1` is false. |
| RUNBOOK_FRESHNESS | No rollback runbook is found and `requireRollbackRunbook` is true (default). | The freshest runbook is older than `maxStaleDocDays` (default 30). |
| CHANGE_FREEZE | A change freeze window in `freezeWindows` is active. | Never. |
| RELEASE_SCOPE_COMPLETE | Open issues in the release exceed `maxUnfinishedIssues`. Off by default. | Never. |
| OVERRIDE_CHECK | Never. It does not block. | Never. A valid override changes the verdict to PASS (see below). |

The rules always run in this order, and the result lists them in this order.

What the rules read:

- **Blockers.** Open issues (status category not Done) whose priority is in `blockerPriorities` (default Highest, Blocker), or that carry a label in `blockerLabels` (default `security-critical`). The search covers the project. With a release tag, only issues with that fix version count. With an issue key, issues linked to it also count, whatever their project or fix version.
- **Incidents.** Open issues whose issue type is named in `incidentIssueTypes` (default `Incident` and `[System] Incident`, the Jira Service Management names) and whose labels or components match the service name, or `service:<name>`. The Jira Service Management "Affected services" field is not read. If no such issue type exists on the site, the gate cannot tell a site without incidents from a misspelt type name, so the rule never passes silently. It returns WARN with code `NO_INCIDENT_TYPE`. If `incidentProjectKeys` is set, it is treated as an unreadable source and fails closed. On a site that has no incident issue type, an admin turns the incident check off on the Janus policy page (`checkIncidents`). The rule then passes with code `INCIDENT_CHECK_OFF` and says it was not checked. Severity comes from labels p1 to p4, sev1 to sev4, sev-1 or severity-1 (case-insensitive). Without such a label, priority sets it: Highest, Blocker and Critical are P1, High is P2, Medium is P3, Low and Lowest are P4.
- **Runbooks.** Confluence pages with the label `runbook` or `rollback`, or a title containing "runbook" or "rollback", that match the service name. The freshest page counts.
- **Change freezes.** The windows in `freezeWindows`. Each has a name, a start and an end. All times are UTC. A window is active from its start up to, but not including, its end. While one is active, every gate on the site returns BLOCK with code `FREEZE_ACTIVE` and names the window and its end time. With no active window the rule passes, and its message names the next window if one starts within 7 days. Windows apply to the whole site and do not repeat.
- **Release scope.** Only when the gate has a release and `maxUnfinishedIssues` is set. It counts open issues that carry the release's fix version. Issues that are in scope only because they are linked to the gated issue do not count. The gated issue itself is not counted, so a limit of 0 means every other issue in the release is finished. Over the limit is BLOCK with code `UNFINISHED_WORK`. With no limit set, or no release in scope, the rule passes with code `RELEASE_SCOPE_NOT_CHECKED` and says it was not checked. It uses the issues the blocker search already returned, so it adds no Jira call. A fix version counts only when its whole name matches the release, ignoring case: `v1` does not count `v1.1`. If the gated issue's fix version name has characters the gate will not put in a query, such as `2.0 (hotfix)`, the search is not narrowed by it, and the rule still counts against that name, compared in code. If nothing usable is left of the name and a limit is set, the rule returns "Could not verify", like an unreadable source.

Fail closed: if Jira, the incident search or Confluence cannot be read, that rule returns BLOCK with the message "Could not verify". If `failClosed` is false, the rule returns WARN instead. Each Jira search reads every match, up to 1,000 issues. A search with more than 1,000 matches counts as unreadable, because a partial read could hide a blocker. So does a reply in which an issue comes without its key or its fields. A gate by project or release first reads the project as the app. If the app cannot read the project, the issue rule returns "Could not verify", because a search cannot tell a project with no blockers from one the app cannot see. Set a release tag, or `incidentProjectKeys`, to narrow it.

An invalid stored value for `freezeWindows` or `maxUnfinishedIssues` also fails closed. For every other setting the default is the strict value, so an invalid value falls back to it. For these two the default is "off", so falling back would switch a rule off without notice. Instead that rule returns BLOCK with code `POLICY_INVALID`, whatever `failClosed` says, until the value is repaired. For `maxUnfinishedIssues`, a Jira admin saves a valid value on the policy page. For `freezeWindows`, a Jira admin clears them on the Change freezes tab or resets to defaults; saving the Policy tab does not change them. If the invalid value comes from the `JANUS_POLICY` variable, correct the variable. Saving on the policy page is strict, so this can only come from the `JANUS_POLICY` variable or damaged storage. A `JANUS_POLICY` variable that is not a JSON object counts as an invalid value for both settings, unless a saved policy sets them. So does a stored policy record that is not an object, which means damaged storage. Nothing stored at all is not damage: the defaults apply.

**Scope.** For an issue, the release tag is its first fix version. The service is its first `service:<name>` label, or else its first component. The issue's own values are always used. A caller-supplied `releaseTag` or `serviceName` is ignored for an issue. If it differs from the issue's value, the result carries a `SCOPE` warning. An issue with no fix version is checked against all open issues in the project. So is an issue whose fix version name the gate will not put in a query: the result carries a `SCOPE` warning, and the release scope rule still uses the name (see above). If the gated issue cannot be read, the gate is blocked. A caller-supplied `releaseTag` or `serviceName` applies to project-level gates only, where the caller gives a project key and no issue key. The scope that was checked is returned with every verdict.

With no service name, any active P1 or P2 incident counts and any runbook page satisfies the runbook rule. Give the issue a `service:<name>` label or a component to scope both.

**Score.** 100 minus 40 for each BLOCK rule and 15 for each WARN rule, clamped to 0 to 100. Every rule except OVERRIDE_CHECK scores. With the default policy the two newer rules pass, so scores are the same as before they existed.

**Verdict.** BLOCK if any rule blocks. Otherwise WARN if any rule warns. Otherwise PASS.

**Override.** A valid override for the issue key turns a BLOCK into PASS. The verdict label becomes `PASS (OVERRIDDEN)`. The raw verdict, score and failed rules are still returned. A WARN is never relabelled.

An override covers only the failures that blocked the gate when it was recorded: the same rule, for the same reason, with no new evidence. It is stored with that list. If a second blocker is opened, a P1 incident starts, or a source that was unreadable comes back and shows a real blocker, the gate blocks again and a new override is needed. An override cannot be recorded on a gate that is not blocked.

An active change freeze can be overridden, so an emergency fix during a freeze is an audited exception. The override is bound to the ids of the windows that were active. A different window blocks again. An override for unfinished work is bound to the issue keys, so one more unfinished issue blocks again.

An unreadable source can never be overridden. Nobody can accept a risk they cannot see, and such an override would also excuse every later outage. Whether an unreadable source blocks at all is the `failClosed` policy setting. An invalid stored policy value (`POLICY_INVALID`) can never be overridden either. It is fixed on the policy page.

The engine decides this in one place and returns it as `canOverride` on the result. It is true only when the gate is blocked, no override already applies, `allowOverrides` is on and every blocking reason can be covered. The Jira panel offers **Record override** only when `canOverride` is true and the viewer holds Edit Issues. Recording follows the same decision. The panel and the `record-gate-override` tool both refuse with `INVALID_OVERRIDE` when `canOverride` is false, before any comment is posted or anything is stored. The message names the reason: a stored policy value is not valid, or a source could not be read. So an override can never be recorded while one of those is in the way and then take effect once it is repaired. While an override already applies, a second one is refused too.

## The issue panel

The panel opens with the verdict: BLOCKED, WARN, CLEAR TO SHIP or CLEAR TO SHIP (OVERRIDDEN), the score with a bar, the count of failing rules and warnings, and the one reason that matters most. One line under it says what was checked. When every check that ran passed but some were not run, the line says "All checks that ran passed" and how many were not checked. On the panel a count reads "1 issue" or "3 issues", and a setting is named by its label on the policy page. The tools return the engine's own wording.

- **Checks.** One card per rule, worst first. A rule whose source could not be read is drawn apart from a failure and labelled "Could not verify". It names the source, says no override can cover it, and says to ask a Jira admin to run the setup check on the Janus policy page, which shows whether Janus can read that source. A card lists up to three evidence links, with the rest behind "Show more".
- **History.** What changed since the state before, and the list of state changes. See [History](#history).
- **Override.** While an override applies, a strip shows who approved it, the reason, when it ends and how much time is left. The time left is worded again once a minute. That is display only. The gate is evaluated when the panel opens and when someone clicks **Re-run gate**, with one exception: when an override's time runs out while the panel is open, the panel asks for the gate once more, so it does not go on saying the release is covered. It asks once for that override, and the engine decides what the panel shows next.
- **Record override** opens a form: approver, how long it lasts, and a reason of 10 or more characters. The choices for how long never exceed `maxOverrideHours`. When the button is not offered on a blocked gate, a line says why.
- **Footer.** When the gate was checked, with the time in UTC, the verdict receipt in a read-only field for copying, since when this state has held, and the short policy fingerprint.

If the gate cannot run, the panel shows BLOCKED with the reason and no checks. No answer is never shown as a pass.

## The release board

Each Jira project has a **Release gates** page. It shows one gate for every unreleased version in the project, and one more for all open work in the project. Jira does not add it to the project's navigation for you: add it from **+** next to the project's tabs, **Apps**, **Release gates**, **Add to navigation**.

- **What it shows.** How many versions are blocked, warn or clear. Then the next version to ship, with the same verdict block the issue panel uses. Then a table, worst verdict first: release, due date, verdict, score, the main reason and the number of failing rules. **View checks** opens a release in the same layout as the issue panel, read-only.
- **Same verdict as everywhere else.** Each row is the gate a project-level check gives for that release, with no service filter, read as the app. A version is searched by its numeric id, so a version name is never put in a query.
- **What a row holds.** The verdict, the score, rule messages with counts, issue keys and links to those issues. It holds no issue summary and no Confluence page title or page link. So anyone who may open the board may see every row in full.
- **Who can open it.** The project comes from the page the viewer is on, never from the browser. The viewer needs Browse Projects on that project, checked as the viewer before anything is read. Without it the page shows a notice and no rows. If Jira does not answer that check in time, the page shows an error and no rows.
- **How much it reads.** The policy, the incidents and the runbook search are read once and shared by every row. Each version adds one issue search. Those run five at a time, beside one search of the whole project, so a slow project search holds no version up. The rows are then judged and recorded five at a time. At most 15 versions are checked: the first 15 by release date, then name. When a project has more, the page says how many were left out.
- **When a read fails.** A release whose issues could not be read is shown as blocked with "Could not verify". So is one whose search does not agree with the project-wide search: an issue from another version in it, or an open issue of that version missing from it. A reply that is not in the expected form is a failed read too. A release is never left out and never shown as passing on a failed read. A row whose gate could not run at all is shown as blocked too. If the version list cannot be read, the page shows an error and no rows. Everything the board does shares one limit of 18 seconds: the permission check, the policy read, the searches and the history writes. Anything not read by then is treated as a failed read. If the permission check or the policy read is what ran out of time, the page shows an error and no rows.
- **No override on a row.** An override is recorded on one issue, in the Janus panel on that issue. The detail of a blocked row says where to record one only when an override could cover those failures. When none can, because a source could not be read, a stored policy value is not valid or overrides are off, it gives that reason instead.
- **When an override ends.** If an override's time runs out while the board is open, the board is read again, once, so the row, the summary and the next release stop saying it is covered.
- **Receipts.** A row is recorded like any other gate run: the project row as a project run, and a version row as a release run when its exact name is one Jira lists. **View checks** shows the receipt, the fingerprint of the stored gate record, as the issue panel's footer does. A release checked from the board and through the MCP tool is one stream of state changes with one receipt. The board passes on the version names it has just read, so recording asks Jira nothing more. A row that could not be recorded says so, and its verdict is not affected.

A project with no unreleased versions shows an empty state and the gate for all open work in the project.

## Receipts

A recorded verdict has a receipt. It is the fingerprint of the stored gate record: a SHA-256 over the target and scope, the time, the verdict, the raw verdict, the score, each rule's status, reason code and evidence ids, the override id, a hash of the policy, and a hash of the inputs the engine was given.

`evaluate-release-gate` returns it as `receipt`, with `stateSince` (when this state was first recorded) and `policyHash`. The panel shows it in the footer. The override audit comment cites the receipt of the blocked run it excuses.

**Which runs get a receipt.** A record is kept only for a target that exists, so storage cannot grow with what a caller types:

- an issue. Its release and service come from the issue itself.
- a whole project, when no service name is given.
- a release, when no service name is given and the project has a fix version with exactly that name. Janus asks Jira for the project's versions as the app. If Jira cannot answer, the run is not recorded.

Every other run returns the same verdict with `receipt: null` and a warning that says which runs get receipts. A made-up release tag or service name writes nothing.

What a receipt proves:

- The engine produced this verdict, and the app stored the matching record. A receipt is returned only after its record is stored.
- A receipt held outside the app, for example in the audit comment, no longer matches the record if a field it covers is edited.
- For most runs, the verdict can be reproduced. The record keeps the engine's inputs in a reduced form. `reproduce` in `src/policy/receipt.js` first checks the record against its own fingerprint, the stored inputs and policy against their own hashes, and that the inputs are for the record's target, time and scope. It then runs the engine on them again and compares the verdict, the score, the override, the policy and each rule. Inputs larger than 64 KiB are not kept. The record says so, and the fingerprint still covers their hash.

What it does not prove:

- Anything to someone who does not trust the app. A receipt is a fingerprint, not a signature. Nobody outside the app can check it.
- That a record was not rewritten as a whole, hashes included. The fingerprint has no secret in it. Only a receipt that was handed out earlier shows that.
- That Jira or Confluence held that data. The inputs are what the app read at the time.
- That the release is still in that state. A receipt describes one moment. The panel shows the current one.

An agent cannot make up a valid receipt. A receipt is only good if the matching record is in the app's storage, and only the engine writes there. This version records receipts and shows them. It does not yet have a tool that looks one up.

`policyHash` is the fingerprint of the policy a verdict used. `evaluate-release-gate` also returns `policyHashShort`, its first 12 characters, which is the value the panel footer and the policy page show. `get-policy-rules` returns the same two fields for the policy in effect. All of them come from one function on the one effective policy, so the panel, the policy page and the tools always agree. The **Janus policy** page shows the short form of the fingerprint of the policy in effect, so the two can be compared. When a stored value is not valid, both are the fingerprint of the policy with the default in that value's place. The rule for that value still blocks, and that is part of the receipt.

If the history store cannot be read or written, or does not answer within 3 seconds, the verdict is returned as usual with `receipt: null` and the warning "This run was not recorded." A storage failure never changes a verdict, never holds one up for long, and never produces a receipt.

## History

History is a log of state changes, not of runs. On each evaluation Janus compares the gate's state with the newest record for that issue or project. The state is the verdict, raw verdict, score, each rule's status, reason and evidence ids, the override and the policy. If the state is the same, nothing is written and the existing receipt is returned. If it differs, one record is written. Opening the panel many times costs one storage read each and no writes.

The History tab shows what changed between the two newest states: what was checked, the verdict, each rule's status, evidence added and cleared, the score, an override starting or ending, and a policy change. Under it is the list of state changes with the time, the verdict, the score, which surface saw the state first and the short receipt.

An issue has one history. Its release and service come from the issue, so if the issue is moved to another release or service, the next state says "Scope changed" before anything else. A project or a release has a history only for runs with no service name, so one history is never a mix of different services.

- **What is stored.** Issue keys, page ids, window ids, priorities, labels, status categories, fix version names, times, statuses, reason codes and the policy. No issue summary, page title, account id, approver name or override reason is stored in a run record.
- **How much.** The newest 50 records per issue, project or release. Older ones are deleted when a new one is written. A record cited by an override audit comment is kept for good. The storage key is made from a hash of the exact target, so two targets never share a key prefix.
- **Two runs at once.** Two evaluations that see a new state at the same moment can each write a record. Both records are kept and both receipts are good. The History tab shows them as one state change.
- **Who can read it.** The panel returns history only to a viewer who can see the issue, checked as that viewer. The issue comes from the Forge context. If Jira does not answer that check, nothing is returned and the tab says history could not be loaded. Evidence is listed by id, such as an issue key, as on every verdict. Summaries and titles are never stored, so they are never returned.
- **Workflow validator.** A validator run leaves the moved issue out of its own gate, so it answers a different question. It is not written to history, and the panel's history never shows it.
- **Rovo and MCP.** Both reach the same action handler, and the app has no reliable way to tell them apart. Both are recorded as `mcp`, shown as "Agent or MCP client".

## Architecture

- `manifest.yml`: the Jira issue panel (`janus-panel`), the Jira admin page (`janus-admin`), the Jira project page (`janus-board`), the workflow validator, the Rovo agent (`janus-agent`), the Rovo MCP server (`janus-mcp`) with its three tools, the seven function handlers, and the scopes. It also declares the `assets/` folder as a static resource (`brand-assets`). The panel, the admin page, the project page and the Rovo agent take their icon, `assets/janus.svg`, from it.
- `src/policy/`: pure logic, no Forge imports.
  - `engine.js`: the rules, score, verdict and override check. Engine version 2.
  - `defaults.js`: default policy, limits and the normaliser for stored policy.
  - `presets.js`: the Strict, Standard and Relaxed policy presets.
  - `inputs.js`: input allow-lists and the JQL and CQL builders.
  - `admin.js`: policy form parsing, strict validation, the change diff and the change history.
  - `audit.js`: the override audit comment in Atlassian Document Format.
  - `redact.js`: limits the evidence text a caller receives. Each evidence item has a kind (issue, page or window), and only issue keys are ever checked against a caller's access.
  - `receipt.js`: canonical JSON, the receipt fingerprint, the state, policy and input hashes, the reduced inputs, `diffRuns` and `reproduce`. Uses `node:crypto` and nothing else.
  - `panel.js`: what the gate screens show for a result: labels, card order, counts, times, the countdown and the lines of "what changed".
  - `board.js`: the release board: which versions it lists, the fields a row returns, and the row order, counts and wording the page shows.
  - `health.js`: the setup check: turns each probe result into a row with a status, one sentence and one fix.
- `src/policy/remedy.js`: fixed wording for refusal messages. Pure: no Forge imports.
- `src/lib/gate.js`: `runGate`, `recordOverride` and `runGatesForReleases`. The panel resolver and the MCP actions call the first two. The board resolver calls the third, which builds each row's engine input the same way `runGate` does. All read Jira and Confluence as the app. Each evaluates first, then records the run if its target exists and its state is new.
- `src/lib/history.js`: run records and the receipt index in Forge key-value storage, the 50-record limit, pinned records, the size guard on stored inputs and the 3-second budget.
- `src/lib/sources.js`: Jira and Confluence calls. Each read the gate uses returns `{ ok, items, error }` and does not throw. It also holds the version list for the board and the setup check's probes.
- `src/lib/store.js`: policy, policy change history and overrides in Forge key-value storage, and the setup check's storage probe.
- `src/resolvers/index.js`: the panel resolver: `evaluate`, `history` and `override`. It checks the viewer's access and permissions as the viewing user.
- `src/resolvers/admin.js`: the admin page resolver, including `healthCheck` for the setup check. Every call checks the Administer Jira permission as the viewer.
- `src/resolvers/board.js`: the release board resolver, `listGates`. It takes the project from the Forge context and checks Browse Projects as the viewer.
- `src/mcp/actions.js`: the three MCP action handlers. They run as the app and check the caller's permissions themselves.
- `src/workflow/validator.js`: the Jira workflow validator. It refuses a transition while the gate is BLOCK.
- `src/frontend/index.jsx`: the panel (UI Kit, native rendering). It calls the resolver and renders `GateDetail`.
- `src/frontend/gate-detail.jsx`: `GateDetail`, the body of a gate screen: verdict, notices, override strip, rule cards, history, footer and the override form. It calls nothing itself.
- `src/frontend/admin.jsx`: the Janus policy admin page with the setup check (UI Kit, native rendering).
- `src/frontend/board.jsx`: the release board (UI Kit, native rendering). It reuses the verdict block and `GateDetail`.
- `test/`: 982 tests covering the engine, inputs, the audit comment, redaction, the presets, the MCP actions and panel resolver against a fake Atlassian site, the policy admin page (`test/admin.test.js`), the workflow validator (`test/validator.test.js`), receipts (`test/receipt.test.js`), gate history (`test/history.test.js`), what the panel shows (`test/panel.test.js`), the panel rendered offline with stand-ins for the UI Kit components (`test/render.test.js`), the release board and its resolver (`test/board.test.js`), the setup check (`test/health.test.js` and `test/health-probe-throws.test.js`), the board and the admin page's setup check rendered offline (`test/screens.test.js`), and what the build script decides about resources and icons (`test/manifest-resources.test.js`). `test/fixtures/` holds the results engine version 1 gave, which version 2 must still give. The same situations are run with history working, switched off and failing, and must give the same verdict each time.
- `scripts/lint-local.mjs`: offline lint and manifest check. `scripts/bundle-check.mjs`: offline build with the Forge CLI's bundler, and a check that every icon named in the manifest is a file in a declared resource. It fails if there is no screen to bundle. `scripts/manifest-resources.mjs`: the rules that check uses. `scripts/seed_demo.sh`: demo data.

## Setup

Requires Node 22.12 or later (see `engines` in `package.json`) and `@forge/cli` 13.3.0 or later.

1. Install the Forge CLI:

   ```bash
   npm install -g @forge/cli@latest
   ```

2. Install the project dependencies. The repo also pins `@forge/cli` as a dev dependency, so `npx forge` works after this step.

   ```bash
   npm install
   ```

3. Run the offline gate. It runs the tests, the Forge CLI's linters, and a build of the backend and the panel with the Forge CLI's bundler. It does not need a Forge login.

   ```bash
   npm run gate
   ```

4. Log in to Forge:

   ```bash
   forge login
   ```

5. Register the app under the name Janus. This replaces the placeholder app ID in `manifest.yml` with your own. If you leave the name out, the command asks for one.

   ```bash
   forge register Janus
   ```

6. Run the Forge linter:

   ```bash
   forge lint
   ```

7. Deploy to the development environment:

   ```bash
   forge deploy
   ```

8. Install on your site. Janus is one installation that covers Jira and Confluence and shares one storage. Install it in Jira first, then add the Confluence connection to the same installation. The runbook rule reads Confluence, so without the Confluence connection every release is BLOCKED.

   ```bash
   forge install --site <site>.atlassian.net --product jira
   forge install --site <site>.atlassian.net --product confluence
   ```

   On a site that already has Janus, use `forge install --upgrade` for Jira instead of the first command. Never install the app in Confluence alone. A separate Confluence-only installation gets its own empty storage, so the Jira panel and the MCP tools would not see the same data.

### Production deploy and the installation link

An installation link for other sites needs a production deploy.

```bash
forge deploy -e production
```

Then in the [developer console](https://developer.atlassian.com/console/myapps/) open the app, go to Distribution, turn sharing on, and copy the installation link. See [Start sharing your app](https://developer.atlassian.com/platform/forge/distribute-your-apps/#start-sharing-your-app).

## Enable the MCP tools for external clients

External MCP access is off by default. A site or organization admin turns it on, per site:

1. Open admin.atlassian.com.
2. Go to Apps, then Sites, then your site, then Connected apps.
3. Select the app and open its app details. It is listed under the name it was registered with, Janus if you followed the setup steps.
4. Under Tools, turn on the three tools.
5. Each person who calls the tools from an external client must have authorised the app for their own Atlassian account (it appears under their Connected apps once they have). Without that, Janus cannot check their access as them and refuses the call with a message saying to authorise the app. This is an Atlassian requirement for remote calls made as a user, and it is not yet confirmed on a live site.

The `rovo:mcp` module is a Preview feature. If the menu names differ, check the [Atlassian reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/).

## Connect Claude Code

`<appId>` is the UUID at the end of `app.id` in `manifest.yml`, after `ari:cloud:ecosystem::app/`:

```bash
claude mcp add --transport http janus https://mcp.atlassian.com/forge/<appId>
```

Then run `/mcp` inside Claude Code and authenticate.

To make `/janus-check` available, install the skill from `SKILL.md` in this repo. Run these commands from the root of this repo.

To install it for yourself:

```bash
mkdir -p ~/.claude/skills/janus-check
```

```bash
cp SKILL.md ~/.claude/skills/janus-check/SKILL.md
```

To share it with one project only, copy `SKILL.md` to `.claude/skills/janus-check/SKILL.md` inside that project.

## Ask in Rovo chat

Janus also runs as a Rovo agent, named Janus. In Rovo chat inside Jira or Confluence, ask whether a release is clear to ship. If you are looking at a Jira issue, the agent is told to use that issue's key. Otherwise it asks for an issue key or a project key.

The agent can call `evaluate-release-gate` and `get-policy-rules` only. It has no override tool, by design. The verdict still comes only from the deterministic gate, and the agent reports it. Rovo must be available on the site.

Conversation starters:

- Is this release clear to ship?
- What is blocking this release?
- What are the Janus policy rules?

## Enforce in a Jira workflow

A Jira admin can add the validator "Janus release gate" to a workflow transition. While the gate for the issue being moved is BLOCKED, the validator tells Jira to refuse the transition, with a message giving the score, the blocking rules and up to three item keys per rule. The message never contains issue summaries or page titles.

Put it on the transition that means "ship", such as Done to Released, not on one that ordinary work uses, such as a shared Done or Create. The gate looks at the whole release, or the whole project when the issue has no fix version, and at anything linked to the issue. So on a shared transition every issue in the release is held back while any blocker is open.

An issue never blocks its own transition, so a single open blocker can still be closed. The panel and MCP tools still count it. Under the default policy, which allows no open blockers, two open blockers on a shared transition hold each other back. The ways out are an audited override, removing the blocker label, changing the priority, or moving the validator to the ship transition.

WARN and CLEAR TO SHIP let the transition through, and so does an audited override recorded in the issue panel. A new failure the override does not cover refuses the transition again.

The validator fails closed. If the gate cannot be run or takes longer than 15 seconds, it answers "refuse". It also refuses when a source cannot be read, unless the `failClosed` policy setting is off. What is not yet confirmed on a live site is listed under "Known limits".

The gate is read as the app, so the result does not depend on who moves the issue.

To add it, open the workflow editor, select the transition, add a validator and choose "Janus release gate". No configuration is needed. To stop enforcing it, remove that validator from the transition in the same editor. Menu wording in Jira can differ.

`jira:workflowValidator` with a function is a Preview feature in Forge ([Atlassian reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/jira-workflow-validator/)). It is not yet confirmed on a live site for team-managed projects, so use a company-managed project if the validator is not listed.

## Policy configuration

Policy has three layers, lowest to highest:

1. Built-in defaults.
2. The `JANUS_POLICY` Forge variable, a JSON object.
3. The policy saved in app storage under `policy:v1`. A Jira administrator edits it on the Janus policy page, see below.

Keys and defaults:

| Key | Default | Meaning |
|---|---|---|
| `maxOpenBlockers` | `0` | Open blocker issues allowed before BLOCK. |
| `blockerPriorities` | `["Highest", "Blocker"]` | Priorities that count as blockers. |
| `blockerLabels` | `["security-critical"]` | Labels that count as blockers. |
| `blockOnActiveP1` | `true` | Active P1 incident blocks. |
| `warnOnActiveP2` | `true` | Active P2 incident warns. |
| `requireRollbackRunbook` | `true` | No runbook found blocks. |
| `maxStaleDocDays` | `30` | Runbook older than this many days warns. |
| `allowOverrides` | `true` | Allow audited overrides. |
| `maxOverrideHours` | `72` | Longest override, in hours. |
| `allowMcpOverrides` | `true` | Allow `record-gate-override` through MCP. Set to `false` to allow overrides from the Jira panel only. |
| `failClosed` | `true` | Unreadable sources block instead of warn. |
| `checkIncidents` | `true` | Run the incident rule. Turn off on a site with no incident issue type. |
| `incidentProjectKeys` | `[]` | Projects to search for incidents. Empty means all projects. |
| `incidentIssueTypes` | `["Incident", "[System] Incident"]` | Issue type names that count as incidents. |
| `freezeWindows` | `[]` | Change freeze windows. Up to 20 items, each `{ "id", "name", "from", "to" }`. An active window blocks. |
| `maxUnfinishedIssues` | `null` | Open issues allowed in a release before BLOCK. `null` turns the rule off. A whole number from 0 to 1000. |

Invalid values fall back to the default for that key. The gate then returns a `POLICY_CONFIG` warning, so a bad edit cannot loosen the gate without notice. The two exceptions are `freezeWindows` and `maxUnfinishedIssues`: an invalid value there blocks the gate with `POLICY_INVALID`, see "How the gate decides". A `JANUS_POLICY` value that is not a JSON object cannot be read, so nothing in it is applied. It does not switch the two exceptions off: both block with `POLICY_INVALID` until the variable is corrected. Saving the Policy tab stores an unfinished-work limit, which ends that one block; the change freezes stay blocked until the variable is corrected. Every verdict carries a `POLICY_CONFIG` warning that says the variable could not be read. Every other key keeps its strict default. A stored policy record that is not an object is handled the same way: both settings block, and the warning says the stored policy could not be read. A Jira admin repairs it on the policy page: Save policy repairs the record and the unfinished-work limit, and the change freezes are then cleared on the Change freezes tab. Reset to defaults does both at once.

A freeze window:

- `id`: lower-case letters, digits and dashes, up to 32 characters, unique in the list. On the policy page the app creates it on the server, from the name, the time and the window's own values. The page never chooses an id. A window written by hand in the `JANUS_POLICY` variable carries the id you give it.
- `name`: letters, digits, spaces, dots, dashes and underscores, up to 60 characters.
- `from` and `to`: UTC instants written with a `Z`, such as `2026-12-20T00:00:00Z`. Times with an offset or with no zone are rejected. That includes `+00:00`: write `Z`. `from` must be before `to`, and a window lasts 366 days at most.
- No other fields. A window with an extra field is rejected.

Example. Set a 14-day runbook limit, then redeploy:

```bash
forge variables set JANUS_POLICY '{"maxStaleDocDays":14}'
forge deploy
```

### Edit the policy in Jira

A Jira administrator edits the policy on the Janus policy page. Open Jira settings (the cog), then Apps. Janus policy is in the sidebar. The menu wording can differ by Jira version.

The page opens with the setup check (see [Setup check](#setup-check)). Under it are three tabs: Policy, Change freezes and Change history.

On the Policy tab the settings are grouped as Blockers, Incidents, Runbook, Release scope, and Overrides and failures. Use Save policy to save, or Reset to defaults. Reset asks for confirmation first. Save policy never changes the change freeze windows. The app keeps the windows it has stored at that moment and ignores any in the request, so a page that was loaded before another admin added a window cannot delete it. That holds when the stored windows are not valid too. Save policy leaves them exactly as they are, so the gate keeps blocking with `POLICY_INVALID`. The unfinished-work limit is different, because it is a field on the form you are saving: a valid value saved over an invalid one replaces it, the field is marked until then, and the change is recorded.

- **Presets.** Strict, Standard and Relaxed fill the form. Nothing changes until you click Save policy, and the save goes through the same validation and change history as any other. Standard is the defaults. Strict sets a 14-day runbook limit, a 24-hour override limit and overrides from the Jira panel only. Relaxed allows one open blocker with a warning, makes the runbook optional with a 90-day limit, stops warning on P2 incidents and keeps overrides to the Jira panel. No preset turns `failClosed` off. A preset does not change the incident type and project names, the change freeze windows or the unfinished-work limit.
- **Change freezes.** Add, edit and delete windows on the Change freezes tab. Each change is sent as one operation and applied to the windows as stored at that moment, so a page that was loaded earlier cannot undo another admin's change. Each change is recorded. Editing a window's name or times gives it a new id, so an override recorded for the old window no longer covers it. Saving a window unchanged keeps its id. Times are entered and shown in UTC. They are not converted to your time zone. If the stored change freezes cannot be read, the tab shows that instead of the list, and says every gate is blocked. It offers one action, Clear change freezes, which asks for confirmation, removes them all and is recorded. Adding, editing and deleting are refused until then. Clearing is only accepted while the stored value is not valid.

- **Save is strict.** One invalid value rejects the whole save, and that field is marked. Numbers have ceilings: `maxOpenBlockers` up to 100, `maxStaleDocDays` up to 3650, `maxOverrideHours` up to 720, `maxUnfinishedIssues` up to 1000. Lists hold up to 50 names, and `freezeWindows` up to 20 windows.
- **Checked on every call.** Each resolver call checks the Administer Jira global permission for the viewer, on the server.
- **History first.** Each change is written to the change history before the policy itself is written. An entry gives the time, who made the change, and each setting's old and new value. For freeze windows it says which window was added, changed or deleted. When a save, a clear or a reset replaces a stored value that was not valid, the entry says so, even if the new value is the default. This is the record of the moment a gate blocked by `POLICY_INVALID` stops blocking. The entry gives the invalid value's type and, for a list, its length. It never repeats the value. Each change is stored as its own record, so two admins saving at once both leave an entry. Entries are never deleted. The page shows the newest 20.
- **Reset.** Reset to defaults removes the stored policy, so the `JANUS_POLICY` variable and the built-in defaults apply. It is the one action that deletes every stored change freeze window at once, and the confirmation says so. The reset is recorded in the history when it changes any value or replaces an invalid one.
- **Next run.** A saved policy applies to the next gate run.

The `get-policy-rules` tool returns the policy with every key above, `version: 2` for the engine version, and `policyLastChangedAt`: the time of the latest recorded change, or `null`. `invalidStoredKeys` names stored values that were not valid. `blockingStoredKeys` names the ones among them that block the gate. The policy itself is readable by any caller of that tool, because it explains why a release blocks. The change history is for Jira administrators only.

### Setup check

The setup check is the first section on the Janus policy page. It runs when the page opens, and again when you click **Run setup check again**. It answers one question: can the app read what a gate needs? When a gate says "Could not verify", this is where to look.

Each row has a status, one sentence and, when something is wrong, one fix. A row says a failed source blocks gates only where the policy blocks. With "Block when a source cannot be read" turned off it says gates warn.

| Row | What it does | When it is not OK |
|---|---|---|
| Jira search | Searches for one open issue, as the app. | Failed: every gate is blocked. |
| Confluence search | Runs the gate's runbook search with no service, as the app. | Failed: add the Confluence connection to the installation. |
| Rollback runbook | Looks at what that search found. It is the gate's own runbook read, not a copy of it. | Failed when policy requires a runbook and none is found. Check when the freshest page is older than the limit. |
| Incident issue type | Looks up the issue types named in policy, then runs the incident search for one result. | Check when no such type exists. Failed when incident projects are set and no type is visible, or a read fails. Not checked when the incident check is off. |
| Permission lookup (MCP and Rovo) | Finds one project you can browse, asked as you. Then asks Jira about your own account on it, as the app. This is the fallback the MCP tools use when a caller's own check cannot answer. | Check when the lookup fails or answers without your account: callers are still checked as themselves, and a caller who has not authorised the app may be refused. Check when there was no project to test with. Failed only when Forge gave no account. |
| App storage | Writes one test record, reads it back and deletes it. | Failed, naming the step. |
| Stored policy | Loads the policy as a gate would. | Failed when a stored value blocks every gate. Check when a default is in use for an invalid value. |
| Policy fingerprint | Shows the short fingerprint of the policy in effect. | Check when it cannot be computed. |
| External MCP access | Nothing. The app cannot detect this setting. | Always "Not checked". It points to "Enable the MCP tools for external clients". |

- **Admins only.** The check is a resolver call like the others on this page. It checks Administer Jira as the viewer, on the server, before any probe runs.
- **Your account comes from Forge.** The setup check's permission test is asked about the account in the Forge context (`context.principal.accountId`). Nothing in the request can name another account.
- **Status codes only.** A failed probe reports the HTTP status, or "request failed". It never returns a response body, an issue, a page title, a project name or an account id.
- **The test record is removed.** The storage probe deletes its record whichever step failed. If the delete itself fails, the row says so.
- **Permission lookup.** If the row is a Check, only the fallback lookup failed (it needs the app to hold Administer Jira or Administer Projects, which many sites do not grant). MCP and Rovo callers are checked as themselves first, so they are served. A caller who has not authorised the app is refused with a message saying to authorise it. Reinstalling Janus does not change this. The Jira panel, the release board and the workflow validator do not use the lookup.

## Security notes

- **One verdict for everyone.** The gate always reads Jira and Confluence as the app (`api.asApp()`), from the panel and from MCP. The verdict does not depend on what one person can see, so a hidden issue cannot turn a BLOCK into a PASS. Who may ask does depend on the caller: see below.
- **The app can see more than the caller, so text is checked per caller.** Every caller gets the verdict, score, rule statuses, issue keys, severities and links. Links are permission-checked by Jira and Confluence when opened. An issue summary is returned only when that caller can see that issue. Both the panel and the MCP action ask Jira as the caller (an issue fetch, which applies Browse Projects and issue security); the MCP action does this for up to 10 evidence issues, and a clear "not visible" there is final. Only the gated issue itself may fall back to the app-side lookup when that call cannot answer. Then the verdict is served, but evidence summaries, the override reason and who recorded it are withheld (`evidenceRedacted: true`), because the lookup answers at project level. An evidence issue whose own check errors is withheld with no fallback. Issue security levels are respected by both. Confluence page titles are never returned. A runbook link is built from the page id alone, because the link Confluence supplies carries the page title in its path. Change freeze window names and times are policy, which any caller can read, so they are always returned. A window id is never sent to a Jira permission check. `evidenceRedacted: true` means something was withheld.
- **MCP callers must be identified.** The caller's account ID is taken only from the Forge invocation context, never from the request payload. A caller with no account ID, a caller who cannot see the gated issue or lacks Browse Projects on the gated project, and a caller whose permission checks fail are all refused with `verdict: BLOCK`. A caller who has not authorised the app for their account gets a message saying to do so.
- **Fail closed.** An unreadable or oversized source is a BLOCK by default. Any error in an MCP call returns `verdict: BLOCK`. Error messages name the source and the HTTP status only.
- **Override permission.** In the Jira panel the viewer needs Edit Issues on the issue, checked as the viewer. Through MCP the bar is higher, because the agent being gated can reach that tool: the caller needs Administer Projects, and `allowMcpOverrides: false` turns the tool off. The override is always computed from the issue's own scope.
- **Overrides are scoped, audited and time-boxed.** Each override applies to one issue key, covers only the failures listed in it, and lasts 1 to `maxOverrideHours` hours. The audit comment is posted before the override is saved. If the comment fails, nothing is saved. If saving fails, the gate stays closed. Expired records stay in storage as the audit trail.
- **The approver is free text.** The code does not check that the named approver is the caller. The audit comment therefore also mentions the Jira user who recorded it. The stored record carries that account ID as `recordedBy`. A verdict returns `override.recordedBy` and `override.reason` only to a caller whose access to the gated issue was confirmed.
- **Input allow-listing.** Project keys, issue keys, service names and release tags are checked against patterns before they reach JQL or CQL. Values are also quoted. Issue types go into JQL by numeric ID. The panel takes its issue key from the Forge context, not from the browser.
- **The release board is checked per project and returns keys only.** The project is taken from the Forge context of the page, not from the browser. The viewer must hold Browse Projects on it, checked as the viewer before anything is read as the app. Rows carry verdicts, scores, rule messages, issue keys and links to those issues. They carry no issue summary, no page title and no page link, so no per-issue check is needed. A version is searched by numeric id.
- **The setup check is for Jira admins and reports status codes only.** It checks Administer Jira as the viewer on every call. It tests the permission lookup with the admin's own account, taken from the Forge context. A failed probe returns the HTTP status and nothing from the response.
- **Gate history holds no text a person wrote.** Run records keep keys, ids, statuses, reason codes, times and the policy. They hold no issue summary, page title, account id, approver name or override reason. The panel returns history only to a viewer who can see the issue. A history failure never changes a verdict.
- **No payloads in logs.** The app logs error names and HTTP status codes only. Response bodies are not logged or returned.
- **Scopes and why.**
  - `read:jira-work`, `write:jira-work`: search issues, read fields and issue types, read a project's versions for the release board, find one project the admin can browse for the setup check, check the viewer's access and permission (including the Administer Jira check on the admin page and the Browse Projects check on the release board), and post the override audit comment.
  - `read:confluence-content.summary`, `search:confluence`: CQL search for runbook pages. The code reads page ids, titles and dates.
  - `read:jira-user`: the caller permission checks on the MCP path (Browse Projects, Administer Projects), and the setup check's test of that lookup.
  - `storage:app`: policy, policy change history, override records, gate run records and the receipt index. The setup check writes and deletes one test record.

## Known limits

- The gate sees only what the app can see. An issue security level, Jira Service Management project permissions, or a Confluence space restriction that excludes the app hides those items from the gate.
- The MCP permission checks first ask Jira as the calling user (`mypermissions`), which needs no admin right for the app. If that cannot answer or says no, they use Jira's "find users with permissions" lookup as the app, which needs Administer Jira or Administer Projects. If neither can confirm the permission, MCP calls are refused. The Jira panel does not depend on either.
- Checking as the calling user from an external MCP client needs that user to have authorised the app (Atlassian's documented requirement; without it the call can fail). Janus then refuses and says to authorise the app, unless the app-side lookup can confirm, in which case the verdict is served without evidence summaries, the override reason or the recorder. Not yet confirmed on a live site.
- A project-level gate (`projectKey` only) asks Jira whether the caller has Browse Projects on the project, which Jira answers true if they could browse any issue in it. On sites where Browse is granted to Reporter or to portal customers, someone who can see only their own issues can gate the whole project and receive every blocker's key, severity and link. Summaries are still withheld issue by issue. The release board behaves the same way.
- The `rovo:mcp` module is a Preview feature and may change.
- With `incidentProjectKeys` empty, the incident search covers every project the app can see.
- Issue keys, severities and the verdict are returned even for issues whose summary is withheld.
- Incident matching uses labels and components, not the "Affected services" field.
- Change freeze windows apply to every project on the site and block. They cannot be limited to some projects, set to warn only, or made to repeat.
- Only the first fix version of an issue is used. An issue in two releases is checked against the first one. A fix version name is compared and shown without control characters, up to 255 characters.
- An override for a change freeze is bound to the window's id. Editing the window's name or times makes a new id, so the gate blocks again and a new override is needed.
- The policy is stored as one record. Two saves in the same instant can still overwrite one another. Both are recorded in the change history.
- Receipts and history have not run on a live site yet. They are covered by offline tests against a fake key-value store, including its failures.
- Nothing in this version looks a receipt up on request. Receipts are recorded, returned and shown.
- Run records have no expiry. An issue or project that is never gated again keeps its records, up to the newest 50 and any that an override comment cites.
- History lists states in the order they were written. Two evaluations that each record a different change at the same moment can be listed in either order. The verdict is not affected.
- If storage is slow, a run comes back without a receipt after 3 seconds. A write that was already under way can still land afterwards. The record is then in storage, and the next run with the same state returns its receipt.
- A release gate asks Jira for the project's fix versions once more than a project gate does, to decide whether the run is recorded. The release board does not: it has just read them.
- The release board checks at most 15 unreleased versions per project: the first 15 by release date, then name. The page says when there are more. Release or archive old versions to bring the rest onto the board.
- A release row on the board cannot be overridden. An override is recorded on one issue, in the Janus panel.
- The board has no cooldown. Each time someone opens it or clicks Re-run all gates it makes up to 16 issue searches as the app. Those count against the app's rate limit, which the workflow validator shares, and the validator refuses a transition when its own read fails. Many board loads at once could therefore refuse transitions for a while.
- A board row has a receipt but no history tab. A row whose version name is not exactly a name Jira lists, or that could not be recorded inside the board's time budget, has no receipt and says so.
- The board shows the release date Jira holds and Jira's own "overdue" flag. Dates are not converted.
- The release board and the setup check have not run on a live site yet. Three things are not confirmed there: that Jira passes the project key to the board's resolver, that searching by a version's numeric id returns that version's issues, and that the links to a version and to the Releases page open the right pages. If the project key is missing the board shows an error. It never guesses a project. A version's search is checked against the project-wide search, so a wrong or short answer blocks the row instead of clearing it. That check is skipped when the project-wide search itself fails, which it does for a project with more than 1,000 open issues. A version's row then rests on Jira reading `fixVersion = <id>` as a version id and not as a version name. If Jira did not, and returned nothing, the row would show as clear.
- If Jira's search ever returns an issue without its key or the fields that were asked for, that read counts as failed, and every gate on every surface says "Could not verify" until it stops. This follows Jira's documented reply and has not been seen on a live site.
- The setup check cannot detect whether external MCP access is switched on. That row always says "Not checked".
- The workflow validator has not run on a live site yet. Whether Jira refuses the transition and shows the message as described, and what Jira does if the validator function cannot be reached or times out at the platform level, are not documented. Treat enforcement as best effort until confirmed.
- The icon has not run on a live site yet. Two things are not confirmed there: that Forge deploys a static resource that holds only an SVG file, and that the issue panel, the admin page, the project page and the Rovo agent each show it. Where an icon cannot be loaded, Atlassian shows a generic one.
- On a transition shared by ordinary work, two or more open blockers hold each other back under the default policy (see "Enforce in a Jira workflow").

## Judges

Installation link: <paste link here>

**What you need.** A Jira Cloud site where you are an administrator, with Confluence on the same site. Jira Service Management, Rovo and Claude Code are optional.

**Install.**

1. Open the installation link above and click **Get app**.
2. Choose your site. Jira is the required app. Tick Confluence as well, then click **Install**.
3. If Confluence shows "Installation failed", click **Install** again.

This is one installation that covers Jira and Confluence on your site, and both share the same storage. Without the Confluence connection, every release shows BLOCKED, because the runbook rule cannot read Confluence.

**Check the install.** Open Jira settings (the cog), then Apps, then **Janus policy**. The **Setup check** at the top runs by itself. "Confluence search: Failed" means the Confluence connection is missing from the installation. "Rollback runbook: Failed" and "Incident issue type: Check" are expected on a new site, and steps 2 and 3 below clear them. Every other row that checked something should say OK.

**Test it in five minutes, no script needed.**

1. Open an issue in a Jira software project. Pick one with no fix version, no component and no `service:` label, so the gate checks every open issue in the project and accepts any runbook page. Add the Janus panel to the issue: open the Apps menu (the grid icon under the issue title), then choose **Janus release gate**. Janus does not appear on an issue until you do this, once per issue. Jira's wording can differ. The panel evaluates when it opens. On a clean site it shows BLOCKED. The runbook rule says "No rollback runbook found in Confluence." One line under the verdict says what was checked.
2. In Confluence, create and publish a page with "runbook" in its title, for example "Rollback runbook". Confluence search can take about a minute to index a new page. Back on the Jira issue, click **Re-run gate**. The runbook rule passes.
3. If the site has no Jira Service Management incident issue type, the incident rule shows WARN ("Incidents were not checked"). To clear it, open Jira settings (the cog), then Apps, then **Janus policy**. Turn off **Check incidents** and click **Save policy**. The change appears on the **Change history** tab, with who made it and when. Click **Re-run gate**. The panel shows CLEAR TO SHIP with a score of 100/100. On a site that has the incident issue type, skip this step. If the project has open issues with priority Highest or Blocker, the gate blocks on them. That is the gate working.
4. Block it. Open another issue in the same project that is not Done, and add the label `security-critical`. Go back to the first issue and click **Re-run gate**. The panel shows BLOCKED, score 60/100, 1 failing, with a link to the labelled issue. The **History** tab shows what changed.
5. Override it. The **Record override** button appears only while the gate is BLOCKED and you hold the Edit Issues permission on the issue. Click it. In the form, enter an approver name, choose how long the override lasts (up to 72 hours by default), and give a reason of 10 or more characters. Click **Record override**. The panel becomes CLEAR TO SHIP (OVERRIDDEN) and shows the time left. The raw verdict stays BLOCK. An audit comment is posted on the issue. It lists exactly what the override covers and cites the receipt of the blocked run.
6. Show that the override is scoped. Add the label `security-critical` to a third open issue, then click **Re-run gate** on the first issue. It shows BLOCKED again, because an override never covers a new failure.
7. Clear it. Move the labelled issues to Done, or remove the label. Click **Re-run gate**.

**Optional: the release board.** In the project, open **Release gates**. It is not added to the project's navigation for you. If it is not listed, click **+** next to the project's tabs, choose **Apps**, then **Release gates**, then **Add to navigation**. The wording can differ. With no versions it shows an empty state and the gate for all open work in the project. Create two versions in Releases. Add the label `security-critical` to an open issue and set its fix version to the first version. Click **Re-run all gates**. The first version shows BLOCKED. The second does not. **View checks** shows the same checks as the issue panel, with issue keys in place of summaries.

**Optional: Rovo chat.** Open Rovo chat and choose the Janus agent. Ask "Is this release clear to ship?" and give the issue key. It reports the same verdict. It cannot record an override.

**Optional: Claude Code through MCP.**

1. Turn on the three tools for external clients. See "Enable the MCP tools for external clients" above.
2. Connect Claude Code and install the skill. See "Connect Claude Code" above.
3. Run `/janus-check <ISSUE-KEY>` with the key of the issue you tested. While an uncovered `security-critical` issue is open in the project, it reports BLOCK and stops before any pull request. After step 7 it reports PASS.

Through MCP, recording an override needs the Administer Projects permission.

**Full demo data.** For the three seeded releases (BLOCK, WARN, PASS), see `DEMO_SCRIPT.md` and `scripts/seed_demo.sh`, which needs an Atlassian API token, `curl` and `jq`.

## Demo data

`scripts/seed_demo.sh` creates three release scenarios in an existing Jira software project and Confluence space:

- Payments v2.4.0: BLOCK, because it has an open security-critical bug.
- Checkout v2.4.1: WARN, when its runbook is stale. A fresh seed gives PASS on all three runbooks, because the script cannot back-date a page. For SHIP-3 to show WARN, do the stale checkout runbook setup step in "Before recording" in `DEMO_SCRIPT.md` first.
- Search v2.5.0: PASS.

Set the environment first. Never commit a real token.

```bash
export JIRA_SITE=yoursite.atlassian.net
export ATLASSIAN_EMAIL=you@example.com
export ATLASSIAN_API_TOKEN=<your-api-token>
./scripts/seed_demo.sh
```

Optional variables: `SHIP_PROJECT` (default `SHIP`), `CONFLUENCE_SPACE` (default `REL`), `TASK_TYPE` (default `Task`), `BUG_TYPE` (default `Bug`). The script needs `curl` and `jq`. It labels everything `janus-demo`. It refuses to run while labelled issues exist. To reseed, delete them first. See `DEMO_SCRIPT.md` for the reset steps.

## Name

Janus is the Roman god of gates and transitions, shown with two faces.

## License

MIT. See `LICENSE`.
