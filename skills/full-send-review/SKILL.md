---
name: full-send-review
description: Works through every open pull request that asks for your review, unattended, and ends each one with a posted review that requests changes or approves. A first review runs the thermo-nuclear structural review, has skeptics verify each finding, and posts the survivors through pr-comments. Later runs re-review a pull request only once the author resolved or answered your comments, never raise a handled problem again, and approve after the third re-review when it is safe. Use when the user asks to work through their review queue, review the pull requests they are tagged in, or names full-send-review.
disable-model-invocation: true
---

# Full-send review

Work the user's review queue to a posted verdict on every pull request, without stopping to ask. Invoking this skill is the user's standing permission to post reviews, to choose the verdict, and to dismiss their own stale change request. So steps 1, 2, 6 and 7 of the [`pr-comments`](../pr-comments/SKILL.md) workflow do not apply here: a round with no findings still posts, [VERDICT.md](VERDICT.md) chooses the event, and the dry run is a self-check. Every other part of that skill applies.

Resolve this skill's directory to its real path first, since the installed skill is a symlink. Scripts and links below are relative to it. Open a todolist with the six steps.

## 1. Find the queue

Run `node scripts/pr-state.mjs`. Add `--org <name>` or `--repo owner/name` when the user scopes the run, `--pr owner/name#N` for pull requests they name, and `--include-teams` when they say team requests count. Without that flag, only requests sent to the user directly count. The script reads GitHub and changes nothing. It covers every open pull request that requests the user's review, that they reviewed before, or that mentions them, and gives each one an `action`:

| Action | Do |
| --- | --- |
| `first-review` | Steps 2 to 5 as round 1. |
| `re-review` | Steps 2 to 5 as `round.next`, with handled prior findings excluded. |
| `check-replies` | Judge the author's replies in `priorFindings`, and their PR comments since your review. A fix, an explanation, or a refusal handles a finding. A question, or a promise to fix it later, does not. When every finding of the latest round is resolved or handled, do `onHandled`. Otherwise the pull request is waiting. |
| `finish` | Steps 2 to 5 as `round.next`, with the light pass in [REVIEW.md](REVIEW.md). |
| `waiting`, `done`, `needs-human`, `skip-*` | Nothing. List it in the report with its reason. |

Act only on pull requests in this list. Dependency updates are always skipped. Rounds count from an invisible marker in the body of each review this skill posts. The user's earlier reviews without the marker count together as round 1.

## 2. Get the code, read-only

Runs usually start from a folder of clones, such as `~/Repos`. For each pull request to review, look for a clone of its repository in the current directory and up to two levels below it, matching by `git -C <dir> remote get-url origin`. When there is none, make a blobless clone in a scratch directory with `gh repo clone owner/name <dir> -- --filter=blob:none --no-checkout`. Fetch `pull/<n>/head:refs/full-send-review/<n>`, `origin/<baseRefName>`, and on a re-review the `lastReviewedOid` commit. Never check out, commit, or push. The reviewed commit is the entry's `headOid`.

## 3. Review and verify

Follow [REVIEW.md](REVIEW.md). Spawn one reviewer subagent per pull request in parallel, then the skeptics for every finding in parallel.

## 4. Choose the verdict

Follow [VERDICT.md](VERDICT.md), including its approval gate.

## 5. Post

Read and follow [`pr-comments`](../pr-comments/SKILL.md) to write the comments: its writing rules, voice, empty-by-default body, and line mapping against `gh pr diff <n> -R owner/name`. A kept nit starts with `nit:`. A material finding has no prefix. End the comment of every risk finding with the line `<!-- full-send-review risk -->`. A carried finding is a new inline comment on its line at the head. It says the point still applies, links the old thread, and keeps its risk line if it had one.

End the review body with the marker line `<!-- full-send-review round=N -->`, using this round's number, even when the body is otherwise empty. Write `round=N final` when this posting ends the loop, as [VERDICT.md](VERDICT.md) defines. The next run counts rounds from the marker.

Post with that skill's `scripts/post-review.py`, passing `--repo owner/name --pr <n> --event <verdict> --expect-head <headOid>`. Run it with `--dry-run` first. It rejects any comment whose line is not in the diff, so move that comment to a diff line or into the body. When the head moved since the review, start that pull request again from step 2 once. If it moves again, skip it and report that.

## 6. Clean up and report

Delete the `refs/full-send-review/*` refs and any scratch clones. Report one row per pull request: repository and number, action, round, verdict, kept and dropped findings, and the review link. List each skipped, waiting, done, or needs-human pull request with its reason. Name every pull request the approval gate stopped as needing a human approver, and say why.
