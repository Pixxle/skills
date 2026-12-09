---
name: maintain-formal-verification-skill
description: Bring a project's formal verification back in line with the code after the code changed without rechecking it. Finds the commits that touched verified code, updates the model, harness, or properties from the code, reruns, proves each updated check can still fail, and says whether each failure is drift in the verification or a bug in the code. Use after merges or refactors that touched verified code, when asked whether a model is still true to the code, or when a formal check fails on code that looks right.
disable-model-invocation: true
---

# Maintain a formal verification skill

A formal check proves a property of what it describes. When the code changes and the verification does not, the check can keep passing while it describes code that no longer exists. That pass is the dangerous case, because it looks like a proof.

This skill is the upkeep loop for a verify skill that [`create-formal-verification-skill`](../create-formal-verification-skill/SKILL.md) generated, or for any project-local skill that runs a model checker, prover, or code-level verifier against named code. The project-local skill handles a change that an agent makes while it uses that skill. This skill handles the changes that skipped it: merges, edits made without the skill, and drift that builds up across many commits.

## Outcomes

Give each check one outcome, and say which.

- `in sync`. No change since the last sync alters what the check describes, and the check passes.
- `updated`. The code changed, the verification now describes the new code, and the check passes.
- `bug`. The verification describes the current code, and the code breaks the property. This is a finding about the code. It is not drift.
- `blocked`. The check could not be brought back in line or could not run. Say exactly why.

A check can be both `updated` and `bug`. The update makes the verification describe the code again, and then the property fails on it.

## Edit scope

Edit only the verification: models, harnesses, property files, and the verify skill itself, including the `.claude/skills` symlink that points at it. Never edit product code during a run unless the user asks. When a property fails on the current code, do not weaken the property or the model to make it pass. Report the failure.

## Pass

1. **Find the checks.** A verify skill has no fixed name, so find it by what it does: a project skill, usually under `.agents/skills/` with a symlink in `.claude/skills/`, that runs a model checker, a prover, or another verifier against named code. A symlink and its target are one candidate. Read each one you find, or the one the user named. For each check, collect the property, the code it covers, the bounds and assumptions, the command that runs it, and the commit where it was last confirmed to describe the code. If no verify skill exists, stop and point at [`create-formal-verification-skill`](../create-formal-verification-skill/SKILL.md). If the skill records no sync commit, use the last commit that changed the verification files, and say that you did.

2. **Run it as it is.** Run each check once before you change anything, and record the result. A pass here does not tell you that the code is correct. It tells you that the old description still holds. A failure here can be drift or a bug. Do not decide which until step 5.

3. **Read every change to covered code.** Diff the covered files from the sync commit to `HEAD`, and read each commit message. Look for code that moved: a covered function that is renamed, split, or moved to another file is still covered code. Look for new code that touches the state a check guards, such as a new function that writes the same fields. Put each change in one class.
   - **No effect.** The change does not alter anything the verification describes, such as formatting, comments, or paths the verification does not cover. Check this against the model or harness, not against the commit message.
   - **The verification no longer describes the code.** A step that was one indivisible action is now two, a branch was added or removed, a check moved, a new path reaches the guarded state, or a value has a different range. The model or harness must change.
   - **The promise changed on purpose.** The change alters what the code promises, and evidence in the change says it is intended: the doc comment, the tests, the changelog, or the commit message. The property must change, and you cite that evidence.
   - **The promise may be broken.** The code changed, and no evidence says the promise changed. Treat a failure that follows as a bug candidate.

   With many covered files or a long range, spawn read-only subagents in parallel, one per covered file or check. Each returns its changes, their class, and the cited lines. You own every edit and every run.

4. **Update from the code, not from the result.** Change the model or harness so that each changed part again points to code that a reviewer can open, and keep one indivisible step in the code as one step in the verification. Write the update from the code before you rerun. Do not shape it by what makes the check pass. Change a property only for a promise that changed on purpose, and write down the old wording, the new wording, and the evidence. Keep the bounds unless the change makes them wrong. If you must reduce a bound, say so in the report.

5. **Rerun and judge each result.**
   - **Pass.** The check may now pass on a description that has lost the ability to fail. Break the new code the way the property guards against, such as removing a new check or reordering a new step, and confirm that the check catches it. Then drop the break.
   - **Fail.** Replay the counterexample against the real code, step by step. If a step cannot happen in the code, the verification is wrong. Fix it, and say what was wrong. If every step can happen, it is a bug. Name the commit that introduced it, tell the counterexample as steps in the code's own words, and state the harm in one sentence. If a cheap test or reproduction against the real code shows the bug, add it to the report as evidence. Do not commit it to product code.

6. **Update the verify skill.** Update the code each check covers, the commands, the bounds, the assumptions, and the sync commit. Set the sync commit to the commit you checked. Do not move the sync commit for a `blocked` check, and say so in the report. Then follow the verify skill once as the next agent would, so you know its steps still run.

## Report

For each check, tell the user:

- the outcome, and the commits you read;
- what changed in the verification and why, with a short reason for each change: the code changed shape, or the promise changed on purpose (with the evidence);
- the rerun result, and the break you used to show the updated check can still fail;
- each bug in plain words: the counterexample as steps in the code's words, the harm, and the commit that introduced it;
- what the verification still does not cover, including new code it should cover and does not.

Say outright which failures were drift in the verification and which were bugs in the code. For a check that passed before you updated it and fails after, say that the old pass was on a stale description.

Put the verification updates in a change of their own, separate from any product fix.
