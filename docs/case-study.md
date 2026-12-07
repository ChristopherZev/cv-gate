# cv-gate: Implementation Case Study

**Problem → Architecture → Bugs Found → Results → Lessons**

---

## Context

Tailored CVs are written by selecting and rewording claims from a source document. When a language model both writes the CV and runs the provenance check in the same context window, it grades its own work — with accumulated context, prior approvals, and motivated reasoning all present. In a session where this was tested, the builder passed its own provenance check on two CVs that together contained nine specific defects.

This case study documents the design and implementation of `cv-gate`: a standalone Claude Code skill that runs an isolated Claude Opus 5.5 process as the grader, so the builder is architecturally prevented from reviewing its own output.

---

## Design Goals

| Goal | Property |
|---|---|
| **Sourced** | Every claim traceable to a line in the source document with a verbatim quote |
| **Not inflated** | Quantity, scope, role, completion, cadence, tenure, tool, attribution each checked |
| **Fixed sections add nothing** | Skills, certs, education, contact — deterministic diff against source |
| **No new named terms** | Vocabulary diff; new acronym or mid-sentence capitalized term → must-judge |
| **PDF matches HTML** | Extracted PDF text equals HTML text in order |
| **Reader facts** | A fresh reader with the page image recovers name, title, employer, top-requirement evidence |
| **Grader was isolated** | Isolation probe verifies ≤ 500 input tokens on every run |
| **Attested** | Receipt: sha256 of PDF, HTML, source, JD, prompts, ledger; model IDs; token usage |

---

## Architecture

The separation between the builder's session and the grader is structural, not prompting-based.

```
Builder session (Claude Code)
│
│  writes CV → generates PDF
│
└─► cv-gate.mjs (Node, no model)
        │
        ├─ S2: rules.mjs  ─────────────────────────────────────► deterministic findings
        │      R0–R7, pure functions, regression fixtures
        │
        └─ S4: model-call.mjs
                │
                └─► claude -p --restricted --system-prompt <rubric>
                        │
                        │  starts cold: no CLAUDE.md, no tools,
                        │  no prior context, no JD
                        │
                        └─► Opus 5.5 (grader)
                                │
                                └─► grades claims against source with line numbers
                                        │
                                        └─► Sonnet 5.5 (second opinion on disputed)
```

**Isolation is proven per-run.** A one-line probe call precedes every grade batch. The returned input token count must be under 500. A leaked project context or CLAUDE.md would add thousands. The token count goes into the receipt.

**What the grader sees:**
- System: the rubric only
- User: source document with line numbers (cached across batches), then claims as a JSON array tagged as data to judge
- Never sees the job description (third-party text, irrelevant to truth)

---

## What Deterministic Rules Catch vs. LLM

| Error class | Caught by | Why |
|---|---|---|
| Added cert title | R1 (deterministic) | Exact set comparison against source section |
| Wrong cadence (weekly vs. monthly) | R5 (deterministic) | Cadence word + forum is a lookup |
| Changed contact row | R2 (deterministic) | Exact match against config |
| New skills category | R1 (deterministic) | Set diff; grader rates new items "arguable" |
| Number inflation (same number, different noun) | S4 (LLM) | Requires semantic understanding of referent |
| Fabricated audience | S4 (LLM) | Absent-entity detection |
| Ownership inflation ("delivered" vs "delivered enhancements to") | S4 (LLM) | Requires comparing scope in cited lines |
| Completion inflation (in-progress presented as done) | S4 (LLM) | Requires reading verb tense in source |

Deterministic checks run in under 50ms with no token cost. The LLM handles inference that code cannot.

---

## Bugs Found During Implementation

### Bug 1 — SDK package does not exist on npm

**Planned approach:** Use `@anthropic-ai/claude-code-sdk` with `settingSources: []` for a documented zero-context isolation path.

**What happened:** The package returns a 404 from the npm registry. Not publicly published.

