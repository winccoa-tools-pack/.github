# Organization maintenance scripts

These scripts live in the organization `.github` repository. The PowerShell
scripts are manual tools, not scheduled jobs. Run the examples below from this
repository's root in PowerShell. They require the GitHub CLI (`gh`) and an
authenticated account (`gh auth login`) with access to the selected repositories.
Check the active account with `gh auth status` before making changes.

Unless stated otherwise, without `-Repo` the PowerShell scripts query up to 100
non-archived repositories in `winccoa-tools-pack`; `-Org` changes that organization. `-Repo`
accepts repository names or `owner/repo` names and is preferable for a pilot.
Unless stated otherwise, the PR scripts inspect at most 100 open PRs **per
repository**, before filtering: their output is not necessarily a complete
organization-wide inventory.

## `generate-branch-ci.mjs`

Generates a public-only snapshot of `main` and `develop` heads and the latest
run per workflow for that exact branch and commit, including manual and other
events. Archived repositories are included; missing branches and branches with
no runs are distinct. The output includes event types, workflow names and links,
not just CI workflows. Private
repositories are excluded even when the token can access them. API errors stop
generation rather than producing a partial snapshot.

```powershell
$env:GITHUB_TOKEN = gh auth token
node .\.github\scripts\generate-branch-ci.mjs branch-ci.json
```

The website's activity page generates this file during deployment. Its snapshot
can become stale until the next deployment; it is not a live check or a
branch-protection verdict.

## `pr-status.ps1`

Reports open PRs, their review and merge states, and selected failed check
conclusions. It does not change GitHub data.

```powershell
.\.github\scripts\pr-status.ps1 -Repo 'npm-winccoa-core' -Dependabot
.\.github\scripts\pr-status.ps1 -Dependabot -Failed -Json
.\.github\scripts\pr-status.ps1 -Dependabot -Blocked
```

`-Failed` and `-Blocked` can be combined; only PRs matching both are returned.
`-Blocked` covers merge states `DIRTY`, `BLOCKED`, and `BEHIND`, or reviews
requesting changes; it is not a comprehensive diagnosis. `-Json` emits JSON
instead of the table. Dependabot filtering relies on the CLI author value
`app/dependabot`; verify the results against GitHub if the CLI representation
changes. A missing failed check in this report is not proof that all required
checks passed.

## `approve-dependabot-prs.ps1`

Lists open Dependabot PRs that are not drafts and do not already have an
`APPROVED` review decision. The default is a dry run; `-Approve` submits an
approval as the currently authenticated CLI identity. `-DryRun` overrides
`-Approve`.

```powershell
.\.github\scripts\approve-dependabot-prs.ps1 -Repo 'npm-winccoa-core'
.\.github\scripts\approve-dependabot-prs.ps1 -Repo 'npm-winccoa-core' -Approve -DryRun
# After reviewing the output and the account:
.\.github\scripts\approve-dependabot-prs.ps1 -Repo 'npm-winccoa-core' -Approve
```

**Do not schedule this script as-is.** It does not check CI, update type, target
branch, conflicts, or changes-requested reviews, and it neither enables
auto-merge nor merges PRs. It matches authors via `app/dependabot`, applies the
limits described above, and can stop on an error without finishing the inventory.
An approval is not evidence that a human reviewed the change.

## `cleanup-obsolete-dependabot-prs.ps1`

Finds open Dependabot PRs with the specific Dependabot comment stating that
their configuration entry was deleted. GitHub search is used to find candidates;
each candidate's current state, author and bot comment are verified separately.
Search indexing and account access can limit results. A failed or incomplete
search aborts before any changes. The default is a dry run. This script uses
organization-wide search rather than a repository list; its optional `-Repo`
accepts a repository name within `-Org`, not an `owner/repo` name.

```powershell
.\.github\scripts\cleanup-obsolete-dependabot-prs.ps1 --dry-run
.\.github\scripts\cleanup-obsolete-dependabot-prs.ps1 -Repo 'vscode-winccoa-ctrllang' --dry-run
# After reviewing the result, label the matching PRs:
.\.github\scripts\cleanup-obsolete-dependabot-prs.ps1 --label --apply
# Or close matching PRs without deleting branches:
.\.github\scripts\cleanup-obsolete-dependabot-prs.ps1 --apply
```

