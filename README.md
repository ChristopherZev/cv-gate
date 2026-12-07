# cv-gate

**Antagonist CV grader — an isolated Claude Opus 5.5 process grades a finished tailored CV against the candidate's source document, proves nothing was fabricated, and turns every correction into a deterministic test.**

The builder never grades its own output.

---

## The Problem

Tailored CVs drift. A CV writer (human or model) selects and rewords claims from a source document. Over multiple iterations, claims get inflated — a weekly cadence becomes attributed to the wrong forum, "enhancements to an API" becomes "delivered an API", a number's noun quietly changes. The writer has too much context to notice.

Existing provenance gates check whether a number exists *anywhere* in the source. They miss the noun the number was attached to. They miss ownership inflation. They miss completion inflation on in-progress work. And when the writer runs the check in the same session that produced the CV, they're grading their own work.

**cv-gate solves this with architectural separation**: a fresh Claude process with no prior context, no tools, and a custom rubric grades every claim in the CV. An isolation probe on each run verifies the grader saw fewer than 500 input tokens — a leaked project context would add thousands.

---

## How It Works

```
S0  self-test + isolation probe   deterministic fixtures pass; grader token count verified
S1  PDF / HTML pair check          stale PDF caught before grading
S2  deterministic rules (R0–R7)   no model; covers skills, certs, cadence, vocab, layout
S3  PDF page render                page PNGs for reader facts (requires pdftoppm)
S4  LLM claim grader               Opus 5.5 per claim; Sonnet 5.5 second opinion on disputed
S5  reader facts + alignment       given page image and JD; advisory + facts block
S6  evidence + receipt             sha256 of PDF/HTML/source/prompts; claim ledger
```

Each stage is a checkpoint. A failure exits with an outcome and writes evidence. Nothing is silently passed.

**Four outcomes, kept separate:**

| Outcome | Meaning |
|---|---|
| `PASS` | Receipt issued. All claims sourced. |
| `FAIL` | A defect. Triggers fix rounds (up to 3). |
| `OWNER CALL` | Graders disagree, or claim is genuinely arguable. Comes to the user once; answer saved as a rule. |
| `ERROR` | Gate could not judge (timeout, isolation failed, model mismatch). Never passes. Never fixes. |

---

## Commands

```bash
/cv-gate                        # grade the newest CV produced by the pipeline
/cv-gate <html | pdf>           # grade a specific file
/cv-gate <cv> report            # report only — no auto-fix (enforced for already-sent CVs)
/cv-gate status                 # list CVs with no valid receipt
/cv-gate-learn "<correction>"   # encode a correction as a permanent rule + fixture
node scripts/cv-gate.mjs --self-test   # run all fixtures, no model calls
node scripts/cv-gate.mjs --preflight   # list ungated CVs, verify self-test
```

---

## Deterministic Rules (R0–R7)

Rules run before the LLM grader. They are pure functions with regression fixtures. A broken fixture aborts the skill load.

