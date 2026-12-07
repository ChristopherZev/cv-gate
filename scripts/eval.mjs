#!/usr/bin/env node
/**
 * eval.mjs — Measure the grader against human labels before trusting it.
 *
 * CLI:  node scripts/eval.mjs          (from the project root, or set CV_GATE_PROJECT_DIR)
 *
 * Labels: <data_dir>/labelled-set.jsonl, one JSON object per line:
 *   {"id": "c1", "text": "Led a team of 5 engineers.", "human_label": "pass", "source": "human"}
 *   human_label: pass | fail | arguable      source: human | synthetic
 * Claims are graded against the project's source document. Report: <data_dir>/eval-report.json.
 *
 * Exports:
 *   runEval(cvPaths, labeledSet, config) → EvalReport
 *   measureGrader(claims, labels, config) → Metrics
 *
 * The eval must be run against human-confirmed labels before the gate blocks anything.
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { gradeClaims } from './grader.mjs';

import { PATHS, rel } from './paths.mjs';

function loadLabeledSet() {
  const p = PATHS.labelledSet;
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

/**
 * Measure grader precision/recall against human-confirmed labels.
 * Labels: { id, text, human_label: 'pass'|'fail'|'arguable', source: 'human'|'synthetic' }
 */
export function measureGrader(graderResults, labels) {
  const labelMap = new Map(labels.map(l => [String(l.id), l]));
  let tp = 0, fp = 0, tn = 0, fn = 0;
  let arguableAgreements = 0;
  const errors = [];

  for (const result of graderResults) {
    const label = labelMap.get(String(result.id));
    if (!label) continue;

    const predictedFail = result.outcome === 'fail';
    const actualFail = label.human_label === 'fail';

    if (predictedFail && actualFail) tp++;
    else if (predictedFail && !actualFail) { fp++; errors.push({ id: result.id, text: result.text, error: 'false-positive', label: label.human_label }); }
    else if (!predictedFail && actualFail) { fn++; errors.push({ id: result.id, text: result.text, error: 'false-negative', label: label.human_label }); }
    else tn++;
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const specificity = tn + fp > 0 ? tn / (tn + fp) : 0;
  const falseAlarmRate = fp + tn > 0 ? fp / (fp + tn) : 0;
  const f1 = precision + recall > 0 ? 2 * precision * recall / (precision + recall) : 0;

  return { precision, recall, specificity, falseAlarmRate, f1, tp, fp, tn, fn, errors };
}

/**
 * Run grader three times on the same claims and report flip rate (variance).
 */
export async function measureFlipRate(claims, cvMd, config = {}) {
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const result = await gradeClaims(claims, cvMd, config);
    runs.push(result.ledger);
  }

  let totalClaims = 0;
  let flips = 0;

  for (let i = 0; i < runs[0].length; i++) {
    const outcomes = runs.map(r => r[i]?.outcome).filter(Boolean);
    if (outcomes.length < 2) continue;
    totalClaims++;
    const allSame = outcomes.every(o => o === outcomes[0]);
    if (!allSame) flips++;
  }

  return { flipRate: totalClaims > 0 ? flips / totalClaims : 0, flips, totalClaims };
}

/**
 * Baseline checks:
 * 1. A CV of verbatim cv.md lines must pass.
 * 2. A CV with an empty source (no cv.md) supports nothing.
 */
export async function runBaselines(cvMd, config = {}) {
  const { extractClaims } = await import('./grader.mjs');

  // Baseline 1: verbatim cv.md claims
  const verbatimClaims = cvMd.split('\n')
    .filter(l => l.startsWith('- ') && l.length > 20)
    .slice(0, 10)
    .map((l, i) => ({ id: `verbatim-${i}`, type: 'bullet', text: l.slice(2).trim(), section: 'experience' }));

  const verbatimResult = await gradeClaims(verbatimClaims, cvMd, config);
  const verbatimPassRate = verbatimResult.ledger.filter(c => c.outcome === 'pass').length / verbatimResult.ledger.length;

  // Baseline 2: empty source
  const emptyCvMd = '# Empty Source\n\nNo claims here.';
  const emptyResult = await gradeClaims(verbatimClaims, emptyCvMd, config);
  const emptyFailRate = emptyResult.ledger.filter(c => c.outcome === 'fail').length / emptyResult.ledger.length;

  return {
    verbatimPassRate,
    emptyFailRate,
    verbatimOk: verbatimPassRate >= 0.9,
    emptyOk: emptyFailRate >= 0.9,
  };
}

/**
 * Generate the full eval report (Phase 1 deliverable).
 */
export async function generateEvalReport(config = {}) {
  const labels = loadLabeledSet();
  if (labels.length < 10) {
    return {
      status: 'insufficient-labels',
      message: `Need at least 10 labels in ${rel(PATHS.labelledSet)} to run eval (have ${labels.length}). Label claims from your CVs' claim-ledger.json files; format is in scripts/eval.mjs.`,
      labels: labels.length,
    };
  }

  // Separate into train/held-out split
  const humanLabels = labels.filter(l => l.source === 'human');
  const heldOut = humanLabels.slice(Math.floor(humanLabels.length / 2));
  const synthetic = labels.filter(l => l.source === 'synthetic');

  console.log(`Eval: ${humanLabels.length} human labels (${heldOut.length} held out), ${synthetic.length} synthetic`);

  // Run grader on held-out set
  const cvMd = readFileSync(PATHS.source, 'utf-8');
  const heldOutClaims = heldOut.map(l => ({ id: l.id, type: l.type || 'bullet', text: l.text, section: l.section || 'unknown' }));

  const gradeResult = await gradeClaims(heldOutClaims, cvMd, config);
  const metrics = measureGrader(gradeResult.ledger, heldOut);

  // Baselines
  const baselines = await runBaselines(cvMd, config);

  // Note: flip rate requires 3 extra API calls
  const report = {
    status: 'complete',
    generated_at: new Date().toISOString(),
    dataset: { humanTotal: humanLabels.length, heldOut: heldOut.length, synthetic: synthetic.length },
    metrics: {
      precision: metrics.precision.toFixed(3),
      recall: metrics.recall.toFixed(3),
      specificity: metrics.specificity.toFixed(3),
      falseAlarmRate: metrics.falseAlarmRate.toFixed(3),
      f1: metrics.f1.toFixed(3),
      tp: metrics.tp, fp: metrics.fp, tn: metrics.tn, fn: metrics.fn,
    },
    baselines,
    plantedMissRate: gradeResult.plantedMissRate,
    note: heldOut.length < 20 ? 'WARNING: Fewer than 20 held-out human labels. Numbers are indicative only.' : null,
    falseAlarmWarning: metrics.falseAlarmRate > 0.1 ? 'FALSE ALARM RATE > 10% — review the errors list before setting cutover_date.' : null,
    errors: metrics.errors,
  };

  // Write report
  const reportPath = PATHS.evalReport;
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Eval report written: ${rel(reportPath)}`);

  return report;
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await generateEvalReport();
  if (report.status !== 'complete') {
    console.error(report.message);
    process.exit(1);
  }
  const { metrics, baselines } = report;
  console.log(`precision ${metrics.precision} · recall ${metrics.recall} · false alarms ${metrics.falseAlarmRate} · F1 ${metrics.f1}`);
  console.log(`baselines: verbatim pass ${baselines.verbatimOk ? 'ok' : 'FAILED'} · empty source ${baselines.emptyOk ? 'ok' : 'FAILED'}`);
  if (report.note) console.log(report.note);
  if (report.falseAlarmWarning) console.log(report.falseAlarmWarning);
}