`--aply` is accepted as an alias for `--apply`. PowerShell's `-DryRun`,
`-Apply` and `-Label` forms are also supported. Label and close are separate
operations; each apply run repeats the search and rechecks each PR immediately
before modifying it. Apply requires permission to label or close the target PRs.

For ongoing detection, repositories can call
[`reusable-label-activities-check.yml`](../.github/workflows/reusable-label-activities-check.yml).
It manages these labels on open PRs:

- `merge-conflict` reflects GitHub's mergeability status and is removed when
  GitHub reports the conflict resolved. If mergeability is unknown, the label
  is left unchanged and the workflow emits a warning.
- `auto-merge/ci-pause-reported` means the organization bot reported that the
  auto-merge countdown was paused because CI checks failed.
- `dependabot/config-entry-deleted` means Dependabot reported the deleted entry.

The comment-based labels are historical signals, not current status: the
workflow does not remove them automatically. A scheduled scan can add a label
again after manual removal if the matching comment remains. The workflow never
closes PRs. Scheduled or manually dispatched runs scan open PRs and existing
comments; PR events and trusted bot comments update individual PRs. The activity
page can display and filter the labels.

For the existing label-only workflow, use a published release tag in the caller
on the default branch of each repository to monitor. Replace `<RELEASE_TAG>`
below with an actual published tag; do not use `main`:

```yaml
name: Label PR activity
on:
  pull_request_target:
    types: [opened, reopened, synchronize, edited, ready_for_review]
  issue_comment:
    types: [created, edited]
  schedule:
    - cron: '17 */6 * * *'
  workflow_dispatch:
permissions:
  issues: write
  pull-requests: read
jobs:
  label:
    uses: winccoa-tools-pack/.github/.github/workflows/reusable-label-activities-check.yml@<RELEASE_TAG>
```

The workflow creates missing labels. The scheduled scan is needed to notice
changes to base branches and to backfill existing comments. The caller must be
present on the repository's default branch for scheduled and comment events.
It uses `pull_request_target` without checking out or executing PR code.

### Bot-based activity workflow

The separate [`reusable-label-activities-check-v2.yml`](../.github/workflows/reusable-label-activities-check-v2.yml)
preserves the label-only workflow for existing callers. Once a release containing
v2 is published, a caller can select its published tag and pass the bot secret:

```yaml
permissions: {}
jobs:
  label:
    uses: winccoa-tools-pack/.github/.github/workflows/reusable-label-activities-check-v2.yml@<RELEASE_TAG>
    secrets:
      BOT_PRIVATE_KEY: ${{ secrets.BOT_PRIVATE_KEY }}
```

Keep the event triggers and schedule shown above. The organization GitHub App
must be installed on the caller repository with Issues and Pull requests write
permissions. Set the `BOT_CLIENT_ID` Actions variable and make the
`BOT_PRIVATE_KEY` secret available to the caller. Only this required secret
should be passed to the reusable workflow. Missing credentials or API
permissions fail the workflow; no owner role or fallback token is used.

V2 also closes an open Dependabot PR when the exact, unedited deleted-entry
message is current. To avoid closing on an old comment, the workflow requires
GitHub timeline evidence that the current head was force-pushed before the
message, no later reopen, and no subsequent PR update. It rechecks the PR before
closing. PRs without this evidence are left open with a warning and may still
receive the historical label; review them manually. Scheduled and manual runs
also inspect existing comments. No PR code is checked out or executed.

Activity runs are serialized per repository, including scheduled scans. The
queue holds up to 100 pending runs; further runs are canceled if it fills.
The next successful scheduled scan reconciles open PRs and existing comments.

## `fix-develop-style.ps1`

Finds npm style-fix commands in the selected repositories' `develop` branches.
The default reports what it would do; it also creates `-TempRoot` if necessary.
`-Apply` clones repositories, installs dependencies with npm lifecycle scripts
disabled, runs their style commands and available checks, commits changes, pushes
the configured branch with `--force-with-lease`, and creates or reuses PRs into
`develop` with the `merge-in-3-days-without-review` label. `-DryRun` overrides
`-Apply`. The commands executed by `npm run` are repository-defined code.

```powershell
.\.github\scripts\fix-develop-style.ps1 -Repo 'npm-winccoa-core'
.\.github\scripts\fix-develop-style.ps1 -Repo 'npm-winccoa-core' -Apply -TempRoot 'C:\ws\_tmp-style-fix'
```

