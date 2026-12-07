#!/usr/bin/env node
/**
 * evidence.mjs — Generate evidence files for cv-gate
 *
 * Exports:
 *   writeEvidence(runData, outDir)  → evidence paths
 *   writeReceipt(runData, outDir)   → receipt path
 *   readReceipt(pdfPath)            → receipt | null
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'fs';
import { join, basename } from 'path';
import { createHash } from 'crypto';

import { PATHS, SKILL_DIR } from './paths.mjs';

export function evidenceDir(pdfPath) {
  const name = basename(pdfPath, '.pdf');
  return join(PATHS.evidenceDir, name);
}

export function writeEvidence(runData, outDir) {
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const paths = {};

  // A receipt from an earlier run must not outlive a run that did not pass
  const oldReceipt = join(outDir, 'receipt.json');
  if (runData.outcome !== 'pass' && existsSync(oldReceipt)) unlinkSync(oldReceipt);

  if (runData.claimLedger) {
    const p = join(outDir, 'claim-ledger.json');
    writeFileSync(p, JSON.stringify(runData.claimLedger, null, 2));
    paths.claimLedger = p;
  }

  if (runData.rulesFindings) {
    const p = join(outDir, 'rules-findings.json');
    writeFileSync(p, JSON.stringify(runData.rulesFindings, null, 2));
    paths.rulesFindings = p;
  }

  if (runData.readerFacts) {
    const p = join(outDir, 'reader-facts.json');
    writeFileSync(p, JSON.stringify(runData.readerFacts, null, 2));
    paths.readerFacts = p;
  }

  if (runData.requirementMap) {
    const p = join(outDir, 'requirement-map.json');
    writeFileSync(p, JSON.stringify(runData.requirementMap, null, 2));
    paths.requirementMap = p;
  }

  if (runData.readerOpinion) {
    const p = join(outDir, 'reader-opinion.json');
    writeFileSync(p, JSON.stringify(runData.readerOpinion, null, 2));
    paths.readerOpinion = p;
  }

  if (runData.isolationProbe) {
    const p = join(outDir, 'isolation-probe.json');
    writeFileSync(p, JSON.stringify(runData.isolationProbe, null, 2));
    paths.isolationProbe = p;
  }

  // Write evidence HTML summary
  const html = buildEvidenceHtml(runData);
  const htmlPath = join(outDir, 'evidence.html');
  writeFileSync(htmlPath, html);
  paths.evidenceHtml = htmlPath;

  return paths;
}

export function writeReceipt(runData, outDir) {
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  const receipt = {
    run_id: runData.runId,
    outcome: runData.outcome,
    cv_pdf_hash: runData.cvPdfHash,
    cv_html_hash: runData.cvHtmlHash,
    cv_md_hash: runData.cvMdHash,
    jd_hash: runData.jdHash || null,
    prompt_hashes: promptHashes(),
    ledger_hash: hashString(JSON.stringify(runData.claimLedger || [])),
    rules_hash: hashString(JSON.stringify(runData.rulesFindings || [])),
    model_ids: {
      truth: runData.servedModel || null,
      // null when no claim was disputed, so no second opinion was needed
      second_opinion: runData.secondOpinionModel || null,
    },
    token_usage: runData.tokenUsage || {},
    isolation_probe: runData.isolationProbe || null,
    planted_miss_rate: runData.plantedMissRate,
    fix_rounds: runData.fixRounds || 0,
    issued_at: new Date().toISOString(),
  };

  const receiptPath = join(outDir, 'receipt.json');
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
  return receiptPath;
}

/** sha256 of every prompt file the grader used, so a receipt pins the rubric. */
function promptHashes() {
  const dir = join(SKILL_DIR, 'prompts');
  if (!existsSync(dir)) return {};
  const out = {};
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    out[f] = hashFile(join(dir, f));
  }
  return out;
}

export function readReceipt(pdfPath) {
  const dir = evidenceDir(pdfPath);
  const p = join(dir, 'receipt.json');
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf-8')); }
  catch { return null; }
}

