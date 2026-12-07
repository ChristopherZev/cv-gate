#!/usr/bin/env node
/**
 * cv-gate.mjs — Main entry for the CV Gate skill
 *
 * Modes:
 *   --preflight           Self-test + find ungated CVs → open run record (called at skill load)
 *   --self-test           Run all fixture tests (exit 0/1)
 *   --hook                Stop hook: exit 2 if open run or ungated interactive CV
 *   --guard-check         Read stdin JSON tool input, block if protected file + run open
 *   --run [target]        Run full gate on a specific CV (or newest ungated)
 *   --run <path> --report-only  Report only, no fix rounds
 *   --status              List CVs with no valid receipt
 *   --abort               Close a stuck open run as ERROR
 *   --check <pdf>         Alias for --run <pdf> --report-only
 */

import {
  readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync, unlinkSync,
} from 'fs';
import { join, dirname, basename, extname, resolve, sep } from 'path';
import { createHash } from 'crypto';

import {
  SKILL_DIR, PROJECT_DIR, PATHS, CV_PREFIX, REGENERATE_CMD, loadConfig, rel,
} from './paths.mjs';

const OPEN_RUN_PATH = PATHS.openRun;
const CV_MD_PATH = PATHS.source;
const OUTPUT_DIR = PATHS.outputDir;
const EVIDENCE_DIR = PATHS.evidenceDir;
const RUNS_DIR = PATHS.runsDir;

// Protected files during an open run
const PROTECTED = [
  CV_MD_PATH,
  PATHS.profile,
  PATHS.projectConfig,
  SKILL_DIR,
  PATHS.dataDir,
  EVIDENCE_DIR,
];

