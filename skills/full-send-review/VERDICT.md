# Verdict and approval gate

The user delegated the verdict by invoking this skill. Pick the first row that applies:

| Situation | Event | Ends the loop |
| --- | --- | --- |
| A kept finding carries risk | `REQUEST_CHANGES`, in any round, final and finish included | No |
| A kept finding is material, and the round is not final | `REQUEST_CHANGES` | No |
| Only nits or no findings, the final round, or finish | `APPROVE` when the gate passes | Yes |
| The same, but the gate fails | `COMMENT` | Yes |

In the final round and on finish, post every kept finding as a comment, and approve when the gate passes. A posting that ends the loop writes `final` in its marker. After that, the pull request is `done` or `needs-human` until someone requests the user's review again.

## Approval gate

First refresh the entry with `node scripts/pr-state.mjs --pr owner/name#N`. Approve only when every check holds. An approval can be the last thing a merge needs, and some repositories deploy on merge.

1. The refreshed entry is still open, its `isDraft` is false, and its `headOid` is the reviewed commit.
2. Its `ci` is not `FAILURE` or `ERROR`.
3. No kept finding carries risk, and no carried finding is material.
4. The reviewer's `limits` name no changed file or region it could not read or trace.
5. The diff does not touch authentication, sessions or permissions, payments or subscriptions, secrets or credentials, CI or deploy configuration, database migrations, or infrastructure. A structural review does not vouch for those. Feature-flag definitions are not deploy configuration.

When a check fails, post `COMMENT` instead, with one plain body line above the marker that names the reason, such as "Structure looks fine, but this changes the session refresh, so I'm leaving the approval to someone who has checked the behavior." A comment does not lift the user's own earlier change request, so when their latest verdict on the pull request is `CHANGES_REQUESTED`, dismiss that review: `gh api -X PUT repos/<owner>/<name>/pulls/<n>/reviews/<review id>/dismissals -f message="My points are handled. Leaving the approval to a human." -f event=DISMISS`. Find the review id with `gh api repos/<owner>/<name>/pulls/<n>/reviews`. When the dismissal fails, say in the report that the user's change request still blocks the merge. Report the pull request as needing a human approver.
