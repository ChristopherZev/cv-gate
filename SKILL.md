---
name: cv-gate
description: "Antagonist CV grader — grades a finished CV against the candidate's master CV (source of truth), proves nothing was fabricated, with evidence. Run after a tailored CV is produced. Use /cv-gate status to see ungated CVs."
argument-hint: "[<html|pdf>] [report] | status"
allowed-tools:
  - Bash(node "${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs" *)
hooks:
  PreToolUse:
    - matcher: "Edit|Write|NotebookEdit"
      hooks:
        - type: command
          command: 'f="${CLAUDE_PLUGIN_ROOT}/scripts/cv-gate.mjs"; [ -f "$f" ] || f="${CLAUDE_PROJECT_DIR}/.claude/skills/cv-gate/scripts/cv-gate.mjs"; [ -f "$f" ] || f="$HOME/.claude/skills/cv-gate/scripts/cv-gate.mjs"; node "$f" --guard-check'
---

!`node "${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs" --preflight`

# CV Gate

CV Gate grades a tailored CV against the project's master CV (`source_file`, default `cv.md`) using an isolated grader — no claim passes on the builder's say-so. Paths and integrations come from `.cv-gate.yml` in the project root; defaults are in `${CLAUDE_SKILL_DIR}/config.yml`.

## Commands

```
/cv-gate                       Grade newest ungated CV
/cv-gate <html|pdf>            Grade a specific CV
/cv-gate <cv> report           Report only — no auto-fix (always used for Applied+ tracker rows)
/cv-gate status                List CVs in output_dir with no valid receipt
```

## Running the gate

Map the user's arguments ($ARGUMENTS) to one of these:

Grade the newest ungated CV:
```
node "${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs" --run
```

Grade a specific file:
```
node "${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs" --run <path-to-cv.pdf>
```

Report only (no fix rounds):
```
node "${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs" --run <path-to-cv.pdf> --report-only
```

Status:
```
node "${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs" --status
```

Abort a stuck run (the Stop hook names it):
```
node "${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs" --abort
```

## Reading the result

The script prints the outcome and exits with its code:

| Exit | Outcome | What to tell the user |
|---|---|---|
| 0 | PASS | Receipt issued; give its path. |
| 1 | FAIL | List each failing claim with the source wording the grader suggests. Before `cutover_date` the gate is report-only: propose edits, do not make them unasked. |
| 2 | OWNER CALL | The graders disagree. Show each claim and the reason; the user decides keep / reword / delete. |
| 3 | ERROR | The gate could not judge (probe failed, CV unreadable, grader error). Report the reason. Never describe this as a pass. |

Evidence for every run is in the CV's evidence folder (`evidence.html`, `claim-ledger.json`). For what each guarantee means, see [references/definition-of-good.md](references/definition-of-good.md); for fix-round rules, [references/fix-rounds.md](references/fix-rounds.md).

If the gate reports it cannot read the PDF ("no PDF reader available"), install the skill's dependency and run it again:
```
npm install --prefix "${CLAUDE_SKILL_DIR}"
```

## What a fix may contain

Auto-fixes may only: delete a claim, or replace it with wording taken verbatim from the cited source lines. The script checks every diff before accepting it. Any change that adds a word not in the cited source is rejected and escalated to OWNER CALL.

## Constraints

1. No skip, force, or waive flag for G1–G6, G9, G10. If the gate cannot run (ERROR), it reports and stops — it never silently passes.
2. CVs with tracker status Applied or later are graded and reported only. Nothing is regenerated or re-sent without explicit instruction.
3. Do not edit the source file, the CV being graded, `.cv-gate.yml`, the skill folder, or evidence while a run is open — the guard hook blocks it and receipt hashes detect it.