function hashFile(p) {
  if (!existsSync(p)) return null;
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function hashString(s) {
  return createHash('sha256').update(s).digest('hex');
}


// Exit codes for --run: PASS 0 · FAIL 1 · OWNER CALL 2 · ERROR 3
const EXIT = { pass: 0, fail: 1, 'owner-call': 2, error: 3 };

function beforeCutover(config = loadConfig()) {
  return new Date() < new Date(config.cutover_date || '2099-01-01');
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function readOpenRun() {
  if (!existsSync(OPEN_RUN_PATH)) return null;
  try { return JSON.parse(readFileSync(OPEN_RUN_PATH, 'utf-8')); }
  catch { return null; }
}

/** Close an open run that has outlived run_timeout_minutes (crash, kill, timeout). */
function expireStaleRun() {
  const run = readOpenRun();
  if (!run) return null;
  const limitMin = parseFloat(loadConfig().run_timeout_minutes || '30');
  const ageMin = (Date.now() - new Date(run.opened_at || 0).getTime()) / 60000;
  if (!(ageMin > limitMin)) return run;
  closeRun('error', { error: `stale: open ${Math.round(ageMin)} min (limit ${limitMin})` });
  return null;
}

function writeOpenRun(runData) {
  if (!existsSync(dirname(OPEN_RUN_PATH))) mkdirSync(dirname(OPEN_RUN_PATH), { recursive: true });
  writeFileSync(OPEN_RUN_PATH, JSON.stringify(runData, null, 2));
}

function closeRun(outcome, details = {}) {
  const run = readOpenRun();
  if (!run) return;
  const closed = { ...run, ...details, outcome, closed_at: new Date().toISOString() };
  if (!existsSync(RUNS_DIR)) mkdirSync(RUNS_DIR, { recursive: true });
  writeFileSync(join(RUNS_DIR, `${run.run_id}.json`), JSON.stringify(closed, null, 2));
  if (existsSync(OPEN_RUN_PATH)) unlinkSync(OPEN_RUN_PATH);
}

function readReceipt(pdfPath) {
  const name = basename(pdfPath, '.pdf');
  const p = join(EVIDENCE_DIR, name, 'receipt.json');
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return null; }
}

function isInteractiveCvName(name) {
  if (!name.startsWith(CV_PREFIX)) return false;
  // Optional: projects that batch-generate <prefix><number>-… CVs can exclude them from the gate
  const skipNumbered = /^(true|yes|1)$/i.test(String(loadConfig().skip_numbered_cvs || ''));
  return !(skipNumbered && /^\d+-/.test(name.slice(CV_PREFIX.length)));
}

function findCvPdfs() {
  if (!existsSync(OUTPUT_DIR)) return [];
  return readdirSync(OUTPUT_DIR)
    .filter(f => f.endsWith('.pdf') && f.startsWith(CV_PREFIX))
    .map(f => join(OUTPUT_DIR, f));
}

function findNewestCvHtml(pdfPath) {
  const name = basename(pdfPath, '.pdf');
  const undated = name.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  // Exact name first, then without date suffix (cv-co-role.html vs cv-co-role-2026-12-07.pdf)
  const dirs = [dirname(pdfPath), ...PATHS.htmlDirs];
  const candidates = [
    ...dirs.map(d => join(d, `${name}.html`)),
    ...dirs.map(d => join(d, `${undated}.html`)),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * True if the tracker shows this CV was already sent. A tracker line matches the
 * CV when it contains the CV file name, or its slug once the line is reduced to
 * a-z0-9 and dashes (so "| Acme | Backend Engineer |" matches cv-acme-backend-engineer).
 * The status must be a whole table cell, or a whole word on a non-table line.
 */
function isTrackerApplied(pdfPath) {
  const dataPath = PATHS.tracker;
  if (!dataPath || !existsSync(dataPath)) return false;
  const name = basename(pdfPath, '.pdf');
  const slug = name.slice(CV_PREFIX.length).replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/^\d+-/, '').toLowerCase();
  if (slug.length < 3) return false;
  const statuses = String(loadConfig().tracker_statuses || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

  for (const line of readFileSync(dataPath, 'utf-8').split('\n')) {
    const lower = line.toLowerCase();
    const flat = lower.replace(/[^a-z0-9]+/g, '-');
    if (!lower.includes(name.toLowerCase()) && !`-${flat}-`.includes(`-${slug}-`)) continue;
    if (line.includes('|')) {
      const cells = lower.split('|').map(c => c.trim().replace(/[*_`]/g, ''));
      if (cells.some(c => statuses.includes(c))) return true;
    } else if (statuses.some(st => new RegExp(`\\b${st.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lower))) {
      return true;
    }
  }
  return false;
}

// ───────────────────────── modes ────────────────────────────

async function runSelfTest() {
  let failed = 0;

  // Test 1: Rules self-test
  try {
    const { runAllRules } = await import('./rules.mjs');
    const findings = runAllRules(
      'Certifications PMP Professional · Certified ScrumMaster (CSM)',
      '<div>PMP Professional · Certified ScrumMaster (CSM)</div>',
      '#### Certifications\n\nCertified ScrumMaster (CSM) · Product Management Certificate (PMC)\n',
      { isolated: true }
    );
    const r1 = findings.filter(f => f.rule === 'R1');
    if (r1.length === 0) {
      console.error('❌ self-test: R1 should catch PMP not in certifications');
      failed++;
    }
  } catch (err) {
    console.error(`❌ self-test: rules import failed: ${err.message}`);
    failed++;
  }

  // Test 3: Fixture tests
  const fixtureDir = join(SKILL_DIR, 'fixtures');
  if (existsSync(fixtureDir)) {
    const fixtures = readdirSync(fixtureDir).filter(f => f.endsWith('.json'));
    for (const fname of fixtures) {
      try {
        const fixture = JSON.parse(readFileSync(join(fixtureDir, fname), 'utf-8'));
        if (!fixture.test) continue;

        const { runAllRules } = await import('./rules.mjs');
        const findings = runAllRules(
          fixture.cvText || '',
          fixture.cvHtml || '',
          fixture.cvMd || '',
          // Fixtures are pure: never read the project's profile, learned rules or pipeline gates
          { isolated: true, profile: fixture.profile ?? {}, learnedRules: fixture.learnedRules ?? [] }
        );

        if (fixture.expectRule) {
          const found = findings.some(f => f.rule.startsWith(fixture.expectRule));
          if (!found) {
            console.error(`❌ fixture "${fname}": expected rule ${fixture.expectRule}, got [${findings.map(f => f.rule).join(', ')}]`);
            failed++;
          } else {
            // good
          }
        }
        if (fixture.expectPass) {
          const errors = findings.filter(f => f.severity === 'error');
          if (errors.length > 0) {
            console.error(`❌ fixture "${fname}": expected pass, got errors: ${errors.map(f => f.message).join('; ')}`);
            failed++;
          }
        }
      } catch (err) {
        console.error(`❌ fixture "${fname}": ${err.message}`);
        failed++;
      }
    }
    if (fixtures.length > 0 && failed === 0) {
      console.log(`✅ ${fixtures.length} fixtures passed`);
    }
  }

  if (failed === 0) {
    console.log(`✅ cv-gate self-test passed`);
  } else {
    console.error(`❌ cv-gate self-test: ${failed} failure(s)`);
  }

  return failed === 0;
}

async function runPreflight() {
  // 1. Self-test first — exit non-zero if it fails
  const ok = await runSelfTest();
  if (!ok) {
    console.error('⛔ Preflight failed: self-test did not pass. Gate refuses to load.');
    process.exit(1);
  }

  // 2. Check for open run from previous session (stale runs are closed as ERROR)
  const openRun = expireStaleRun();
  if (openRun) {
    // Verify source hasn't changed
    const currentCvMdHash = hashFile(CV_MD_PATH);
    if (currentCvMdHash !== openRun.cv_md_hash) {
      console.error(`⛔ Source freeze violated: ${basename(CV_MD_PATH)} changed during open run ${openRun.run_id}. Run voided.`);
      closeRun('error', { error: 'source-changed' });
    } else {
      console.log(`⚠️  Open run found: ${openRun.run_id} (${openRun.cv_path || 'unknown CV'}) — use /cv-gate to continue`);
    }
  }

  // 3. Find ungated CVs
  const ungated = findUngatedCvs();
  if (ungated.length > 0) {
    console.log(`📋 ${ungated.length} ungated CV(s) found: ${ungated.map(p => basename(p)).join(', ')}`);
    console.log(`Run /cv-gate to grade the newest, or /cv-gate status to see all.`);
  } else {
    console.log(`✅ All CVs are gated or no CVs found.`);
  }
}

function findUngatedCvs() {
  return findCvPdfs().filter(pdf => {
    if (!isInteractiveCvName(basename(pdf))) return false;
    const receipt = readReceipt(pdf);
    if (!receipt) return true;
    // A receipt is valid only for the exact PDF and source it was issued for
    return receipt.cv_pdf_hash !== hashFile(pdf) || receipt.cv_md_hash !== hashFile(CV_MD_PATH);
  });
}

async function runHookCheck() {
  // Stop hook. Exit 2 (block) if a gate run is open or an interactive CV has no
  // valid receipt. Does nothing before cutover_date, and never blocks twice in a
  // row (stop_hook_active arrives in the hook's stdin JSON).
  let input = '';
  if (!process.stdin.isTTY) for await (const chunk of process.stdin) input += chunk;
  let payload = {};
  try { payload = JSON.parse(input || '{}'); } catch {}
  if (payload.stop_hook_active === true || process.env.stop_hook_active === 'true') process.exit(0);

  // The plugin's Stop hook runs in every project; it acts only where the project opted in
  if (process.argv.includes('--opt-in') && !/^(true|yes|1)$/i.test(String(loadConfig().stop_hook || ''))) process.exit(0);

  if (beforeCutover()) process.exit(0);

  const openRun = expireStaleRun();
  if (openRun) {
    if (hashFile(CV_MD_PATH) !== openRun.cv_md_hash) {
      closeRun('error', { error: 'source-changed' });
      process.stderr.write(`CV Gate: open run voided because ${basename(CV_MD_PATH)} changed. Run /cv-gate to restart.`);
      process.exit(0);
    }
    process.stderr.write(`CV Gate: a gate run is open (${openRun.run_id}). Finish it with /cv-gate, or abort it with: node "${SKILL_DIR}/scripts/cv-gate.mjs" --abort`);
    process.exit(2);
  }

  const ungated = findUngatedCvs();
  if (ungated.length > 0) {
    process.stderr.write(`CV Gate: ${ungated.length} ungated CV(s) need grading: ${ungated.map(p => basename(p)).join(', ')}. Run /cv-gate to grade.`);
    process.exit(2);
  }

  process.exit(0);
}

function runAbort() {
  const run = readOpenRun();
  if (!run) { console.log('No open gate run.'); return; }
  closeRun('error', { error: 'aborted by user' });
  console.log(`Aborted open run ${run.run_id} (recorded as ERROR).`);
}

async function runGuardCheck() {
  // Read stdin for the tool input JSON
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  const openRun = expireStaleRun();
  if (!openRun) {
    process.exit(0); // No open run — allow
  }

  let toolInput;
  try { toolInput = JSON.parse(input); } catch { process.exit(0); }

  const filePath = toolInput?.tool_input?.file_path || toolInput?.tool_input?.notebook_path || toolInput?.file_path || '';
  if (!filePath) process.exit(0);

  const absPath = resolve(PROJECT_DIR, filePath);

  // Exact file or anything inside a protected directory (not mere name prefixes)
  // The CV being graded is frozen too: the PDF/HTML pair must stay what was graded
  const frozen = [...PROTECTED, openRun.cv_path, openRun.html_path];
  const isProtected = frozen.some(p => p && (absPath === resolve(p) || absPath.startsWith(resolve(p) + sep)));
  if (isProtected) {
    // Also verify source hasn't already changed
    const currentCvMdHash = hashFile(CV_MD_PATH);
    if (currentCvMdHash !== openRun.cv_md_hash) {
      closeRun('error', { error: 'source-changed' });
      process.stderr.write('CV Gate: source changed — open run voided. Guard released.');
      process.exit(0);
    }
    process.stderr.write(`CV Gate: cannot edit "${basename(filePath)}" while a gate run is open. Close the run first with /cv-gate.`);
    process.exit(2);
  }

  process.exit(0);
}

async function runStatus() {
  const ungated = findUngatedCvs();
  const all = findCvPdfs();

  console.log(`CV Gate Status — ${new Date().toISOString()}`);
  console.log(`Total CVs: ${all.length} | Ungated: ${ungated.length}`);
  console.log('');

  for (const pdf of all) {
    const receipt = readReceipt(pdf);
    const applied = isTrackerApplied(pdf);
    const name = basename(pdf);
    if (receipt) {
      const pdfOk = receipt.cv_pdf_hash === hashFile(pdf);
      const srcOk = receipt.cv_md_hash === hashFile(CV_MD_PATH);
      const why = !pdfOk ? ' (PDF changed, re-gate needed)' : !srcOk ? ' (source changed, re-gate needed)' : '';
      console.log(`  ${pdfOk && srcOk ? '✅' : '⚠️ '} ${name} — ${receipt.outcome?.toUpperCase() || 'UNKNOWN'}${why}${applied ? ' [Applied+]' : ''}`);
    } else {
      console.log(`  ❌ ${name} — no receipt${applied ? ' [Applied+ — report only]' : ''}`);
    }
  }

  if (ungated.length > 0) {
    console.log('');
    console.log(`Run /cv-gate to grade the newest ungated CV.`);
  }
}

async function runGate(target, reportOnly = false) {
  const config = loadConfig();

  // Resolve target CV
  let pdfPath, htmlPath;
  if (target) {
    if (target.endsWith('.pdf') && existsSync(target)) {
      pdfPath = target;
    } else if (target.endsWith('.html') && existsSync(target)) {
      htmlPath = target;
      pdfPath = target.replace(/\.html$/, '.pdf');
    } else if (/^\d+$/.test(target)) {
      // Find by tracker number
      const match = findCvPdfs().find(p => basename(p).startsWith(`${CV_PREFIX}${target}-`));
      if (match) pdfPath = match;
    }
  }

  if (target && !pdfPath) {
    console.error(`❌ CV not found: ${target}`);
    process.exit(EXIT.error);
  }

  if (!pdfPath) {
    // Use newest ungated or newest overall
    const ungated = findUngatedCvs();
    pdfPath = ungated.length > 0
      ? ungated.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
      : findCvPdfs().sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  }

  if (!pdfPath || !existsSync(pdfPath)) {
    console.error(`❌ No CV found to gate. Expected ${CV_PREFIX}*.pdf in ${rel(OUTPUT_DIR)}/ (set output_dir / cv_prefix in .cv-gate.yml).`);
    process.exit(EXIT.error);
  }

  // Resolve HTML
  if (!htmlPath) htmlPath = findNewestCvHtml(pdfPath);

  const name = basename(pdfPath, '.pdf');
  const evDir = join(EVIDENCE_DIR, name);
  if (!existsSync(evDir)) mkdirSync(evDir, { recursive: true });

  // Auto-fix only after calibration
  if (!reportOnly && beforeCutover(config)) {
    console.log(`ℹ️  cutover_date (${config.cutover_date}) not reached — report-only mode, no auto-fix.`);
    reportOnly = true;
  }

  // Check tracker status
  const applied = isTrackerApplied(pdfPath);
  if (applied && !reportOnly) {
    console.log(`⚠️  ${name} is tracker Applied+ — switching to report-only mode.`);
    reportOnly = true;
  }

  // Hash source files
  const cvPdfHash = hashFile(pdfPath);
  const cvHtmlHash = htmlPath ? hashFile(htmlPath) : null;
  if (!existsSync(CV_MD_PATH)) {
    console.error(`❌ Source document not found: ${rel(CV_MD_PATH)} (set source_file in .cv-gate.yml).`);
    process.exit(EXIT.error);
  }
  const cvMdHash = hashFile(CV_MD_PATH);
  const cvMd = existsSync(CV_MD_PATH) ? readFileSync(CV_MD_PATH, 'utf-8') : '';

  // Open run record
  const runId = `${name}-${Date.now()}`;
  const runData = {
    run_id: runId,
    cv_path: pdfPath,
    cv_hash: cvPdfHash,
    html_path: htmlPath,
    html_hash: cvHtmlHash,
    cv_md_hash: cvMdHash,
    opened_at: new Date().toISOString(),
    report_only: reportOnly,
    phase: 'rules',
  };
  writeOpenRun(runData);
  console.log(`\n🔍 CV Gate — ${name}${reportOnly ? ' (report only)' : ''}`);
  console.log(`Run ID: ${runId}`);

  try {
    // ── S0: Self-test + isolation probe ──
    console.log('\nS0: Self-test + isolation probe…');
    const selfTestOk = await runSelfTest();
    if (!selfTestOk) {
      closeRun('error', { error: 'self-test-failed' });
      console.error('❌ Gate aborted: self-test failed');
      process.exit(EXIT.error);
    }

    const { probeIsolation } = await import('./model-call.mjs');
    const probe = await probeIsolation(config);
    if (!probe.ok) {
      return finishError(`isolation probe failed: ${probe.error}`, evDir, runId, probe);
    }
    console.log(`✅ Isolation probe: ${probe.contextTokens} context tokens (limit ${probe.limit}), model: ${probe.model}`);

    // ── S3: page renders (once per run; used by reader facts) ──
    try {
      const { renderPdfPages } = await import('./pdf-read.mjs');
      const pngs = renderPdfPages(pdfPath, join(evDir, 'pages'));
      if (pngs.length === 0) console.log('  (page rendering unavailable — install poppler for page PNGs)');
    } catch (err) {
      console.warn(`  Page rendering skipped: ${err.message}`);
    }

    // ── S1–S4 ──
    const a = await assess({ pdfPath, htmlPath, cvMd, config, runData });
    if (a.error) return finishError(a.error, evDir, runId, probe, a.ledger);

    // ── S5: Reader facts (once, after truth passes) ──
    if (a.outcome === 'pass') {
      console.log('\nS5: Reader facts and alignment…');
      writeOpenRun({ ...runData, phase: 'read' });
      console.log(`  (not implemented yet — planned for Phase 3)`);
    }

    // ── S6: Evidence and receipt ──
    console.log('\nS6: Writing evidence…');
    writeOpenRun({ ...runData, phase: 'prove' });
    const evidenceData = buildEvidenceData(a, { runId, pdfPath, htmlPath, probe, config });
    const { writeEvidence, writeReceipt } = await import('./evidence.mjs');
    writeEvidence(evidenceData, evDir);

    if (a.outcome === 'pass') {
      writeReceipt(evidenceData, evDir);
      closeRun('pass');
      console.log(`\n✅ PASS — receipt issued: ${rel(join(evDir, 'receipt.json'))}`);
      process.exitCode = EXIT.pass;
    } else if (a.outcome === 'owner-call') {
      closeRun('owner-call');
      printOwnerCalls(a.ownerCalls);
      process.exitCode = EXIT['owner-call'];
    } else if (!reportOnly) {
      process.exitCode = await runFixRounds({ pdfPath, htmlPath, cvMd, first: a, config, runId, runData, evDir, probe });
    } else {
      closeRun('fail');
      console.log(`\n❌ FAIL (report-only mode — no auto-fix):`);
      printFailures(a);
      process.exitCode = EXIT.fail;
    }

  } catch (err) {
    return finishError(err.message, evDir, runId);
  }
}

/**
 * S1–S4 for one PDF/HTML pair: pair check, deterministic rules, claim grading,
 * second opinion, reconciliation. Returns { error } when the CV could not be
 * judged; otherwise { outcome, rulesFindings, gradeResult, finalFailed, ownerCalls, ... }.
 * Used for the first grading and again after every fix round.
 */
async function assess({ pdfPath, htmlPath, cvMd, config, runData }) {
  const { htmlToText, runAllRules } = await import('./rules.mjs');
  const { extractPdfText, comparePdfAndHtml } = await import('./pdf-read.mjs');
  const { extractClaims, gradeClaims, secondOpinion } = await import('./grader.mjs');

  // ── S1: PDF/HTML pair check ──
  console.log('\nS1: PDF/HTML pair check…');
  const htmlContent = htmlPath && existsSync(htmlPath) ? readFileSync(htmlPath, 'utf-8') : '';
  // The PDF is what gets sent: if it cannot be read, nothing about it is proven
  let pdfText = '';
  try { pdfText = await extractPdfText(pdfPath); }
  catch (err) { return { error: `cannot read the PDF: ${err.message}` }; }
  if (pdfText.trim().length < 50) return { error: 'the PDF has no extractable text (scanned image or empty)' };

  let cvText;
  let pdfHtmlMatch = null;
  if (htmlContent) {
    cvText = htmlToText(htmlContent);
    pdfHtmlMatch = comparePdfAndHtml(pdfText, cvText);
    if (!pdfHtmlMatch.match) {
      return { error: `PDF does not match its HTML (${pdfHtmlMatch.issues.filter(i => i.type === 'missing-phrase').length} phrase(s) missing) — rebuild the PDF from ${rel(htmlPath)}` };
    }
    console.log(`✅ PDF matches HTML (${pdfHtmlMatch.pageCount} page(s))`);
  } else {
    console.warn('⚠️  No HTML found — grading text extracted from the PDF');
    cvText = pdfText;
  }

  // ── S2: Deterministic rules ──
  console.log('\nS2: Running deterministic rules…');
  writeOpenRun({ ...runData, phase: 'rules' });
  // R6 needs both the CV's HTML and a template to compare against
  const rulesFindings = runAllRules(cvText, htmlContent, cvMd, { skipR6: !htmlContent || !existsSync(PATHS.template) });
  const ruleErrors = rulesFindings.filter(f => f.severity === 'error');
  const ruleWarnings = rulesFindings.filter(f => f.severity === 'warn');
  console.log(`  ${ruleErrors.length} errors, ${ruleWarnings.length} warnings`);
  for (const e of ruleErrors.slice(0, 5)) console.log(`  ❌ [${e.rule}] ${e.message}`);

  // ── S4: LLM claim grader ──
  console.log('\nS4: Grading claims…');
  writeOpenRun({ ...runData, phase: 'grade' });
  const claims = extractClaims(cvText, htmlContent);
  console.log(`  ${claims.length} claims extracted`);
  const minClaims = parseInt(config.min_claims || '5', 10);
  if (claims.length < minClaims) {
    return { error: `only ${claims.length} claims extracted (min_claims ${minClaims}) — the CV could not be read; nothing was graded` };
  }

  let gradeResult;
  try { gradeResult = await gradeClaims(claims, cvMd, config); }
  catch (err) { return { error: `grader failed: ${err.message}` }; }

  const ungraded = gradeResult.ledger.filter(c => c.outcome === 'error');
  if (ungraded.length > 0) {
    return { error: `${ungraded.length} claim(s) could not be graded: ${ungraded[0].error}`, ledger: gradeResult.ledger };
  }
  if (gradeResult.plantedTotal === 0) {
    return { error: 'attention check did not run (no planted claims were graded)', ledger: gradeResult.ledger };
  }
  if (gradeResult.plantedMissRate > parseFloat(config.max_miss_rate || '0.2')) {
    return { error: `grader attention check failed (missed ${gradeResult.plantedMisses}/${gradeResult.plantedTotal} planted claims)`, ledger: gradeResult.ledger };
  }

  const failed = gradeResult.ledger.filter(c => c.outcome === 'fail');
  const arguable = gradeResult.ledger.filter(c => c.outcome === 'arguable');
  const passed = gradeResult.ledger.filter(c => c.outcome === 'pass');
  console.log(`  Graded: ${passed.length} pass, ${failed.length} fail, ${arguable.length} arguable`);

  // Second opinion on disputed claims
  let secondOpinionResults = [];
  let secondOpinionModel = null;
  if (failed.length > 0 || arguable.length > 0) {
    console.log(`  Running second opinion on ${failed.length + arguable.length} disputed claims…`);
    try {
      const so = await secondOpinion([...failed, ...arguable], cvMd, config);
      secondOpinionResults = Array.isArray(so?.result?.grades) ? so.result.grades : [];
      secondOpinionModel = so.model;
    } catch (err) {
      console.warn(`  Second opinion failed: ${err.message}`);
    }
  }

  // Reconcile: FAIL only when both graders reject; anything else disputed is an owner call
  const finalFailed = [];
  const ownerCalls = [];
  for (const claim of [...failed, ...arguable]) {
    const so = secondOpinionResults.find(g => String(g.id) === String(claim.id));
    if (!so) ownerCalls.push({ ...claim, reason: 'no second opinion' });
    else if (so.supported === false && claim.outcome === 'fail') finalFailed.push({ ...claim, secondOpinion: so });
    else ownerCalls.push({ ...claim, secondOpinion: so, reason: 'graders disagree' });
  }

  const outcome = (finalFailed.length > 0 || ruleErrors.length > 0) ? 'fail'
    : ownerCalls.length > 0 ? 'owner-call' : 'pass';

  return { outcome, rulesFindings, gradeResult, finalFailed, ownerCalls, secondOpinionModel, pdfHtmlMatch };
}

function buildEvidenceData(a, { runId, pdfPath, htmlPath, probe, config, fixRounds = 0 }) {
  return {
    runId,
    outcome: a.outcome,
    cvPdfHash: hashFile(pdfPath),
    cvHtmlHash: htmlPath ? hashFile(htmlPath) : null,
    cvMdHash: hashFile(CV_MD_PATH),
    rulesFindings: a.rulesFindings,
    claimLedger: a.gradeResult.ledger,
    ownerCalls: a.ownerCalls,
    isolationProbe: probe,
    servedModel: a.gradeResult.servedModel,
    secondOpinionModel: a.secondOpinionModel,
    plantedMissRate: a.gradeResult.plantedMissRate,
    tokenUsage: { input: a.gradeResult.totalInputTokens, output: a.gradeResult.totalOutputTokens },
    fixRounds,
    config,
  };
}

function printOwnerCalls(ownerCalls) {
  console.log(`\n🟡 OWNER CALL — ${ownerCalls.length} claim(s) need your review:`);
  for (const call of ownerCalls.slice(0, 10)) {
    console.log(`  "${call.text.slice(0, 100)}"`);
    console.log(`  Reason: ${call.reason}${call.explanation ? ` — ${call.explanation}` : ''}`);
  }
  console.log(`\nReview these claims against your source and decide: keep, reword from the source, or delete.`);
}

function printFailures(a) {
  for (const f of a.finalFailed.slice(0, 10)) {
    console.log(`  "${f.text.slice(0, 100)}"`);
    console.log(`  → ${f.fix || `delete or reword from ${basename(CV_MD_PATH)}`}`);
  }
  for (const e of a.rulesFindings.filter(f => f.severity === 'error').slice(0, 10)) {
    console.log(`  [${e.rule}] ${e.message}`);
  }
}

/** ERROR outcome: record why, write evidence (never a receipt), exit 3. */
async function finishError(reason, evDir, runId, probe = null, ledger = []) {
  closeRun('error', { error: reason });
  try {
    const { writeEvidence } = await import('./evidence.mjs');
    writeEvidence({ runId, outcome: 'error', error: reason, isolationProbe: probe, claimLedger: ledger, rulesFindings: [] }, evDir);
  } catch {}
  console.error(`\n⛔ ERROR — ${reason}`);
  console.error('The gate could not judge this CV. No receipt was issued.');
  process.exitCode = EXIT.error;
}

/**
 * Fix rounds: apply only fixes both graders agreed on (delete, or reword from the
 * cited source lines), rebuild the PDF, then re-assess the rebuilt pair from
 * scratch, second opinion included. Every change is logged to fix-rounds.json.
 */
async function runFixRounds({ pdfPath, htmlPath, cvMd, first, config, runId, runData, evDir, probe }) {
  const maxRounds = parseInt(config.max_fix_rounds || '3', 10);
  const log = [];
  const writeLog = () => writeFileSync(join(evDir, 'fix-rounds.json'), JSON.stringify(log, null, 2));
  let current = first;

  if (!htmlPath || !existsSync(htmlPath)) {
    closeRun('fail');
    console.log('\n❌ FAIL — no HTML to fix. Edit the CV yourself:');
    printFailures(first);
    return EXIT.fail;
  }

  // Keep the original HTML so every auto-fix can be reviewed and undone
  const backup = join(evDir, `${basename(htmlPath, '.html')}.before-fix.html`);
  if (!existsSync(backup)) writeFileSync(backup, readFileSync(htmlPath));
  console.log(`\n  Original HTML saved: ${rel(backup)}`);

  for (let round = 1; round <= maxRounds; round++) {
    console.log(`\n🔧 Fix round ${round}/${maxRounds}…`);
    writeOpenRun({ ...readOpenRun(), phase: `fix-${round}` });

    let html = readFileSync(htmlPath, 'utf-8');
    const changes = [];

    for (const claim of current.finalFailed) {
      const escaped = claim.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!claim.fix || claim.fix === 'delete') {
        // A list item goes whole; a skill tag goes with its separator; other text goes alone
        let next = html.replace(new RegExp(`<li[^>]*>[^<]*${escaped}[^<]*<\\/li>`, 'gi'), '');
        if (next === html && claim.type === 'tag') {
          next = html.replace(new RegExp(`\\s*[,·|;•]\\s*${escaped}(?![\\w-])`), '');
          if (next === html) next = html.replace(new RegExp(`(?<![\\w-])${escaped}\\s*[,·|;•]\\s*`), '');
        }
        if (next === html && claim.type !== 'tag') next = html.replace(new RegExp(`\\s*${escaped}`), '');
        if (next !== html) {
          html = next;
          changes.push({ action: 'delete', before: claim.text });
          console.log(`  Deleted: "${claim.text.slice(0, 60)}"`);
        }
        continue;
      }
      // A rewrite may only use words from the cited lines (or elsewhere in the source)
      const cited = (claim.verbatimQuotes || []).join(' ').toLowerCase();
      const source = cvMd.toLowerCase();
      const outside = claim.fix.toLowerCase().split(/\s+/).map(w => w.replace(/^\W+|\W+$/g, ''))
        .filter(w => w.length > 3 && !cited.includes(w) && !source.includes(w));
      if (outside.length > 0) {
        changes.push({ action: 'rejected', before: claim.text, proposed: claim.fix, reason: `words not in source: ${outside.join(', ')}` });
        console.log(`  Rejected rewrite (not in source: ${outside.join(', ')}): "${claim.text.slice(0, 60)}"`);
        continue;
      }
      const next = html.replace(new RegExp(escaped, 'g'), () => claim.fix);
      if (next !== html) {
        html = next;
        changes.push({ action: 'reword', before: claim.text, after: claim.fix });
        console.log(`  Reworded: "${claim.text.slice(0, 60)}" → "${claim.fix.slice(0, 60)}"`);
      }
    }
    log.push({ round, changes });
    writeLog();

    if (!changes.some(c => c.action !== 'rejected')) {
      closeRun('owner-call', { fixRounds: round });
      console.log('  No auto-fixable changes — these need your decision:');
      printFailures(current);
      return EXIT['owner-call'];
    }

    writeFileSync(htmlPath, html);

    // Rebuild the PDF with the project's own command
    if (!REGENERATE_CMD) {
      closeRun('owner-call', { fixRounds: round, error: 'no-regenerate-cmd' });
      console.log(`\n🟡 Fixed HTML written to ${rel(htmlPath)} (original: ${rel(backup)}), but no regenerate_cmd is set in .cv-gate.yml.`);
      console.log('   Rebuild the PDF yourself, then run /cv-gate again to re-grade.');
      return EXIT['owner-call'];
    }
    // Placeholders are shell-quoted: file names are untrusted input
    const cmd = REGENERATE_CMD
      .replaceAll('{name}', shellQuote(basename(pdfPath, '.pdf')))
      .replaceAll('{pdf}', shellQuote(pdfPath))
      .replaceAll('{html}', shellQuote(htmlPath));
    console.log(`  Regenerating PDF: ${cmd}`);
    const { spawnSync } = await import('child_process');
    const built = spawnSync(cmd, { cwd: PROJECT_DIR, shell: true, encoding: 'utf-8', timeout: 120000 });
    if (built.status !== 0) {
      closeRun('error', { error: 'regenerate-failed', fixRounds: round });
      console.error(`\n⛔ ERROR — PDF rebuild failed: ${(built.stderr || '').trim().slice(0, 500)}`);
      console.error(`   Fixed HTML is in ${rel(htmlPath)}; original in ${rel(backup)}.`);
      return EXIT.error;
    }

    // Re-assess the rebuilt PDF + HTML from scratch
    const a = await assess({ pdfPath, htmlPath, cvMd, config, runData });
    if (a.error) {
      await finishError(a.error, evDir, runId, probe, a.ledger);
      return EXIT.error;
    }

    const { writeEvidence, writeReceipt } = await import('./evidence.mjs');
    const evidenceData = buildEvidenceData(a, { runId, pdfPath, htmlPath, probe, config, fixRounds: round });
    writeEvidence(evidenceData, evDir);

    if (a.outcome === 'pass') {
      writeReceipt(evidenceData, evDir);
      closeRun('pass', { fixRounds: round });
      console.log(`\n✅ PASS after ${round} fix round(s) — receipt issued. Changes: ${rel(join(evDir, 'fix-rounds.json'))}`);
      return EXIT.pass;
    }
    if (a.outcome === 'owner-call') {
      closeRun('owner-call', { fixRounds: round });
      printOwnerCalls(a.ownerCalls);
      return EXIT['owner-call'];
    }
    current = a;
    console.log(`  After round ${round}: ${a.finalFailed.length} claim(s) still failing`);
  }

  closeRun('fail', { fixRounds: maxRounds });
  console.log(`\n❌ FAIL — ${maxRounds} fix rounds exhausted. Manual review needed:`);
  printFailures(current);
  console.log(`Evidence: ${rel(evDir)}/ (changes in fix-rounds.json, original HTML in ${basename(backup)})`);
  return EXIT.fail;
}


// ───────────────────────── CLI dispatch ─────────────────────

const args = process.argv.slice(2);

if (args.includes('--self-test')) {
  process.exit((await runSelfTest()) ? 0 : 1);
} else if (args.includes('--preflight')) {
  await runPreflight();
} else if (args.includes('--hook')) {
  await runHookCheck();
} else if (args.includes('--guard-check')) {
  await runGuardCheck();
} else if (args.includes('--abort')) {
  runAbort();
} else if (args.includes('--status')) {
  await runStatus();
} else if (args.includes('--run') || args.includes('--check')) {
  const targetIdx = args.indexOf('--run') !== -1 ? args.indexOf('--run') + 1 : args.indexOf('--check') + 1;
  const target = args[targetIdx] && !args[targetIdx].startsWith('--') ? args[targetIdx] : null;
  const reportOnly = args.includes('--report-only') || args.includes('--check');
  await runGate(target, reportOnly);
} else if (args.length > 0 && !args[0].startsWith('--')) {
  // Positional argument: treat as target
  const reportOnly = args.includes('report');
  await runGate(args[0], reportOnly);
} else if (args.length === 0) {
  await runGate(null, false);
} else {
  console.log(`Usage: node cv-gate.mjs [--preflight|--self-test|--hook|--guard-check|--status|--abort|--run [target] [--report-only]|--check [target]]`);
  process.exit(1);
}