export function hashFile(filePath) {
  if (!existsSync(filePath)) return null;
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function hashString(str) {
  return createHash('sha256').update(str).digest('hex');
}

/** Escape text for HTML. CV text and grader output are untrusted. */
function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function buildEvidenceHtml(runData) {
  const outcome = runData.outcome || 'unknown';
  const color = { pass: '#22c55e', fail: '#ef4444', error: '#f97316', 'owner-call': '#eab308' }[outcome] || '#6b7280';

  const findings = runData.rulesFindings || [];
  const ledger = runData.claimLedger || [];
  const failed = ledger.filter(c => c.outcome === 'fail');
  const arguable = ledger.filter(c => c.outcome === 'arguable');
  const passed = ledger.filter(c => c.outcome === 'pass');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>CV Gate Evidence — ${esc(outcome.toUpperCase())}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 900px; margin: 2rem auto; padding: 1rem; color: #111; }
    h1 { color: ${color}; }
    .outcome-badge { display: inline-block; padding: 0.25rem 0.75rem; border-radius: 999px; background: ${color}; color: white; font-weight: bold; }
    details { margin: 1rem 0; border: 1px solid #e5e7eb; border-radius: 0.5rem; }
    summary { padding: 0.75rem 1rem; cursor: pointer; font-weight: 600; }
    .claim { padding: 0.5rem 1rem; border-top: 1px solid #f3f4f6; font-size: 0.9rem; }
    .fail { background: #fff1f2; }
    .pass { background: #f0fdf4; }
    .arguable { background: #fefce8; }
    .error { background: #fff7ed; }
    code { background: #f3f4f6; padding: 0.1rem 0.3rem; border-radius: 0.25rem; font-size: 0.85em; }
    pre { background: #f8fafc; padding: 1rem; border-radius: 0.5rem; overflow-x: auto; font-size: 0.8rem; }
  </style>
</head>
<body>
  <h1>CV Gate Evidence</h1>
  <p><span class="outcome-badge">${esc(outcome.toUpperCase())}</span></p>
  ${runData.error ? `<p><strong>Reason:</strong> ${esc(runData.error)}</p>` : ''}
  <p>Run: <code>${esc(runData.runId || 'unknown')}</code> · ${new Date().toISOString()}</p>
  <p>Model: <code>${esc(runData.servedModel || 'unknown')}</code> ·
     Input: ${(runData.tokenUsage?.input || 0).toLocaleString()} tokens ·
     Output: ${(runData.tokenUsage?.output || 0).toLocaleString()} tokens</p>

  ${findings.length > 0 ? `
  <details open>
    <summary>🔴 Rule Findings (${findings.filter(f => f.severity === 'error').length} errors, ${findings.filter(f => f.severity === 'warn').length} warnings)</summary>
    ${findings.map(f => `<div class="claim ${esc(f.severity)}">[${esc(f.rule)}] ${esc(f.message)}${f.evidence ? ` <code>${esc(f.evidence)}</code>` : ''}</div>`).join('')}
  </details>` : '<p>✅ All rules passed</p>'}

  ${failed.length > 0 ? `
  <details open>
    <summary>🔴 Failed Claims (${failed.length})</summary>
    ${failed.map(c => `<div class="claim fail">
      <strong>${esc(c.text)}</strong><br>
      <small>${esc(c.explanation || '')}</small>
      ${c.fix ? `<br><code>Fix: ${esc(c.fix)}</code>` : ''}
    </div>`).join('')}
  </details>` : ''}

  ${arguable.length > 0 ? `
  <details>
    <summary>🟡 Arguable Claims (${arguable.length}) — OWNER CALL</summary>
    ${arguable.map(c => `<div class="claim arguable"><strong>${esc(c.text)}</strong><br><small>${esc(c.explanation || '')}</small></div>`).join('')}
  </details>` : ''}

  ${passed.length > 0 ? `
  <details>
    <summary>✅ Passed Claims (${passed.length})</summary>
    ${passed.map(c => `<div class="claim pass">
      <small>${esc(c.text)}</small>
      ${c.citedLines?.length > 0 ? `<br><code>Lines: ${esc(c.citedLines.join(', '))}</code>` : ''}
    </div>`).join('')}
  </details>` : ''}

  ${runData.isolationProbe ? `
  <details>
    <summary>🔒 Isolation Probe</summary>
    <pre>${esc(JSON.stringify(runData.isolationProbe, null, 2))}</pre>
  </details>` : ''}
</body>
</html>`;
}