| Rule | What it checks |
|---|---|
| R0 | Re-runs the pipeline's own provenance and layout gates (read-only import) |
| R1 | Skills section: no additions, renames, or moves vs. source. Certifications: every title in source's `#### Certifications` section. Education: source entries only. |
| R2 | Contact row exactly matches `config/profile.yml` |
| R3 | Vocabulary diff: new acronym, digit-bearing, or mid-sentence capitalized term → must-judge |
| R4 | "N+ years" clause adds no content word missing from source's tenure sentence |
| R5 | A cadence word (weekly, monthly, quarterly) must be paired in source with the same forum |
| R6 | Only CSS class names from the CV template (or the CV's own `<style>` block) used |
| R7 | Learned rules from `data/cv-gate/learned-rules.json` |

---

## LLM Grader Design

**Isolation is proven, not assumed.** Each run makes a one-line probe call with identical options and checks that the returned input token count is small (< 500). A leaked `CLAUDE.md` or project context would appear as thousands of extra tokens. Result and model ID go into the receipt.

**What the grader sees:**
- System: the rubric only
- User: source document with line numbers (static — caches across batches), then claims as a JSON array marked as data to judge
- It never sees the job description (third-party text, not needed to judge truth)

**Per-claim output:** cited lines with verbatim quotes; `supported` yes/no; one yes/no per inflation property (quantity, scope, role, completion, cadence, tenure, tool, attribution); `arguable` yes/no; one-line explanation; fix in source wording or "delete".

**Planted claims.** The script mixes in mutated source sentences (number × 3) and verbatim source sentences at 10%. The grader is not told. A miss triggers one re-run of that batch; a repeated miss is an ERROR. Miss rate is logged in the receipt.

**Second opinion.** Sonnet 5.5 re-judges claims Opus failed or marked arguable. Both fail → FAIL. They disagree → OWNER CALL.

---

## Fix Rounds

Only findings the script can verify deterministically, or that both graders agree on, are auto-fixed: delete the claim or replace it with wording from the cited lines. The script then checks the diff — every changed sentence must be a deletion or built from cited-line words. The CV is regenerated with the unchanged pipeline command, and grading starts again from scratch. Three failed rounds → final failure recorded with a before/after diff.

**Already-sent CVs are never touched.** Tracker row `Applied` or later → report-only mode, enforced in the script.

---

## Corrections Become Checks

```
user corrects a claim
        ↓
/cv-gate-learn "<correction>"
        ↓
learn.mjs parses it, verifies the bad example fails and the good one passes
        ↓
writes to data/cv-gate/learned-rules.json + a new regression fixture
        ↓
self-test now catches this class of error on every future run
```

The rubric states principles with examples. It does not accumulate incident patches. When three learned rules share a shape, the script proposes one general rule to replace them.

---

## Architecture Decisions

**Why the builder can't grade itself.** A Claude session that wrote the CV has accumulated context — the system prompt framing the work as "tailored from source", the confirmed edits, the user's approval of intermediate steps. It has motivated reasoning. `--restricted` and a custom `--system-prompt` start the grader cold. `settingSources: []` (SDK path, when available) makes this explicit; the CLI path verifies it via token count.

**Why corrections become code rules, not prompt additions.** A prompt patch exists only in the rubric string. It can't be tested in isolation, can't be bisected, and disappears if the prompt is rewritten. A code rule with a fixture fails deterministically when it regresses, runs in under 50ms, and survives prompt rewrites.

**Why the Stop hook lives in `settings.local.json`.** A frontmatter hook doesn't exist until the skill is invoked — it can't trigger the skill. The Stop hook runs at every turn end and checks whether a CV written during this session has a receipt. `cutover_date` in `config.yml` gates this: the hook is a no-op until the grader has been calibrated against human labels.

**Why the source is frozen during a run.** A motivated builder could edit `cv.md` to retroactively support a claim, then re-run the gate. The guard hook blocks edits to the source, skill folder, and evidence directory while a run is open. Receipt hashes catch shell writes that bypass the hook.

---

## Measure Before You Gate

The gate ships with `cutover_date: "2099-01-01"`. Auto-blocking activates only after:

1. ~40 human-confirmed labels (agree / disagree / arguable) on real grader output
2. Precision, recall, and false-alarm rate measured on a held-out split
3. Two baselines must behave: a CV of verbatim source lines passes; an empty source supports nothing
4. User manually updates `cutover_date` to today

This prevents the gate from auto-fixing correct claims before calibration.

---

## Stack

| Component | Technology |
|---|---|
| Gate script | Node.js ESM, no external deps |
| PDF extraction | `pdfjs-dist` (local) → `pdftotext` → `strings` fallback |
| Isolated grader | `claude -p --restricted --system-prompt` via `spawnSync` |
| PDF/page render | `pdftoppm` (optional; needed for S5 reader facts) |
| Evidence output | JSON receipt + HTML claim ledger; sha256 via Node `crypto` |
| Learned rules | `data/cv-gate/learned-rules.json` (outside skill; survives upgrades) |

---

## File Map

```
cv-gate/
  SKILL.md                 skill contract, guard hook declaration, preflight line
  config.yml               pinned model IDs, cutover_date, limits
  package.json             pdfjs-dist only
  scripts/
    cv-gate.mjs            gate state machine (S0–S6), run lifecycle, fix rounds
    rules.mjs              deterministic rules R0–R7 + regression test runner
    grader.mjs             HTML-aware claim extraction + LLM grading
    model-call.mjs         isolated claude -p wrapper + isolation probe
    pdf-read.mjs           PDF text extraction with fallback chain
    evidence.mjs           receipt + evidence HTML generation
    eval.mjs               Phase 1 eval: precision/recall/F1 on labelled set
  prompts/
    grader.json            rubric + JSON schema
    second-opinion.json    second-grader rubric
    reader-facts.json      reader facts extraction
    alignment.json         requirement → claim mapping
  fixtures/
    r1-added-cert.json     R1: cert title not in source → FAIL
    r4-tenure-added-word.json  R4: content word added to tenure → FAIL
    r5-cadence-mismatch.json   R5: weekly forum that is monthly in source → FAIL
    identity-pass.json     verbatim source contact line → PASS
  references/
    definition-of-good.md  G1–G10 proof properties
    fix-rounds.md          fix round diff rules
```

---

## Phase Status

- [x] **Phase 0** — Probes: self-test, isolation probe, guard hook, Stop hook
- [x] **Phase 1** — Measure: HTML-aware extraction, grader calls, second opinion, receipts on two real CVs
- [ ] **Phase 2** — Gate: human labels, eval report, activate `cutover_date`, fix rounds
- [ ] **Phase 3** — Reader: page PNGs, reader facts, alignment map, evidence screenshot
- [ ] **Phase 4** — Trigger: `cutover_date` update, `/cv-gate-learn` integration, escape capture
