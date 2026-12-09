---
name: create-formal-verification-skill
description: Find the code where a bug costs the most and tests reach the least, formally verify one property of it with the tool that fits (TLA+ model checker, proof assistant, SMT-backed or code-level verifier), and leave a committed project-local verify skill that rechecks it. Any language. Use when concurrency, retries, state machines, parsers, or unsafe code need more than tests, or when the user asks to model-check a race or prove an invariant.
disable-model-invocation: true
---

# Create a formal verification skill

A test checks the cases that someone thought to write. Formal verification checks every case in a stated scope: every order of steps in a model, every input up to a bound, or every input. This skill finds the part of the repo where that matters most, verifies one property of it, and leaves a project-local skill that lets the next agent check a change against that property. Write that skill for an agent who reads it cold, mid-change, and has never seen your work. The user must be able to trust the result and act on it without learning the verification language.

## Where the generated skill lives

Claude Code reads project skills from `<repo>/.claude/skills/<name>/`. Codex reads them from `<repo>/.agents/skills/<name>/`. Keep one real copy and link the other.

- The canonical directory is `.agents/skills/verify-<area>/`, where `<area>` names the verified code in this repo's words, such as `verify-job-lease` or `verify-ring-buffer`. Put the model, harness, or proof files next to the code they verify or in the repo's existing verification directory, not inside the skill, unless the repo has no better place.
- `.claude/skills/verify-<area>` is a relative symlink to `../../.agents/skills/verify-<area>`. If either skills directory is already a symlink to the other, write the skill there once and skip the per-skill link.
- Commit the skill directory, the symlink, and every model, harness, proof, and config file the check runs. Run `git check-ignore -v` on each of those paths first. If any is ignored, ask the user before forcing it in.

```sh
mkdir -p .agents/skills/verify-<area> .claude/skills
ln -s ../../.agents/skills/verify-<area> .claude/skills/verify-<area>
```

The rest of this skill calls the canonical directory `<skill-dir>`.

## 1. Choose the target from the code

Answer from the codebase. Ask the user only what you cannot observe. If the user named an area or a bug, start there.

A good target is a promise the code makes, where a break harms users and tests rarely reach the case that breaks it. Choose the strongest such target in the repo, not the one that is easiest to verify.

## 2. Let the question choose the tool

Pick the tool that answers the question at the lowest cost: a model checker, a proof assistant, an SMT-backed verifier, or another tool.

- **Can events happen in a bad order?** This usually suits a model checker over a small model of the design. TLA+ with TLC is the default for that, in any language.
- **Does the code itself behave for every input?** Memory safety, overflow, or a data-structure invariant usually suits a verifier that runs on the code.
- **No verifier runs on this language.** Say so, and test the real code with generated inputs, not a hand model of the function.
- **Must the property hold at every size, where a bound is not enough?** That can need a proof.

Prefer a tool that the repo's developers can install and run, and tell the user why you chose it.

## 3. What makes it good

- **True to the code.** Every part of the model or proof points to code that a reviewer can open. What the verification treats as one indivisible step is one indivisible step in the code. Names come from this repo.
- **Able to fail.** A check that you have never seen fail proves nothing, per [Prove It Works](../principles/prove-it-works.md). Show each property failing on a broken variant of the code it guards, such as a removed check or a reordered step.
- **Findings stay findings.** When the current code breaks the property, report it with the counterexample in the code's terms. Do not weaken the property or the model until it passes, and do not change product code unless the user asks.
- **Honest about scope.** Say what is verified, under which bounds and assumptions, and what is left out. A pass covers the model or the bound, not the whole system.
- **Readable without the tool.** State the property and the harm in one plain sentence each. Tell a counterexample as a short sequence of steps in the code's words.
- **Cheap to rerun.** One command, a reproducible tool version, and a run short enough that the next agent will use it on every relevant change.
- **Kept in step with the code.** Record which files and functions each check covers, and the commit at which you last confirmed that the verification describes them. When the covered code changes after that commit, the next agent can see that the verification needs another look.

## 4. Generate the verify skill

Write `<skill-dir>/SKILL.md`. Its frontmatter holds only `name: verify-<area>` and a `description` that names the verified code, the property, and when to reach for it (a change to the covered files, a bug report in that area). Without frontmatter the skill never registers. Write commands any agent can run, never a tool only one runtime has, because both Claude Code and Codex load it.

From the skill alone, the next agent must be able to:

- tell whether a change touches the verified code;
- run the check with one command;
- tell a real bug from a modeling error;
- update the verification when a change is intended.

Put the coverage record and the sync commit in the skill. Tell the next agent to move the sync commit forward only after it confirms that the verification describes the code at the new commit. Use this repo's real commands, paths, and nouns, and leave no placeholders.

If the check is a TLA+ model, tell the next agent to read every result with the [`statechart`](../statechart/SKILL.md) skill. It shows each invariant violation the checker finds as its shortest path in plain words. When the check passes, it draws a chart of how the system moves between states. In the generated skill, name the statechart skill in plain words, not by a path. Its commands, options, and file paths change between releases and machines, so copy none of them into the generated skill or its scripts.

## 5. Prove it before you hand off

A verify skill that was never run is a draft, not a deliverable.

- Follow the generated skill once, as the next agent would, on a scratch change that breaks the property in the real code. It must catch the break.
- When the runtime can spawn a subagent, run this proof from a fresh one briefed with only `<skill-dir>/SKILL.md` and the scratch change. The author fills gaps from memory. A cold reader hits them.
- Drop the scratch change and confirm that the check is back where it started: passing, or failing only on the findings you will report.
- If the skill misses the break or a step does not run, fix the skill or the verification, not the scratch change.
- Confirm both runtimes can find it. `.claude/skills/verify-<area>/SKILL.md` resolves through the link, and `git ls-files -s .claude/skills/verify-<area>` shows mode `120000` once staged.

## 6. Hand off

Tell the user what you verified, which tool you used and why, the bounds, what the check found in plain words, how to run it, and what it does not cover. Report the canonical path and the symlink. Suggest a second target only if you found a close one. Point the user at [`maintain-formal-verification-skill`](../maintain-formal-verification-skill/SKILL.md) for bringing the verification back in line after changes that did not recheck it.
