# Changelog

All notable changes to cv-gate. Versions follow [Semantic Versioning](https://semver.org/); before 1.0, minor versions may change behaviour.

## [0.2.0] — 2026-12-07

Works in any project, and fails closed.

### Added
- Install as a Claude Code plugin (`.claude-plugin/plugin.json`, marketplace in the same repo), or as a skill in a project or `~/.claude/skills`.
- Per-project configuration in `.cv-gate.yml` (template: `.cv-gate.example.yml`): source file, output and evidence folders, CV file prefix, tracker, optional pipeline gates (R0) and PDF rebuild command.
- Exit codes: PASS 0, FAIL 1, OWNER CALL 2, ERROR 3.
- `--abort` closes a stuck run; runs older than `run_timeout_minutes` expire.
- Fix-round evidence: `fix-rounds.json` and the original HTML as `<name>.before-fix.html`.
- Receipts carry prompt, claim-ledger and rule-finding hashes.
- `node scripts/eval.mjs` measures the grader against your labels.
- Optional plugin Stop hook, enabled per project with `stop_hook: true`.
- MIT license, CI self-test on Node 20, 22 and 24.

### Changed
- The grader runs with no tools, MCP servers, skills, CLAUDE.md or settings, from an empty temp folder. The isolation probe counts cached tokens and checks the served model; a failed probe is ERROR.
- Before `cutover_date`, every run is report-only.
- Claim extraction works on any HTML or PDF text, not one template's class names.
- R1 checks every listed skill against the source. R3 no longer allows domain acronyms by default and also checks digit-bearing terms (`r3_allow` to extend).
- Fix rounds re-assess the rebuilt PDF and HTML from scratch, second opinion included.
- Tracker matching uses the CV file name or company-role slug, with the status as a whole cell or word.

### Fixed
- A CV that could not be graded (no `claude`, no claims extracted, grader errors) was issued a PASS receipt. It is now ERROR.
- Inflation checks were inverted.
- Self-test read the project's profile and learned rules, so the skill refused to load for some users.
- Shell injection through file names in the PDF rebuild command.
- HTML injection in `evidence.html`.
- Stop hook ignored `stop_hook_active` and could block every turn after a crash.
- Model names in `config.yml` were never read.
- Planted attention checks failed a perfect grader when the source had no numbers.
- Page rendering crashed (`require` in an ES module).

## [0.1.0] — 2026-12-07

Initial release, extracted from a private CV pipeline.
