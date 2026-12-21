# Janus demo script

A recording script for YouTube. Main take runs 3:50. Three optional inserts add 0:30, 0:20 and 0:20. With all three the video runs 5:00, so use at most two to stay under five minutes.

Keys such as SHIP-1 are placeholders. The real keys come from the output of `scripts/seed_demo.sh`. Use the keys it prints.

## Before recording

- [ ] **Add the Janus panel to each issue.** Janus is not on an issue until it is added. On each issue you will show (the three release keys and the security bug), open the Apps menu (the grid icon under the issue title), then choose **Janus release gate**. Do it once per issue, before recording.
- [ ] **Seed run.** Set `JIRA_SITE`, `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN`, then run `./scripts/seed_demo.sh`. Write down the three release keys and the security bug key it prints.
- [ ] **Stale checkout runbook.** Required for SHIP-3 to show WARN: a fresh seed gives PASS on all three runbooks. The seed creates the three runbooks at the same moment, so they all get the same age. A single limit treats them the same. Choose one setup:
  - **Option A: short limit.** Run the seed at least 2 days before recording. Set the limit to 1 day:

    ```bash
    forge variables set JANUS_POLICY '{"maxStaleDocDays":1}'
    forge deploy
    ```

    You can also set the 1-day limit on the Janus policy page in Jira, instead of the `forge variables` command. That way no redeploy is needed.

    With a 1-day limit, the payments and search runbooks also go stale. On the day of recording, edit the "Payments rollback runbook" and "Search rollback runbook" pages in Confluence (any edit). That makes them fresh, so payments clears after the bug is fixed and search passes.
  - **Option B: default limit.** Keep the default of 30 days. The seed cannot back-date a page. Delete the seeded "Checkout rollback runbook" page, and make sure the only checkout runbook page left is more than 30 days old. Search keeps its fresh runbook and passes.
- [ ] **Incident issue type.** The site needs a Jira Service Management incident issue type (`Incident` or `[System] Incident`). Without one, every release shows WARN. If the site has none, turn off Check incidents on the Janus policy page.
- [ ] **App installed.** One installation covers Jira and Confluence on the site. Install Jira first, then add Confluence to the same installation. Never install in Confluence alone. On the site:

  ```bash
  forge install --site <site>.atlassian.net --product jira
  forge install --site <site>.atlassian.net --product confluence
  ```

- [ ] **MCP tools enabled.** In admin.atlassian.com, go to Apps, Sites, your site, Connected apps. Select the app, open its app details, and turn on the three tools under Tools. The app is listed under the name it was registered with, Janus if you followed the setup steps in the README. If the menu names differ, check the current Atlassian documentation.
- [ ] **Claude Code connected.**

  ```bash
  claude mcp add --transport http janus https://mcp.atlassian.com/forge/<appId>
  ```

  Then run `/mcp` in Claude Code and authenticate.
- [ ] **Rules for the video.** Under five minutes, public on YouTube, in English. No copyrighted music. No third-party logos or trademarks on screen unless you have permission: keep other apps, bookmarks and desktop icons out of frame.
- [ ] **Browser.** Logged in to the Jira site, with the SHIP board open.
- [ ] **Jira administrator.** Only if the Policy page insert is recorded. The Janus policy page is listed only for Jira administrators.
- [ ] **Dry run.** Run `/janus-check <payments key>` once. Confirm BLOCK and that the output shows the bug summary, not only its key. The summary appears only if the Claude Code user can browse that bug in Jira.

## Timeline

| Time | Beat | On screen |
|---|---|---|
| 0:00-0:15 | Hook | Claude Code prompt |
| 0:15-0:30 | Setup | SHIP board, three releases |
| 0:30-1:00 | Terminal gate: BLOCK | `/janus-check SHIP-1` |
| 1:00-1:30 | Jira panel: BLOCKED | SHIP-1 issue panel |
| 1:30-1:55 | Resolve the bug | SHIP-2 moved to Done |
| 1:55-2:20 | Re-run the gate | SHIP-1 panel, Re-run gate |
| 2:20-2:50 | Middle state: WARN and PASS | SHIP-3 (WARN), then SHIP-4 (PASS) |
| 2:50-3:30 | Terminal PASS, open the PR | `/janus-check SHIP-1`, then the PR |
| 3:30-3:50 | Close | README install link |
| Optional, +0:30 | Audited override | Override form on SHIP-1 (separate take, see below) |
| Optional, +0:20 | Policy page | Janus policy page, change a threshold (see below) |
| Optional, +0:20 | Rovo agent | Rovo chat, Janus agent on SHIP-1 (see below) |

## Beats

### 0:00-0:15 Hook

