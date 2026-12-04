# The nurture loop

## Workspace

Set up a workspace only for a pull request that needs a change: a draft, or a `todo` that commits. Each pull request gets its own worktree on a branch the nurturer owns, `nurture-<n>`, so the user's checkouts and local branches are never touched.

- **First time.**
  1. Run `<nurture> clone-for <ref>` from the run's starting folder. It finds the repository's clone in that folder, or up to two levels below it, by its `origin` remote, and it names the `worktree` path and `branch`. When it finds no clone, make a blobless clone at its `fallback` with `gh repo clone owner/name <fallback> -- --filter=blob:none`.
  2. When the worktree path exists, reuse it. Otherwise run `git -C <clone> worktree add --detach <worktree>`, then inside it run `gh pr checkout <n> -b nurture-<n> --force`, which also handles forks.
  3. Record the paths with `<nurture> record <ref> '{"clone":"…","worktree":"…"}'`.
- **That repository's rules.** The run starts outside the repository, so its agent instructions, hooks, slash commands, and skills are not loaded. Read `<worktree>/AGENTS.md` and `<worktree>/CLAUDE.md`, following their imports, before setup, checks, and the first commit. Follow them for dependency setup in a worktree, checks, commit messages, and branch rules. Run every check yourself, and diff against `origin/<base>`, never a local base branch. When the lockfile changed since the dependencies were set up, run the install again.
- **Checks that cannot run in a worktree.** Some checks need shared services or fixed ports that would collide with the user's own dev stack, or would test the user's main checkout instead of the worktree. For those, push nothing and record `needs-human`, unless the repository documents a check that is safe in a worktree.
- **Every iteration.** Run `git fetch` in the worktree. Local commits on `nurture-<n>` that were never pushed are the nurturer's own, left by a run that stopped early. Push them when that fast-forwards. Otherwise record `needs-human` with the note "local and remote branch diverged". Then run `git merge --ff-only @{u}`. When that fails because someone force-pushed, run `gh pr checkout <n> -b nurture-<n> --force`.
- **Pushing.** Push with `git push <remote> HEAD:<headRefName>`, where `<remote>` is `git config branch.nurture-<n>.remote`. Record `lastPushedOid`. Never amend, rebase, or force-push.
- **Before any push**, run the repository's checks. A failing check blocks the push. Fix it, or record `needs-human` when the failure also happens on the base branch.
- **Leave nothing unpushed** at the end of an iteration.
- **The PR author is a collaborator.** When `authorActive` is true, the author pushed or commented within the last hour. Push nothing this iteration and only answer, so you never race their change. Never tag or re-request the PR author, who cannot approve their own pull request.
- **Cleanup**, when a pull request is removed, merged, or closed. Run `git -C <clone> worktree remove --force <worktree>`, then `git -C <clone> branch -D nurture-<n>`.

## Draft: the polish loop

The main thread runs up to five rounds. Each round's subagents start with fresh context.

1. Spawn a new reviewer subagent. It reads and follows [`thermo-nuclear-code-quality-review`](../thermo-nuclear-code-quality-review/SKILL.md) on the worktree. Give it:
   - the worktree path, with every git command run as `git -C <worktree>`
   - the diff, `git -C <worktree> diff origin/<base>...HEAD`
   - the entry's `declined` list, as problems not to raise again
   - what each finding must return: `path`, `line`, the problem, its cost, the simpler alternative, file and line evidence, and `risk` when it is a correctness, security, or data-loss problem
   - that implementation is not its job