**Fix:** Rewrote `model-call.mjs` to use `claude -p --restricted --system-prompt <rubric>` via `spawnSync`. The `--restricted` flag removes Bash/code tools. A custom `--system-prompt` replaces the default system prompt, preventing CLAUDE.md from loading. The isolation probe validates both via token count.

---

### Bug 2 — R1 certification check caught wrong rule

**Root cause 1:** The extraction regex was `/Certifications?\s+.../` requiring whitespace directly after "Certifications". The fixture text was `"Certifications: PMP…"` with a colon separator. Extraction found nothing, so R3 (vocabulary) caught the added term instead of R1 (fixed sections).

**Root cause 2:** The self-test `cvText` was a free-text sentence (`"Earned the PMP Professional certification."`), not a section header format.

**Fix:** Updated regex to `/Certifications?\s*:?\s*/i` (colon optional). Changed self-test `cvText` to match the actual format: `"Certifications PMP Professional · Certified ScrumMaster (CSM)"`. Result: 4/4 fixtures pass.

---

### Bug 3 — R3 false positives on PDF all-caps section headers

**Root cause:** PDF text extraction returns all-caps for section headers (PROFESSIONAL, SUMMARY, WORK, CORE, COMPETENCIES). R3 flags new acronyms and mid-sentence capitalized terms not in the source, so it triggered on all section headers.

**Fix:** Extended the R3 allow-list with common CV section header words. These are single-word all-caps terms with no factual claim content.

---

### Bug 4 — R6 false positives on pipeline-added CSS classes

**Root cause:** R6 checks that only CSS classes from the CV template are used. The pipeline adds classes (`avoid-break`, `sub-header`, etc.) defined in the generated CV's own `<style>` block. The extraction regex `/\.class\s*\{/` also missed multi-selector rules like `.avoid-break, .project, .edu-item { }`.

**Fix:** Updated `loadTemplateCssClasses` to also extract all class names from the CV's own `<style>` block using `/\.([a-z][a-z0-9_-]+)/g`. Any class the pipeline defines in the CV itself is considered allowed.

---

### Bug 5 — 0 claims extracted from HTML

**Root cause:** `extractClaims` was a text parser looking for lines starting with `[-•*]\s+`. The `htmlToText` function strips all markup, converting `<li>` elements to plain text without bullet markers. The parser found nothing.

**Fix:** Rewrote `extractClaims` to operate directly on HTML when available, using lightweight regex over known class names: `summary-text` (split into sentences), `competencies-line` (split on `·` and commas), `<li>` items, and `sub-header` divs. Sections tracked by splitting on `section-title` divs. Falls back to the text parser if the HTML yields nothing. Result: 27 claims extracted per CV.

---

### Bug 6 — Grader returned 0 pass / 0 fail / 0 arguable

**Root cause:** The grader prompt schema specified a `grades` array. The model returned a `results` array. The parser did `result?.grades`, got `undefined`, and all 27 claims silently ended up as `outcome: "error"`. The model also returned `verdict: "NOT SUPPORTED"` (string) instead of `supported: false` (boolean), and `reasoning` instead of `explanation`.

**Fix:**
1. Parser checks both `result.grades` and `result.results`
2. Normalization step converts `verdict: "SUPPORTED"` → `supported: true` and `reasoning` → `explanation`
3. Updated grader prompt with a concrete output example to guide future calls toward canonical field names

**Lesson:** JSON Schema without enforcement is a wishlist. The receiver must normalize defensively, and the prompt must show a concrete example, not just a schema.

---

## Phase 1 Results

Both CVs were run in report-only mode (already sent to employer — the script enforces no auto-fix on tracker `Applied+` rows). 27 claims extracted per CV. Planted claims mixed in at 10% to verify grader attention.

### CV A (financial services, security-focused role)

| Outcome | Count |
|---|---|
| Pass | 18 |
| Fail | 5 |
| Arguable | 4 |