Default branch name: `feature/style-fix-develop`; override it with `-Branch`.
Default temporary root: `C:\ws\_tmp-style-fix`. **In apply mode the script
recursively deletes each existing repository-specific directory under this root**
before cloning, and may overwrite the remote branch. Use a dedicated temporary
directory and verify its contents and the remote branch first. Do not treat the
label or the script's success message as proof that a PR was merged.

## `generate_settings_payloads.py`

This helper is used by
[`reusable-apply-settings-and-rulesets.yml`](../.github/workflows/reusable-apply-settings-and-rulesets.yml)
to convert a caller repository's `.github/repository.settings.yml` and
`.github/rulesets/*.yml` into GitHub API JSON payloads. It needs Python 3.10+
and PyYAML. The reusable workflow downloads the central script; consumer
repositories do not need their own copy.

```powershell
python .\.github\scripts\generate_settings_payloads.py --repo-root 'C:\path\to\caller'
```

It writes `repo_patch.json`, `topics.json`, `security.json`, optional Actions
permission payloads, and `ruleset_payloads\*.json` into the specified repository
root. Existing files at those output paths may be overwritten; old optional
payloads are not necessarily removed. It does not apply the payloads itself.
See [reusable workflows](./reusable-workflows.md)
for the caller and apply workflow.

## `manage_actions_event_policies.py`

The settings workflow uses this Python 3.10+ helper to validate and reconcile
`.github/actions/event-policies/*.json`. `--mode dry-run` only prints validated
policies; `--mode apply` uses the GitHub API and requires an administrator token.
Only active event-only policies for an explicit workflow are supported; actor
policies are not changed. Private repositories are skipped.

## Reducing Dependabot maintenance

The workspace already contains different Dependabot workflows. For example,
`npm-winccoa-core` calls the central
[`reusable-dependabot-auto-merge.yml`](../.github/workflows/reusable-dependabot-auto-merge.yml)
on PR events and
[`reusable-dependabot-refresh.yml`](../.github/workflows/reusable-dependabot-refresh.yml)
on pushes to `develop`; other repositories have their own workflows. The shared
workflows do not filter by update type; their optional approval steps suppress
some errors, and refresh handles at most 200 PRs and suppresses merge errors.
The PR-event workflow validates the event actor, not the PR author. Audit
callers and live branch rules before standardizing or scheduling these workflows;
the local files do not establish which workflows and protections are active on
GitHub.

Recommended rollout:

1. Group related version updates in `dependabot.yml` and use weekly schedules
   where appropriate. Keep security updates timely; verify grouping and
   `target-branch` behavior separately. Existing templates already group some
   npm updates. See the [Dependabot options reference](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference).
2. Pilot an event-driven workflow in one repository, with a scheduled
   reconciliation for existing or missed PRs. Check the actual PR author and
   target branch, and use Dependabot metadata to select eligible updates.
   Start with patch/minor updates; keep major and sensitive dependencies for
   separate review. Grouped updates and security updates need explicit policy.
3. Configure meaningful build, test and security checks as **required** on each
   target branch, with auto-merge enabled and a compatible merge method.
   Auto-merge waits for required rules, not every displayed check; CI passing
   does not guarantee an update is safe. Without a pending requirement,
   `gh pr merge --auto` can merge immediately. Avoid bypass privileges.
4. If an approval is required, use a distinct GitHub App identity installed
   only on selected repositories with the minimum permissions needed. Verify
   that its approval satisfies the actual rules, including code-owner and stale
   review requirements. Do not make a bot an organization owner: it grants
   unnecessarily broad privileges and can bypass protections. An automated
   approval is a policy decision, not an independent review.
5. Test token and secret availability for Dependabot-triggered workflows:
   Dependabot events use Dependabot secrets rather than ordinary Actions secrets.
   Verify that branch updates and merges trigger the downstream CI and release
   workflows. `GITHUB_TOKEN` has event-trigger restrictions; an App installation
   token may be needed. Monitor failures, conflicts, stale approvals and
   required checks that never arrive; do not silently ignore failures.

GitHub documents [Dependabot automation](https://docs.github.com/en/code-security/tutorials/secure-your-dependencies/automate-dependabot-with-actions),
[auto-merge](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/automatically-merging-a-pull-request),
and [`GITHUB_TOKEN` event restrictions](https://docs.github.com/en/actions/concepts/security/github_token#when-github_token-triggers-workflow-runs).
No automation or organization permissions are changed by this documentation.
