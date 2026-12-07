# Fix Rounds

When a CV fails grading, the gate runs up to 3 auto-fix rounds before escalating to a final FAIL.

## What may be auto-fixed

Only findings the script can verify, or that both graders agree on:
- Delete a claim
- Replace a claim with wording from the cited `cv.md` lines

## Diff check

After each fix, the script checks the diff:
- Every changed sentence must be a deletion OR built from cited-line words only
- Any change that adds a word not in the cited source is rejected and escalated to OWNER CALL

## Fix round flow

```
S1–S4 (rules + grade) → auto-fix applied to HTML → PDF regenerated → re-grade from scratch
```

If the CV passes within 3 rounds: PASS with receipt, noting fix round count.
If the CV still fails after round 3: final FAIL recorded with before/after diff in evidence.
If graders disagree after a fix attempt: OWNER CALL.

## Never

- Auto-fixes never add new claims or new wording not in `cv.md`
- Reader facts (S5) run once, after truth passes, not in fix rounds
- The source (`cv.md`) is never modified during fix rounds
