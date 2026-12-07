---
name: cv-gate
description: "Antagonist CV grader — grades a finished CV against cv.md, proves nothing was fabricated, with evidence. Run after the pipeline produces a CV. Use /cv-gate status to see ungated CVs. Use /cv-gate-learn to turn a correction into a permanent rule."
argument-hint: "[<html|pdf|#num>] [report] | status"
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/scripts/cv-gate.mjs *)
  - Bash(node generate-pdf.mjs *)
  - Edit(output/tmp/cv-*.html)
hooks:
  PreToolUse:
    - matcher: "Edit|Write"
      hooks:
        - type: command
          command: "node .claude/skills/cv-gate/scripts/cv-gate.mjs --guard-check"
---

!`node .claude/skills/cv-gate/scripts/cv-gate.mjs --preflight`

# CV Gate

CV Gate grades a tailored CV against `cv.md` using an isolated grader — no claim passes on the builder's say-so. It is called automatically when the pipeline writes a CV, and can be run manually on any CV.

## Commands

```
/cv-gate                       Grade newest ungated CV
/cv-gate <html|pdf|#num>       Grade a specific CV
/cv-gate <cv> report           Report only — no auto-fix (always used for Applied+ rows)
/cv-gate status                List CVs in output/ with no valid receipt
```

## Running the gate

To grade the newest CV:
```
node .claude/skills/cv-gate/scripts/cv-gate.mjs --run
```

To grade a specific file:
```
node .claude/skills/cv-gate/scripts/cv-gate.mjs --run output/cv-acme-pm-2026-01-01.pdf
```

To grade and report only (no fix rounds):
```
node .claude/skills/cv-gate/scripts/cv-gate.mjs --run output/cv-acme-pm-2026-01-01.pdf --report-only
```

Install skill dependencies if needed:
```
npm install --prefix .claude/skills/cv-gate
```

## What a fix may contain

Auto-fixes may only: delete a claim, or replace it with wording taken verbatim from the cited `cv.md` lines. The script checks every diff before accepting it. Any change that adds a word not in the cited source is rejected and escalated to OWNER CALL.

## Constraints

1. No skip, force, or waive flag for G1–G6, G9, G10. If the gate cannot run (ERROR), it reports and stops — it never silently passes.
2. CVs with tracker status Applied or later are graded and reported only. Nothing is regenerated or re-sent without explicit instruction.
