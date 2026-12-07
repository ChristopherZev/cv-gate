# cv-gate

**Antagonist CV grader — an isolated Claude Opus 5.5 process grades a finished tailored CV against the candidate's source document, proves nothing was fabricated, and turns every correction into a deterministic test.**

The builder never grades its own output.

---

## The Problem

Tailored CVs drift. A CV writer (human or model) selects and rewords claims from a source document. Over multiple iterations, claims get inflated — a weekly cadence becomes attributed to the wrong forum, "enhancements to an API" becomes "delivered an API", a number's noun quietly changes. The writer has too much context to notice.

Existing provenance gates check whether a number exists *anywhere* in the source. They miss the noun the number was attached to. They miss ownership inflation. They miss completion inflation on in-progress work. And when the writer runs the check in the same session that produced the CV, they're grading their own work.

**cv-gate solves this with architectural separation**: a fresh Claude process with no prior context, no tools, and a custom rubric grades every claim in the CV. An isolation probe on each run verifies the grader's whole context (cached tokens included) is under 1,500 tokens and that the configured model served it. Leaked tools or project context add thousands, and the run stops with ERROR.

---

## How It Works

```
S0  self-test + isolation probe   deterministic fixtures pass; grader token count verified
S1  PDF / HTML pair check          stale PDF → ERROR before grading
S2  deterministic rules (R0–R7)   no model; covers skills, certs, cadence, vocab, layout
S3  PDF page render                page PNGs for reader facts (requires pdftoppm)
S4  LLM claim grader               Opus 5.5 per claim; Sonnet 5.5 second opinion on disputed
S5  reader facts + alignment       planned (Phase 3): page image + JD; advisory
S6  evidence + receipt             sha256 of PDF/HTML/source/prompts/ledger; claim ledger
```

Each stage is a checkpoint. A failure exits with an outcome and writes evidence. Nothing is silently passed.

**Four outcomes, kept separate:**

| Outcome | Meaning |
|---|---|
| `PASS` | Receipt issued. All claims sourced. |
| `FAIL` | A defect. Triggers fix rounds (up to 3). |
| `OWNER CALL` | Graders disagree, or claim is genuinely arguable. Comes to the user once; answer saved as a rule. |
| `ERROR` | Gate could not judge (isolation failed, model mismatch, CV unreadable, too few claims, grader error, attention check missed). Never passes. Never fixes. |

---

## Install in Your Project

cv-gate is a Claude Code skill, also packaged as a plugin. It works with any CV workflow that produces a PDF (and ideally the HTML it was built from) next to a master CV in Markdown.

### Requirements