**Specific failures:**

| Claim on CV | What source says | Error class |
|---|---|---|
| "7+ years leading [X] security programs" | 7+ years leading AI, infrastructure, platform programs | Scope inflation — domain changed |
| "18 tracked security domains" | 18 tracked metrics across eight areas | Noun swap — domains ≠ metrics |
| "[X] in cloud security" competency tag | Appears in source only as an adoption rollout, not security work | Named term misattributed |
| "reporting weekly to Business Control" | Business Control is monthly; CTO/CIO is weekly | Cadence word attached to wrong forum |
| "escalated to [firmwide] leadership" | Source describes escalation within the division | Scope inflation |

### CV B (financial services, platform delivery role)

| Outcome | Count |
|---|---|
| Pass | 18 |
| Fail | 2 |
| Arguable | 7 |

**Specific failures:**

| Claim on CV | What source says | Error class |
|---|---|---|
| "senior investment and operations stakeholders" | Stakeholder type never specified in source | Fabricated audience |
| "Delivered [API] enabling…" | "Delivered enhancements to [API]" — full delivery not in source | Ownership inflation |

**Coverage:** The session author had pre-identified 9 suspected defects across the two CVs before running the gate. The grader independently found 7 as FAIL and 2 as ARGUABLE, with zero false positives on claims believed clean.

---

## Key Design Decisions

### The builder must not grade itself

A Claude session that wrote a CV has accumulated context: the system prompt framing the work as "tailored from source", confirmed edits, prior approvals. It has motivated reasoning. The fix is structural — a fresh process with a custom system prompt, not a "be more critical" instruction.

### Corrections must become regression fixtures, not prompt patches

Every user correction that gets added to a prompt exists only as a string. It can't be tested in isolation, can't be bisected, and disappears if the prompt is rewritten. A code rule with a fixture fails deterministically when it regresses, runs in under 50ms, and survives prompt rewrites. `/cv-gate-learn` enforces this: it refuses to save a rule unless the bad example fails and the good one passes before writing to disk.

### Measure before you gate

The gate ships with `cutover_date: "2099-01-01"`. Auto-blocking activates only after human labels give a falsifiable precision/recall number. The alternative — shipping the gate immediately — risks auto-fixing correct claims on the first real use. The two baselines that must always hold: a CV of verbatim source lines passes; an empty source supports nothing.

### Source must be frozen during a run

The guard hook blocks edits to the source document, skill folder, and evidence directory while a run is open. Receipt hashes catch shell writes that bypass the hook. Without this, a motivated builder could edit the source to retroactively support a claim and re-run the gate. The gate's value is that the receipt is a proof, not an assertion.

---

## Lessons for AI Teams

**1. Architectural isolation, not role prompting.** Telling a model to "be an adversarial reviewer" in the same context window that wrote the content doesn't work. The context includes the content, the approvals, and the framing. A separate process with no prior context is the minimum viable separation.

**2. JSON Schema is a wishlist without enforcement.** The schema said `supported: boolean`. The model returned `verdict: "NOT SUPPORTED"`. Normalize defensively on the receiver side. Show a concrete example in the prompt. Treat unknown field names as a soft warning so they surface in logs.

**3. Deterministic checks before LLM.** R0–R7 run in under 50ms with no token cost and catch a specific, verifiable error class. The LLM handles the inference that code can't. Mixing them without clear separation makes the error class ambiguous and the cost unpredictable.

**4. Corrections become fixtures.** Every manual re-prompt to fix a recurring error is a fixture waiting to be written. The pattern that caused the error will fire again in a future session. The only durable fix is a code test that fails when the error recurs.

**5. Prove isolation with observable evidence.** "I used `--restricted`" is a claim. "The grader received 2 input tokens on the isolation probe" is evidence. The token count is observable, logged in the receipt, and would be obviously wrong if something leaked. Design for observable guarantees rather than behavioral claims.
