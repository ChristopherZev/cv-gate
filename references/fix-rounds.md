# Fix Rounds

When a CV fails grading, the gate can run up to `max_fix_rounds` (default 3) auto-fix rounds before recording a final FAIL.

Fix rounds run only when all of these hold:
- `cutover_date` has passed (before it, every run is report-only)
- the tracker does not show the CV as already sent
- the run was not started with `--report-only` / `report`
- the CV's HTML is available

## What may be auto-fixed

Only claims both graders reject (the first grader fails it and the second opinion agrees):
- Delete the claim's list item
- Replace the claim with the grader's suggested wording, if every word longer than three letters appears in the cited source lines or elsewhere in the source

A suggested rewrite that uses any other word is rejected and logged. Deterministic rule failures (R0–R7) are never auto-fixed; they are reported for you to fix.

## Flow

```
assess (S1–S4) → apply fixes to HTML → regenerate_cmd rebuilds the PDF → assess again from scratch
```

Each re-assessment repeats the full check on the rebuilt PDF and HTML: pair check, rules, grading with planted claims, and second opinion.

- PASS within the limit: receipt issued, with the fix round count.
- Graders disagree after a fix: OWNER CALL.
- No fix can be applied: OWNER CALL, listing the claims that need your decision.
- No `regenerate_cmd`: the fixed HTML is written and you rebuild the PDF yourself, then re-run.
- PDF rebuild fails: ERROR.
- Still failing after the last round: FAIL.

## Evidence

- `<name>.before-fix.html`: the HTML exactly as it was before the first fix
- `fix-rounds.json`: every round's changes (`delete`, `reword` with before/after, `rejected` with the reason)

## Never

- Auto-fixes never add claims or wording that is not in the source.
- The source document is never modified.
- Reader facts (S5) run once, after truth passes, not in fix rounds.