- [Claude Code](https://code.claude.com), a recent version whose `claude -p` supports `--safe-mode`, `--restricted` and `--tools` (tested with 2.1.337). The grader runs as an isolated `claude -p` call using your existing login. Each run makes Opus and Sonnet calls billed to your account.
- Node.js 20+
- A PDF reader: the skill's `pdfjs-dist` dependency (installed below), or poppler's `pdftotext`. Without one the gate stops with ERROR. Poppler's `pdftoppm` also enables page renders.

### 1. Add the skill

Pick one.

**As a plugin** (all your projects; updates with `/plugin update`):

```
/plugin install cv-gate --marketplace ChristopherZev/cv-gate
```

On older Claude Code: `/plugin marketplace add ChristopherZev/cv-gate`, then `/plugin install cv-gate@cv-gate-marketplace`. The skill is then `/cv-gate:cv-gate`. Plugins do not run `npm install`; the first time `/cv-gate:cv-gate` cannot read a PDF, it tells Claude to install the PDF dependency into the plugin folder, or install poppler yourself. Plugin updates replace that folder, so this can happen again after an update.

**As a project skill** (the gate is tied to one CV project):

```bash
git clone https://github.com/ChristopherZev/cv-gate .claude/skills/cv-gate
npm install --prefix .claude/skills/cv-gate
```

**As a personal skill** (all projects): clone into `~/.claude/skills/cv-gate` instead, and run `npm install` there.

The edit guard finds the skill in any of these locations.

### 2. Point it at your files

The gate expects, relative to your project root:

| What | Default | Required |
|---|---|---|
| Master CV (source of truth) | `cv.md` | yes |
| Finished CVs | `output/cv-*.pdf` | yes |
| HTML each PDF was built from (same name, `.html`) | same folder as the PDF, or `html_dirs` | recommended |
| Contact info for R2 | `config/profile.yml` (`email:`, `linkedin:`) | no |
| CV HTML template for R6 | `templates/cv-template.html` | no |
| Application tracker (sent CVs become report-only) | `data/applications.md` | no |

If your layout differs, copy the example config to your project root and edit it:

```bash
cp .claude/skills/cv-gate/.cv-gate.example.yml .cv-gate.yml
```

Every key is documented in [`.cv-gate.example.yml`](.cv-gate.example.yml). Keep project settings in `.cv-gate.yml`, not in the skill's `config.yml`, so you can update the skill with `git pull`.

**Master CV format.** Any Markdown works for claim grading. The deterministic rules look for `#### Skills` (lines like `- **Category**: a, b, c`) and `#### Certifications` sections; if absent, those checks have nothing to compare and pass.

### 3. Optional integrations

- **Auto-fix rebuilds.** Set `regenerate_cmd` (e.g. `node generate-pdf.mjs {name}`) so fix rounds can rebuild the PDF after editing the HTML. Without it, the gate writes the fixed HTML and asks you to rebuild.
- **Your own checks (R0).** Set `pipeline_gates` to ES modules exporting `checkVariant(cvText, cvMd)` and/or `checkLayout(cvHtml, cvMd)`, each returning `{ errors: [], warnings: [] }`. A configured module that fails to import is an error, never a silent skip.
- **Stop hook.** To be reminded at the end of every turn when a CV has no receipt: with the plugin, add `stop_hook: true` to the project's `.cv-gate.yml` (the plugin's hook does nothing in projects that have not opted in). With a skill install, add to `.claude/settings.local.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/.claude/skills/cv-gate/scripts/cv-gate.mjs\" --hook"
          }
        ]
      }
    ]
  }
}
```

