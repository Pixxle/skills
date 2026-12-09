# Review and verify

## The reviewer, one subagent per pull request

Brief each reviewer with:

- The absolute path of [`thermo-nuclear-code-quality-review`](../thermo-nuclear-code-quality-review/SKILL.md), to read and follow. Implementation is not part of the request.
- The absolute path of the clone from step 2. Run every git command as `git -C <clone>`. The diff is `git -C <clone> diff origin/<base>...refs/full-send-review/<n>`. A file at the head is `git -C <clone> show refs/full-send-review/<n>:<path>`. `git -C <clone> grep <pattern> refs/full-send-review/<n>` searches the head. The description is `gh pr view <n> -R owner/name`. The repository's own agent instructions, such as `AGENTS.md` or `CLAUDE.md`, apply.
- Each finding must anchor to a line in the diff at the head, and return a title, `path`, `line`, `start_line` when it is a range, the problem, its cost, the simpler alternative, and file and line evidence.
- Mark a finding `risk: true` when it is a correctness, security, or data-loss problem. The review is structural, but anything of that kind it notices must still be reported.
- Return `limits`: changed files or regions the reviewer could not read or trace, and why. Behavior it could only check by reading, not by running, is not a limit.

## Prior findings, on a re-review or finish

Pass the entry's `priorFindings` to the reviewer, each with its comment, status, risk, and the author's replies, and point it at the commits since the last review: `git -C <clone> diff <lastReviewedOid> refs/full-send-review/<n>`.

- **Handled** findings, meaning resolved or answered in text with a fix, an explanation, or a refusal, are excluded. The reviewer never raises them again, in any wording, even when it disagrees with a dismissal. The one exception is a handled risk finding. The reviewer re-checks it at the head and carries it when the code under it is unchanged and the problem still holds.
- **Open or outdated** findings, meaning nobody replied, are re-checked at the head. When one still holds, the reviewer returns it with `carried: true` and the original comment and URL.
- **New findings.** On a re-review, the reviewer looks for new problems, especially in the code changed since the last review. On finish, it runs a light pass instead. It reviews only the commits since the last review, reports only risk findings, and adds no new structural findings.

## The skeptics, three per finding

Spawn three skeptics per finding, all in parallel, each told to refute it and to default to not upheld when the evidence does not hold:

1. **Evidence.** Are the claims true at the head, in the code and its callers?
2. **Alternative.** Is the alternative feasible and behavior-preserving, including feature flags, server and client boundaries, and tests? Is it simpler once its own machinery is counted?
3. **Materiality.** Is this a real maintenance cost, not preference or a pre-existing problem the pull request does not touch? Is the line in the diff? Refute a new finding that repeats a handled prior finding. A carried finding is exempt from that test.

Each skeptic returns `upheld`, a severity of `material` or `nit`, `risk`, and any correction to the finding.

Keep a finding when at least two skeptics uphold it. It is material when at least two rate it material, and a nit otherwise. It carries risk when an upholding skeptic confirms the reviewer's risk flag. Apply the corrections before drafting the comments. Report the dropped count with each pull request.
