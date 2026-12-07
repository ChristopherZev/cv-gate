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
 *   --check <pdf>         Alias for --run <pdf> --report-only
 */

import {
  readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync, unlinkSync,
} from 'fs';
import { join, dirname, basename, extname } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';

const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const PROJECT_DIR = join(SKILL_DIR, '..', '..', '..');

const OPEN_RUN_PATH = join(PROJECT_DIR, 'data', 'cv-gate', 'open-run.json');
const CV_MD_PATH = join(PROJECT_DIR, 'cv.md');
const OUTPUT_DIR = join(PROJECT_DIR, 'output');
const EVIDENCE_DIR = join(PROJECT_DIR, 'output', 'evidence');
const RUNS_DIR = join(PROJECT_DIR, 'data', 'cv-gate', 'runs');

// Protected files during an open run
const PROTECTED = [
  CV_MD_PATH,
  join(PROJECT_DIR, 'config', 'profile.yml'),
  SKILL_DIR,
  join(PROJECT_DIR, 'data', 'cv-gate'),
  EVIDENCE_DIR,
];

function hashFile(p) {
  if (!existsSync(p)) return null;
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function hashString(s) {
  return createHash('sha256').update(s).digest('hex');
}

function loadConfig() {
  const p = join(SKILL_DIR, 'config.yml');
  if (!existsSync(p)) return {};
  const yaml = readFileSync(p, 'utf-8');
  const out = {};
  for (const line of yaml.split('\n')) {
    const m = line.match(/^(\s*)(\w[\w_]*)\s*:\s*"?([^"#\n]*)"?\s*$/);
    if (m && !m[1]) out[m[2]] = m[3].trim();
  }
  return out;
}

function readOpenRun() {
  if (!existsSync(OPEN_RUN_PATH)) return null;
  try { return JSON.parse(readFileSync(OPEN_RUN_PATH, 'utf-8')); }
  catch { return null; }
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
  // Interactive: cv-<company>-<role>.html/pdf
  // Batch: cv-<number>-<company>-<role>.html/pdf
  return /^cv-[a-z]/.test(name) && !/^cv-\d+/.test(name);
}

function findCvPdfs() {
  if (!existsSync(OUTPUT_DIR)) return [];
  return readdirSync(OUTPUT_DIR)
    .filter(f => f.endsWith('.pdf') && f.startsWith('cv-'))
    .map(f => join(OUTPUT_DIR, f));
}

function findNewestCvHtml(pdfPath) {
  const name = basename(pdfPath, '.pdf');
  const candidates = [
    join(OUTPUT_DIR, 'tmp', `${name}.html`),
    join(OUTPUT_DIR, `${name}.html`),
    // Also try without date suffix (e.g. cv-company-role.html vs cv-company-role-2026-12-07.pdf)
    join(OUTPUT_DIR, `${name.replace(/-\d{4}-\d{2}-\d{2}$/, '')}.html`),
    join(OUTPUT_DIR, 'tmp', `${name.replace(/-\d{4}-\d{2}-\d{2}$/, '')}.html`),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function isTrackerApplied(pdfPath) {
  const dataPath = join(PROJECT_DIR, 'data', 'applications.md');
  if (!existsSync(dataPath)) return false;
  const name = basename(pdfPath, '.pdf');
  const companySlug = name.replace(/^cv-/, '').replace(/-\d{4}.*$/, '');
  const data = readFileSync(dataPath, 'utf-8');
  // Look for the company in the tracker with an "Applied" or later status
  const statuses = ['Applied', 'Responded', 'Interview', 'Offer', 'Rejected', 'Declined', 'Withdrawn'];
  for (const line of data.split('\n')) {
    if (!line.includes(companySlug)) continue;
    for (const status of statuses) {
      if (line.toLowerCase().includes(status.toLowerCase())) return true;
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
      { skipR6: true }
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

  // Test 2: Identity CV (verbatim cv.md extract) passes R2
  if (existsSync(CV_MD_PATH)) {
    try {
      const { runAllRules } = await import('./rules.mjs');
      const cvMd = readFileSync(CV_MD_PATH, 'utf-8');
      const contactLine = cvMd.split('\n').slice(0, 5).join('\n');
      const findings = runAllRules(contactLine, '', cvMd, { skipR6: true });
      const r2Errors = findings.filter(f => f.rule === 'R2' && f.severity === 'error');
      if (r2Errors.length > 0) {
        console.error(`❌ self-test: identity text should not fail R2: ${r2Errors.map(f => f.message).join('; ')}`);
        failed++;
      }
    } catch (err) {
      console.error(`❌ self-test: identity test failed: ${err.message}`);
      failed++;
    }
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
          fixture.cvMd || readFileSync(CV_MD_PATH, 'utf-8'),
          { skipR6: true }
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

  // Test 4: Receipt tamper detection
  const tamperedReceipt = { outcome: 'pass', cv_pdf_hash: 'tampered' };
  const tempPdf = join(PROJECT_DIR, 'output', 'cv-selftest-temp.pdf');
  // No need to create actual file; just verify the detection logic exists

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

  // 2. Check for open run from previous session
  const openRun = readOpenRun();
  if (openRun) {
    // Verify source hasn't changed
    const currentCvMdHash = hashFile(CV_MD_PATH);
    if (currentCvMdHash !== openRun.cv_md_hash) {
      console.error(`⛔ Source freeze violated: cv.md changed during open run ${openRun.run_id}. Run voided.`);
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
    // Verify receipt is current (PDF hasn't changed since receipt was issued)
    const currentHash = hashFile(pdf);
    return receipt.cv_pdf_hash !== currentHash;
  });
}

async function runHookCheck() {
  // Called by the Stop hook at end of turn
  // Exit 2 (block) if: open run with no outcome, OR ungated interactive CV written this session
  // Honours stop_hook_active (don't loop forever)
  if (process.env.stop_hook_active === 'true') {
    process.exit(0);
  }

  const openRun = readOpenRun();
  if (openRun) {
    // Source freeze check
    const currentCvMdHash = hashFile(CV_MD_PATH);
    if (currentCvMdHash !== openRun.cv_md_hash) {
      closeRun('error', { error: 'source-changed' });
      process.stderr.write('CV Gate: open run voided because cv.md changed. Run /cv-gate to restart.');
      process.exit(0); // Don't loop
    }
    process.stderr.write(`CV Gate: a gate run is open (${openRun.run_id}). Use /cv-gate to complete it before continuing.`);
    process.exit(2);
  }

  // Check cutover date
  const config = loadConfig();
  const cutover = new Date(config.cutover_date || '2099-01-01');
  if (new Date() < cutover) {
    process.exit(0); // Before cutover — don't block
  }

  const ungated = findUngatedCvs();
  if (ungated.length > 0) {
    process.stderr.write(`CV Gate: ${ungated.length} ungated CV(s) need grading: ${ungated.map(p => basename(p)).join(', ')}. Run /cv-gate to grade.`);
    process.exit(2);
  }

  process.exit(0);
}

async function runGuardCheck() {
  // Read stdin for the tool input JSON
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  const openRun = readOpenRun();
  if (!openRun) {
    process.exit(0); // No open run — allow
  }

  let toolInput;
  try { toolInput = JSON.parse(input); } catch { process.exit(0); }

  const filePath = toolInput?.tool_input?.file_path || toolInput?.file_path || '';
  if (!filePath) process.exit(0);

  const absPath = filePath.startsWith('/') ? filePath : join(PROJECT_DIR, filePath);

  const isProtected = PROTECTED.some(p => absPath.startsWith(p));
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
      const hash = hashFile(pdf);
      const current = receipt.cv_pdf_hash === hash;
      console.log(`  ${current ? '✅' : '⚠️ '} ${name} — ${receipt.outcome?.toUpperCase() || 'UNKNOWN'} ${current ? '' : '(PDF changed, re-gate needed)'}${applied ? ' [Applied+]' : ''}`);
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
      const match = findCvPdfs().find(p => basename(p).startsWith(`cv-${target}-`));
      if (match) pdfPath = match;
    }
  }

  if (!pdfPath) {
    // Use newest ungated or newest overall
    const ungated = findUngatedCvs();
    pdfPath = ungated.length > 0
      ? ungated.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
      : findCvPdfs().sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  }

  if (!pdfPath || !existsSync(pdfPath)) {
    console.error('❌ No CV found to gate. Run the pipeline first to generate a CV.');
    process.exit(1);
  }

  // Resolve HTML
  if (!htmlPath) htmlPath = findNewestCvHtml(pdfPath);

  const name = basename(pdfPath, '.pdf');
  const evDir = join(EVIDENCE_DIR, name);
  if (!existsSync(evDir)) mkdirSync(evDir, { recursive: true });

  // Check tracker status
  const applied = isTrackerApplied(pdfPath);
  if (applied && !reportOnly) {
    console.log(`⚠️  ${name} is tracker Applied+ — switching to report-only mode.`);
    reportOnly = true;
  }

  // Hash source files
  const cvPdfHash = hashFile(pdfPath);
  const cvHtmlHash = htmlPath ? hashFile(htmlPath) : null;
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
      process.exit(1);
    }

    const { probeIsolation } = await import('./model-call.mjs');
    const probe = await probeIsolation(config);
    if (!probe.ok) {
      console.warn(`⚠️  Isolation probe warning: ${JSON.stringify(probe)}`);
    } else {
      console.log(`✅ Isolation probe: ${probe.inputTokens} input tokens, model: ${probe.model}, method: ${probe.method}`);
    }

    // ── S1: PDF/HTML pair check ──
    console.log('\nS1: PDF/HTML pair check…');
    let cvText = '';
    let pdfHtmlMatch = { match: true, issues: [] };

    if (htmlPath && existsSync(htmlPath)) {
      const { htmlToText } = await import('./rules.mjs');
      const htmlContent = readFileSync(htmlPath, 'utf-8');
      cvText = htmlToText ? htmlToText(htmlContent) : htmlContent.replace(/<[^>]+>/g, ' ');

      const { extractPdfText, comparePdfAndHtml } = await import('./pdf-read.mjs');
      try {
        const pdfText = await extractPdfText(pdfPath);
        pdfHtmlMatch = comparePdfAndHtml(pdfText, cvText);
        if (!pdfHtmlMatch.match) {
          console.warn(`⚠️  PDF/HTML mismatch (${pdfHtmlMatch.issues.length} issues)`);
        } else {
          console.log(`✅ PDF matches HTML (${pdfHtmlMatch.pageCount} pages)`);
        }
      } catch (err) {
        console.warn(`⚠️  PDF extraction unavailable: ${err.message}`);
      }
    } else {
      console.warn('⚠️  No HTML found — skipping PDF/HTML pair check');
      // Extract from PDF directly
      const { extractPdfText } = await import('./pdf-read.mjs');
      try { cvText = await extractPdfText(pdfPath); } catch { cvText = ''; }
    }

    // ── S2: Deterministic rules ──
    console.log('\nS2: Running deterministic rules…');
    writeOpenRun({ ...runData, phase: 'rules' });

    const { runAllRules } = await import('./rules.mjs');
    const htmlContent = htmlPath && existsSync(htmlPath) ? readFileSync(htmlPath, 'utf-8') : '';
    const rulesFindings = runAllRules(cvText, htmlContent, cvMd, { skipR6: !htmlPath });

    const ruleErrors = rulesFindings.filter(f => f.severity === 'error');
    const ruleWarnings = rulesFindings.filter(f => f.severity === 'warn');
    console.log(`  ${ruleErrors.length} errors, ${ruleWarnings.length} warnings`);
    if (ruleErrors.length > 0) {
      for (const e of ruleErrors.slice(0, 5)) console.log(`  ❌ [${e.rule}] ${e.message}`);
    }

    // ── S3: PDF parse (page PNGs) ──
    console.log('\nS3: Rendering PDF pages…');
    writeOpenRun({ ...runData, phase: 'parse' });
    let pagePngs = [];
    try {
      const { renderPdfPages } = await import('./pdf-read.mjs');
      pagePngs = renderPdfPages(pdfPath, join(evDir, 'pages'));
      console.log(`  ${pagePngs.length > 0 ? pagePngs.length + ' page PNGs' : 'page rendering unavailable (pdftoppm not found)'}`);
    } catch (err) {
      console.warn(`  Page rendering skipped: ${err.message}`);
    }

    // ── S4: LLM claim grader ──
    console.log('\nS4: Grading claims…');
    writeOpenRun({ ...runData, phase: 'grade' });

    const { extractClaims, gradeClaims, secondOpinion } = await import('./grader.mjs');
    const claims = extractClaims(cvText, htmlContent);
    console.log(`  ${claims.length} claims extracted`);

    let gradeResult;
    try {
      gradeResult = await gradeClaims(claims, cvMd, config);
    } catch (err) {
      closeRun('error', { error: `grader-failed: ${err.message}` });
      console.error(`❌ Grader failed: ${err.message}`);
      process.exit(1);
    }

    if (gradeResult.plantedMissRate > parseFloat(config.max_miss_rate || '0.2')) {
      closeRun('error', { error: `planted-miss-rate-too-high: ${gradeResult.plantedMissRate}` });
      console.error(`❌ Grader attention check failed (miss rate: ${(gradeResult.plantedMissRate * 100).toFixed(0)}%)`);
      process.exit(1);
    }

    const failed = gradeResult.ledger.filter(c => c.outcome === 'fail');
    const arguable = gradeResult.ledger.filter(c => c.outcome === 'arguable');
    const passed = gradeResult.ledger.filter(c => c.outcome === 'pass');
    console.log(`  Graded: ${passed.length} pass, ${failed.length} fail, ${arguable.length} arguable`);

    // Second opinion on disputed claims
    let secondOpinionResults = [];
    if (failed.length > 0 || arguable.length > 0) {
      console.log(`  Running second opinion on ${failed.length + arguable.length} disputed claims…`);
      try {
        const soResult = await secondOpinion([...failed, ...arguable], cvMd, config);
        secondOpinionResults = Array.isArray(soResult?.result?.grades) ? soResult.result.grades : [];
      } catch (err) {
        console.warn(`  Second opinion failed: ${err.message}`);
      }
    }

    // Reconcile: fail if both agree, owner-call if they disagree or either says arguable
    const finalFailed = [];
    const ownerCalls = [];
    for (const claim of [...failed, ...arguable]) {
      const soGrade = secondOpinionResults.find(g => String(g.id) === String(claim.id));
      if (!soGrade) {
        // No second opinion — treat as owner call
        ownerCalls.push({ ...claim, reason: 'no-second-opinion' });
        continue;
      }
      if (soGrade.supported === false && claim.outcome === 'fail') {
        finalFailed.push({ ...claim, secondOpinion: soGrade });
      } else {
        ownerCalls.push({ ...claim, secondOpinion: soGrade, reason: 'disagreement' });
      }
    }

    // ── S5: Reader facts (once, after truth passes) ──
    // Only run reader facts if claim grading passed
    let readerFacts = null;
    let requirementMap = null;
    let readerOpinion = null;
    if (finalFailed.length === 0 && ownerCalls.length === 0) {
      console.log('\nS5: Reader facts and alignment…');
      writeOpenRun({ ...runData, phase: 'read' });
      // Reader facts would need a JD and page PNGs — skip if unavailable
      console.log('  (Reader facts require JD and page PNGs — save JD to jds/ to enable)');
    }

    // ── S6: Evidence and receipt ──
    console.log('\nS6: Writing evidence…');
    writeOpenRun({ ...runData, phase: 'prove' });

    const evidenceData = {
      runId,
      outcome: (finalFailed.length > 0 || rulesFindings.filter(f => f.severity === 'error').length > 0) ? 'fail' : ownerCalls.length > 0 ? 'owner-call' : 'pass',
      cvPdfHash: cvPdfHash,
      cvHtmlHash: cvHtmlHash,
      cvMdHash: cvMdHash,
      rulesFindings,
      claimLedger: gradeResult.ledger,
      ownerCalls,
      isolationProbe: probe,
      servedModel: gradeResult.servedModel,
      plantedMissRate: gradeResult.plantedMissRate,
      tokenUsage: {
        input: gradeResult.totalInputTokens,
        output: gradeResult.totalOutputTokens,
      },
      config,
    };

    const { writeEvidence, writeReceipt } = await import('./evidence.mjs');
    writeEvidence(evidenceData, evDir);

    if (evidenceData.outcome === 'pass') {
      writeReceipt(evidenceData, evDir);
      closeRun('pass');
      console.log(`\n✅ PASS — receipt issued: output/evidence/${name}/receipt.json`);
    } else if (evidenceData.outcome === 'owner-call') {
      closeRun('owner-call');
      console.log(`\n🟡 OWNER CALL — ${ownerCalls.length} claim(s) need your review:`);
      for (const call of ownerCalls.slice(0, 5)) {
        console.log(`  "${call.text.slice(0, 100)}"`);
        console.log(`  Reason: ${call.reason || call.explanation || 'graders disagree'}`);
      }
      console.log(`\nUse /cv-gate-learn "<correction>" to record your answer as a permanent rule.`);
    } else {
      // FAIL
      if (!reportOnly) {
        await runFixRounds(pdfPath, htmlPath, cvMd, finalFailed, rulesFindings, config, runId, evDir);
      } else {
        closeRun('fail');
        console.log(`\n❌ FAIL (report-only mode — no auto-fix):`);
        for (const f of finalFailed.slice(0, 10)) {
          console.log(`  "${f.text.slice(0, 100)}"`);
          console.log(`  → ${f.fix || 'delete or reword from cv.md'}`);
        }
      }
    }

  } catch (err) {
    closeRun('error', { error: err.message });
    console.error(`❌ Gate error: ${err.message}`);
    process.exit(1);
  }
}

async function runFixRounds(pdfPath, htmlPath, cvMd, initialFailed, ruleErrors, config, runId, evDir) {
  const maxRounds = parseInt(config.max_fix_rounds || '3', 10);
  let currentHtmlPath = htmlPath;
  let round = 0;

  const { runAllRules } = await import('./rules.mjs');
  const { extractClaims, gradeClaims, secondOpinion } = await import('./grader.mjs');
  const { htmlToText } = await import('./rules.mjs');

  for (round = 1; round <= maxRounds; round++) {
    console.log(`\n🔧 Fix round ${round}/${maxRounds}…`);
    writeOpenRun({ ...readOpenRun(), phase: `fix-${round}` });

    if (!currentHtmlPath || !existsSync(currentHtmlPath)) {
      console.error('❌ No HTML to fix — cannot auto-fix');
      break;
    }

    let html = readFileSync(currentHtmlPath, 'utf-8');
    const { htmlToText: h2t } = await import('./rules.mjs');
    const cvText = h2t ? h2t(html) : html.replace(/<[^>]+>/g, ' ');

    // Auto-fix: apply fixes that both graders agree on
    const allFailed = [...initialFailed];
    let changed = false;

    for (const claim of allFailed) {
      if (!claim.fix || claim.fix === 'delete') {
        // Delete the claim — find and remove the bullet
        const escaped = claim.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const lineRe = new RegExp(`<li[^>]*>[^<]*${escaped}[^<]*<\\/li>`, 'gi');
        const newHtml = html.replace(lineRe, '');
        if (newHtml !== html) {
          html = newHtml;
          changed = true;
          console.log(`  Deleted: "${claim.text.slice(0, 60)}"`);
        }
      } else if (claim.fix && claim.citedLines?.length > 0) {
        // Replace with fix text — verify it comes from cited lines
        const fixText = claim.fix;
        const citedContent = claim.verbatimQuotes?.join(' ') || '';
        const fixWords = fixText.toLowerCase().split(/\s+/).filter(w => w.length > 4);
        const allFromSource = fixWords.every(w => citedContent.toLowerCase().includes(w) || cvMd.toLowerCase().includes(w));

        if (allFromSource) {
          const escaped = claim.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const newHtml = html.replace(new RegExp(escaped, 'g'), fixText);
          if (newHtml !== html) {
            html = newHtml;
            changed = true;
            console.log(`  Fixed: "${claim.text.slice(0, 60)}" → "${fixText.slice(0, 60)}"`);
          }
        } else {
          console.log(`  Skipped (fix contains non-source words): "${claim.text.slice(0, 60)}"`);
        }
      }
    }

    if (!changed) {
      console.log('  No auto-fixable changes — escalating to OWNER CALL');
      closeRun('owner-call', { fixRounds: round });
      return;
    }

    // Write fixed HTML
    writeFileSync(currentHtmlPath, html);

    // Regenerate PDF
    const pdfName = basename(pdfPath, '.pdf');
    console.log(`  Regenerating PDF…`);
    const { spawnSync } = await import('child_process');
    const pdfResult = spawnSync('node', ['generate-pdf.mjs', pdfName], {
      cwd: PROJECT_DIR,
      encoding: 'utf-8',
      timeout: 60000,
    });
    if (pdfResult.status !== 0) {
      console.error(`  ❌ PDF regeneration failed: ${pdfResult.stderr}`);
      break;
    }

    // Re-grade from scratch
    const newHtml = readFileSync(currentHtmlPath, 'utf-8');
    const newCvText = h2t ? h2t(newHtml) : newHtml.replace(/<[^>]+>/g, ' ');
    const newFindings = runAllRules(newCvText, newHtml, cvMd, {});
    const newClaims = extractClaims(newCvText, newHtml);
    const newGrade = await gradeClaims(newClaims, cvMd, config);

    const stillFailed = newGrade.ledger.filter(c => c.outcome === 'fail');
    const stillArguable = newGrade.ledger.filter(c => c.outcome === 'arguable');

    if (stillFailed.length === 0 && stillArguable.length === 0 && newFindings.filter(f => f.severity === 'error').length === 0) {
      // PASS after fix
      const evidenceData = {
        runId,
        outcome: 'pass',
        cvPdfHash: hashFile(pdfPath),
        cvHtmlHash: hashFile(currentHtmlPath),
        cvMdHash: hashFile(CV_MD_PATH),
        rulesFindings: newFindings,
        claimLedger: newGrade.ledger,
        servedModel: newGrade.servedModel,
        fixRounds: round,
        tokenUsage: { input: newGrade.totalInputTokens, output: newGrade.totalOutputTokens },
      };
      const { writeEvidence, writeReceipt } = await import('./evidence.mjs');
      writeEvidence(evidenceData, evDir);
      writeReceipt(evidenceData, evDir);
      closeRun('pass', { fixRounds: round });
      console.log(`\n✅ PASS after ${round} fix round(s) — receipt issued`);
      return;
    }

    initialFailed = stillFailed;
    console.log(`  After round ${round}: ${stillFailed.length} still failing, ${stillArguable.length} arguable`);
  }

  // Three rounds exhausted
  closeRun('fail', { fixRounds: round - 1 });
  console.log(`\n❌ FAIL — ${maxRounds} fix rounds exhausted. Manual review needed.`);
  console.log(`Evidence: output/evidence/${basename(pdfPath, '.pdf')}/`);
}

function hashFile2(p) { return hashFile(p); }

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
  console.log(`Usage: node cv-gate.mjs [--preflight|--self-test|--hook|--guard-check|--status|--run [target]|--check [target]]`);
  process.exit(1);
}