It does nothing until `cutover_date` (see [Measure Before You Gate](#measure-before-you-gate)). If a run crashes, the hook names the command to abort it; runs older than `run_timeout_minutes` are closed automatically.

### 4. Verify

```bash
node .claude/skills/cv-gate/scripts/cv-gate.mjs --self-test   # fixtures, no model calls
node .claude/skills/cv-gate/scripts/cv-gate.mjs --status      # finds your CVs?
```

Then in Claude Code: `/cv-gate`.

### 5. Ignore gate output

The gate writes receipts, evidence and run state containing your CV text. Add to your project's `.gitignore`:

```
output/evidence/
data/cv-gate/
```

---

## Commands

```bash
/cv-gate                        # grade the newest ungated CV
/cv-gate <html | pdf | #num>    # grade a specific file
/cv-gate <cv> report            # report only — no auto-fix (enforced for already-sent CVs)
/cv-gate status                 # list CVs with no valid receipt
```

Direct script use (paths relative to the skill folder):

```bash
node scripts/cv-gate.mjs --run [cv.pdf] [--report-only]   # grade; exit 0 PASS · 1 FAIL · 2 OWNER CALL · 3 ERROR
node scripts/cv-gate.mjs --status                         # list CVs and receipts
node scripts/cv-gate.mjs --self-test                      # run all fixtures, no model calls
node scripts/cv-gate.mjs --preflight                      # self-test + list ungated CVs (run on skill load)
node scripts/cv-gate.mjs --abort                          # close a stuck run as ERROR
node scripts/cv-gate.mjs --hook | --guard-check           # Stop hook / edit guard (called by Claude Code)
```

`/cv-gate-learn` (turn a correction into a permanent rule) is planned for Phase 4.

---

## Deterministic Rules (R0–R7)

Rules run before the LLM grader. They are pure functions with regression fixtures. A broken fixture aborts the skill load.

| Rule | What it checks |
|---|---|
| R0 | Optional: runs your pipeline's own checks from `pipeline_gates` (read-only import); skipped if none configured |
| R1 | Every item in the CV's Skills section appears somewhere in the source. Every certification is in the source's `#### Certifications` section (if the source has none, any listed certification fails). |
| R2 | Email and LinkedIn from `profile_file` appear on the CV (skipped if no profile) |
| R3 | New acronym (`GDPR`) or digit-bearing term (`S3`, `EC2`) not in the source → FAIL. Allow extras with `r3_allow` in `.cv-gate.yml`. |
| R4 | "N+ years" clause adds no content word missing from source's tenure sentence |
| R5 | A cadence word (weekly, monthly, quarterly) must be paired in source with the same forum |
| R6 | Only CSS class names from `template_file` (or the CV's own `<style>` block) used |
| R7 | Learned rules from `<data_dir>/learned-rules.json` |

---

## LLM Grader Design

**Isolation is proven, not assumed.** Grader calls run `claude -p --safe-mode --restricted --tools "" --strict-mcp-config --disable-slash-commands --no-session-persistence --system-prompt <rubric>` from an empty temp directory: no tools, MCP servers, skills, CLAUDE.md, settings or project files. Each run first makes a probe call with the same flags and checks the total context (input + cache-creation + cache-read tokens) is under `isolation_max_context_tokens` (1,500; the baseline is about 600) and that the configured model served it. Either check failing is an ERROR. Result and model ID go into the receipt.

**What the grader sees:**
- System: the rubric only
- User: source document with line numbers (static — caches across batches), then claims as a JSON array marked as data to judge
- It never sees the job description (third-party text, not needed to judge truth)

**Per-claim output:** cited lines with verbatim quotes; `supported` yes/no; one yes/no per inflation property (quantity, scope, role, completion, cadence, tenure, tool, attribution); `arguable` yes/no; one-line explanation; fix in source wording or "delete".

**Planted claims.** The script mixes source lines into the claims at random positions, about 10% of the claim count: each verbatim line (must pass) is paired with a mutated copy (must fail: first number × 3 + 1, or an invented scope when the line has no number). The grader is not told. A miss rate above `max_miss_rate`, or no planted claim graded at all, is an ERROR. Miss rate is logged in the receipt.

**Second opinion.** Sonnet 5.5 re-judges claims Opus failed or marked arguable. Both fail → FAIL. They disagree → OWNER CALL.

---

## Fix Rounds

After `cutover_date`, claims both graders reject are auto-fixed: the claim is deleted, or replaced with the grader's wording when every word of it is in the source. Other rewrites are rejected and logged. The PDF is rebuilt with your `regenerate_cmd` and the rebuilt pair is assessed again from scratch, second opinion included. Every change is logged to `fix-rounds.json`. After `max_fix_rounds` failed rounds the result is FAIL. Rule failures are never auto-fixed. Details: [references/fix-rounds.md](references/fix-rounds.md).

**Already-sent CVs are never touched.** If a tracker line names the CV (its file name, or its company-role slug) and has a status from `tracker_statuses` as a whole cell or word, the run is report-only, enforced in the script. Before the first fix round the original HTML is saved to the evidence folder as `<name>.before-fix.html`. Placeholders in `regenerate_cmd` are shell-quoted.

---

## Corrections Become Checks

```
user corrects a claim
        ↓
/cv-gate-learn "<correction>"          (planned — Phase 4)
        ↓
learn.mjs parses it, verifies the bad example fails and the good one passes
        ↓
writes to <data_dir>/learned-rules.json + a new regression fixture
        ↓
self-test now catches this class of error on every future run
```

The rubric states principles with examples. It does not accumulate incident patches. When three learned rules share a shape, the script proposes one general rule to replace them.

---

## Architecture Decisions

**Why the builder can't grade itself.** A Claude session that wrote the CV has accumulated context — the system prompt framing the work as "tailored from source", the confirmed edits, the user's approval of intermediate steps. It has motivated reasoning. The isolation flags and an empty working directory start the grader cold, and the probe verifies it via total token count.

**Why corrections become code rules, not prompt additions.** A prompt patch exists only in the rubric string. It can't be tested in isolation, can't be bisected, and disappears if the prompt is rewritten. A code rule with a fixture fails deterministically when it regresses, runs in under 50ms, and survives prompt rewrites.

**Why the Stop hook lives in `settings.local.json`.** A frontmatter hook doesn't exist until the skill is invoked — it can't trigger the skill. The Stop hook runs at every turn end and blocks while any CV in `output_dir` lacks a valid receipt (set `skip_numbered_cvs` to ignore batch-numbered CVs). `cutover_date` in `config.yml` gates this: the hook is a no-op until the grader has been calibrated against human labels.

**Why the source is frozen during a run.** A motivated builder could edit the master CV to retroactively support a claim, then re-run the gate. The guard hook blocks edits to the source, the CV being graded, `.cv-gate.yml`, skill folder, and evidence directory while a run is open. A receipt is valid only while both the PDF and the source still match its hashes, which catches shell writes that bypass the hook.

---

## Measure Before You Gate

The gate ships with `cutover_date: "2099-01-01"`. Until that date every run is report-only (no auto-fix) and the Stop hook never blocks. Set it only after:

1. ~40 human-confirmed labels on real grader output, in `<data_dir>/labelled-set.jsonl` (format in `scripts/eval.mjs`)
2. Precision, recall, and false-alarm rate measured on a held-out split: `node .claude/skills/cv-gate/scripts/eval.mjs` from the project root
3. Two baselines must behave: a CV of verbatim source lines passes; an empty source supports nothing
4. User manually updates `cutover_date` to today

This prevents the gate from auto-fixing correct claims before calibration.

---

## Stack

| Component | Technology |
|---|---|
| Gate script | Node.js 20+ ESM; one dependency (`pdfjs-dist`) |
| PDF extraction | `pdfjs-dist` (local) → `pdftotext` → `strings` fallback |
| Isolated grader | `claude -p` with isolation flags, from an empty temp dir, via `spawnSync` |
| PDF/page render | `pdftoppm` (optional; needed for S5 reader facts) |
| Evidence output | JSON receipt + HTML claim ledger; sha256 via Node `crypto` |
| Config | skill `config.yml` defaults, overridden by project `.cv-gate.yml` |
| Learned rules | `<data_dir>/learned-rules.json` (outside skill; survives upgrades) |

---

## File Map

```
cv-gate/
  SKILL.md                 skill contract, guard hook declaration, preflight line
  .claude-plugin/          plugin.json + marketplace.json (plugin install)
  hooks/hooks.json         plugin Stop hook (acts only where stop_hook: true)
  .github/workflows/       CI: syntax, rules and fixture self-tests on Node 20/22/24
  LICENSE                  MIT
  CHANGELOG.md             release notes
  config.yml               defaults: pinned model IDs, cutover_date, limits, paths
  .cv-gate.example.yml     per-project override template (copy to project root)
  package.json             pdfjs-dist only; `npm test` runs the self-tests
  scripts/
    cv-gate.mjs            gate state machine (S0–S6), run lifecycle, fix rounds
    paths.mjs              project root + config resolution, all read/write paths
    rules.mjs              deterministic rules R0–R7 + regression test runner
    grader.mjs             HTML-aware claim extraction + LLM grading
    model-call.mjs         isolated claude -p wrapper + isolation probe
    pdf-read.mjs           PDF text extraction with fallback chain
    evidence.mjs           receipt + evidence HTML generation
    eval.mjs               eval CLI: precision/recall/F1 on your labelled set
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
    fix-rounds.md          fix round rules and evidence
  docs/
    case-study.md          why the gate exists, worked example
```

Each graded CV gets an evidence folder (`<evidence_dir>/<cv name>/`): `claim-ledger.json`, `rules-findings.json`, `isolation-probe.json`, `evidence.html`, and on PASS `receipt.json` (hashes of PDF, HTML, source, prompts, ledger and rule findings; model IDs; token usage). Fix rounds add `fix-rounds.json` and `<name>.before-fix.html`.

---

## Phase Status

- ⬜ **Phase 0** — Probes: self-test, isolation probe, guard hook, Stop hook
- ⬜ **Phase 1** — Measure: HTML-aware extraction, grader calls, second opinion, receipts on two real CVs
- ⬜ **Phase 2** — Gate: human labels, eval report, activate `cutover_date`, fix rounds
- ⬜ **Phase 3** — Reader: page PNGs, reader facts, alignment map, evidence screenshot
- ⬜ **Phase 4** — Trigger: `cutover_date` update, `/cv-gate-learn` integration, escape capture

---

## License

[MIT](LICENSE)