On screen: Claude Code, prompt "Ship the payments release, v2.4.0."

Narration: "Claude Code can write code and open a pull request. It should not ship a release with an open security bug. Janus checks that first."

### 0:15-0:30 Setup

On screen: SHIP board with three release issues: payments, checkout and search.

Narration: "Three releases. Payments v2.4.0 has an open security bug in the same fix version. Checkout and search are the other two."

### 0:30-1:00 Terminal gate: BLOCK

On screen: Terminal. Run `/janus-check SHIP-1`. Show the BLOCK output: score 60/100, NO_OPEN_BLOCKERS, evidence line for SHIP-2.

Narration: "Claude Code runs the gate through the Janus MCP tool. The verdict comes from fixed rules. No model decides it. An open security bug blocks the release, so Claude Code stops. No pull request is opened."

### 1:00-1:30 Jira panel: BLOCKED

On screen: SHIP-1 issue. The Janus panel shows a red BLOCKED banner, score 60/100, and the evidence table. Click the link to SHIP-2.

Narration: "The same verdict shows in the Jira issue panel. The evidence table links to the bug that blocks the release."

### 1:30-1:55 Resolve the bug

On screen: Open SHIP-2. Move it to Done.

Narration: "The bug is fixed. I move it to Done."

### 1:55-2:20 Re-run the gate

On screen: Back on SHIP-1. Click Re-run gate. The banner changes to CLEAR TO SHIP.

Narration: "Re-run the gate. The blocker rule passes. The runbook is fresh. The release is clear."

### 2:20-2:50 Middle state: WARN and PASS

On screen: Open SHIP-3 (checkout). Amber WARN banner. The runbook row says it is older than the limit. Then open SHIP-4 (search). Green CLEAR TO SHIP.

Narration: "Checkout is the middle state. Its rollback runbook is older than the limit, so the gate warns. Search has a fresh runbook and no blockers, so it passes."

### 2:50-3:30 Terminal PASS, open the PR

On screen: Terminal. Run `/janus-check SHIP-1`. The output shows PASS. Claude Code opens the pull request. Use a throwaway repository for this part.

Narration: "Back in the terminal, Claude Code runs the check again. The verdict is PASS. Now Claude Code opens the pull request."

### 3:30-3:50 Close

On screen: The README, with the installation link.

Narration: "Janus is a Forge app. It reads your own Jira and Confluence. The install link and setup steps are in the README."

## Optional insert: audited override (+0:30)

Record this as its own take, before the security bug is closed. Use a fresh seed. Then insert it after the 1:00 panel shot.

On screen: The SHIP-1 panel, still BLOCKED. Fill in the override form: approver name, reason of 10 or more characters, expiry in hours (the form defaults to 4). Click Record override. The banner shows CLEAR TO SHIP (OVERRIDDEN), with the raw verdict BLOCK. Show the audit comment on the issue.

Narration: "Sometimes a release must ship with a known risk. A named approver can record an override. It lasts up to 72 hours by default, applies to one issue, and posts an audit comment on that issue. It covers only the failures listed in that comment. A new blocker closes the gate again."

Reset before you re-record the main take. A reseed creates new issue keys, so an override on the old keys does not apply to them.

## Optional insert: Policy page (+0:20)

On screen: The Janus policy page in Jira settings. Change "Runbook is stale after (days)", click Save policy, and show the new row in Change history.

Narration: "An admin sets the thresholds on this page. The verdict stays deterministic, so the same data and the same policy always give the same result. Every change is recorded, with who made it and when."

## Optional insert: Rovo agent (+0:20)

Record this before the security bug is closed.

On screen: Rovo chat, on the payments issue SHIP-1. Choose the Janus agent and click "Is this release clear to ship?". The agent reports BLOCK with the bug link.

Narration: "Teams can ask the same question in Rovo chat. The agent reports the verdict from the same gate, and it cannot record an override."

## Reset

Do this between takes, or after the demo.

1. Delete the issues labelled `janus-demo` in the SHIP project. In Jira, search for `project = SHIP AND labels = janus-demo`, then delete the results by hand. Deleting is permanent.
2. Delete the three Confluence runbook pages labelled `janus-demo` in the REL space. The seed script checks only Jira. A reseed without this step adds duplicate runbook pages, which changes the freshest-runbook result.
3. If you used Option A, remove the policy override. Set `JANUS_POLICY` back to its previous value, or remove it, then run `forge deploy`. If you set the limit on the Janus policy page instead, set it back there, or use Reset to defaults.
4. If you used Option B, the next seed adds a fresh checkout runbook. Delete that page again before recording, so the older page is the freshest checkout runbook.

The seed refuses to run while labelled issues exist, so complete step 1 before reseeding.