2. Verify each finding with [the full-send-review skeptics](../full-send-review/REVIEW.md#the-skeptics-three-per-finding). Keep the ones at least two uphold. Record every dropped finding in `declined`, as `path: one-line summary (why dropped)`, so later rounds stop raising it.
3. When no material finding is kept, or every kept one is already in `declined`, the loop is done. Otherwise spawn a new implementer subagent to apply the kept findings in the worktree, preserving behavior. It reads and follows [`no-comments`](../no-comments/SKILL.md) on its changes, runs the checks, and commits. A finding it judges wrong after reading the code also goes into `declined`.

After five rounds that still keep new material findings, push what is done, leave the pull request in draft, and record `needs-human` with the open findings as the note.

Once the loop is done, push, then run `gh pr ready <n> -R owner/name`. When no reviewer or team is requested a minute later, after CODEOWNERS had its chance, request the first person from `<nurture> candidates <ref>`. Record `awaitingSince` as now and the number of rounds in `polishRounds`.

## In review

### dismiss-own-review

The user's own change request blocks the pull request they now deliver. Dismiss it with `gh api -X PUT repos/<o>/<r>/pulls/<n>/reviews/<id>/dismissals -f message="Taking over delivery of this PR." -f event=DISMISS`. Find the id with `gh api repos/<o>/<r>/pulls/<n>/reviews`. When the dismissal fails, record `needs-human`.

### resolve-conflicts and update-branch

When the repository's instructions or checks forbid merge commits, record `needs-human` with the note "branch needs a rebase on <base>". Otherwise merge `origin/<base>` into the branch with `git merge`, never a rebase. Resolve any conflicts, run the checks, commit, and push. When a conflict cannot be resolved with confidence from the code and both sides' intent, run `git merge --abort` and record `needs-human`.

### answer-feedback

Decide each `feedback` item against the code:

- **Applicable.** It is right about the code and in scope. Fix it. For bot items on threads, follow [`babysit`](../babysit/SKILL.md)'s skeptical bot-review triage, including its red-first rule for real bugs.
- **Not applicable.** It is wrong, out of scope, or against a stated requirement. Reply with the concrete reason.
- **A question.** Answer it.
- **Nothing to answer.** This covers a bot summary, an acknowledgement such as "ok, fair", or an item already covered. Record its `id` in `handled` and post nothing.

On the first iteration, `feedback` also holds other people's comments from before the takeover. Triage them the same way.

Make every fix, read and follow [`no-comments`](../no-comments/SKILL.md) on the fix diff, run the checks, and push once. Then reply, writing each reply to a JSON file and sending the file, never interpolating text into a shell command:

- **On a thread:** `gh api --method POST repos/<o>/<r>/pulls/<n>/comments/<replyTo>/replies --input <file>`. `replyTo` is the thread's first comment. Cite the commit for a fix. Resolve a thread you fixed. Leave a thread you disagreed with open for the reviewer.
- **For review bodies and PR comments:** one `gh pr comment <n> -R owner/name --body-file <file>` that covers them.
- **Then** record every answered item's `id` in `handled`.

Write every reply in the voice section of [`pr-comments`](../pr-comments/SKILL.md): short, human, no dashes.

Then ask each human reviewer whose feedback you addressed to look again. That never includes the PR author or a bot.

- **A reviewer whose latest review is `CHANGES_REQUESTED`:** re-request their review with `gh api -X POST repos/<o>/<r>/pulls/<n>/requested_reviewers -f 'reviewers[]=<login>'`.
- **Any other reviewer:** tag them in one PR comment, such as "@login addressed in abc1234, mind taking another look?"

Record `awaitingSince` as now only when you re-requested or tagged someone.

### re-request

Re-request a review from every login in `reRequest`. These are reviewers who still request changes but are not currently asked, or approvers whose approval a push made stale. Then record `{"awaitingSince":"<now>","nudgedHead":"<headOid>"}`.

### fix-ci

Follow [`babysit`](../babysit/SKILL.md)'s rules for classifying CI before any retrigger:

- **Diff-owned failures:** fix them.
- **A stale base:** handle it like update-branch.
- **A flake, with `rerunUsed` false:** run one fresh build with `gh run rerun <run-id>`, then record `{"ciReruns":[{"headOid":"<head>","at":"<now>"}]}`.
- **A flake, with `rerunUsed` true:** that build already failed again, so it is not a flake. Read the logs. When the failure is still not diff-owned, record `needs-human`.

### request-approval

Eight hours passed without an approval while the move was the reviewers'. Take the first login from `<nurture> candidates <ref>` and request their review with the API call above. Then record `{"escalations":[{"login":"…","at":"<now>"}],"awaitingSince":"<now>"}`. With no candidate, record `needs-human`.

### needs-human

Record `{"status":"needs-human","note":"<why>"}`, using `blockedBy` when the script gave one, and notify the user with the reason. The entry stays on the list in watch-only mode, so the user still hears when it turns ready or merges. Naming the pull request again reactivates it.
