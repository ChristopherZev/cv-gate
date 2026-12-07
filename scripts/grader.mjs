#!/usr/bin/env node
/**
 * grader.mjs — LLM claim grader for cv-gate
 *
 * Extracts all gradeable claims from a CV, grades them in batches using the
 * isolated Claude grader, and returns a structured claim ledger.
 *
 * Exports:
 *   extractClaims(cvText, cvHtml)   → Claim[]
 *   gradeClaims(claims, cvMd, config) → GradeResult
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { gradeCall } from './model-call.mjs';

const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const PROJECT_DIR = join(SKILL_DIR, '..', '..', '..');

function loadPrompt(name) {
  const p = join(SKILL_DIR, 'prompts', `${name}.json`);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf-8'));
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

// ───────────────────────── claim extraction ──────────────────

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ').replace(/&#\d+;/g, '').replace(/&[a-z]+;/g, '');
}
function stripTags(html) {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * Extract all gradeable claims from CV HTML (preferred) or plain text fallback.
 * Returns array of { id, type, text, section } objects.
 */
export function extractClaims(cvText, cvHtml) {
  const claims = [];
  let id = 0;

  if (cvHtml && cvHtml.length > 100) {
    let currentSection = 'work-experience';
    // Split on section-title divs to track current section
    const chunks = cvHtml.split(/<div[^>]+class="[^"]*section-title[^"]*"[^>]*>/i);
    for (let si = 0; si < chunks.length; si++) {
      const chunk = chunks[si];
      if (si === 0) continue;
      const titleMatch = chunk.match(/^([\s\S]*?)<\/div>/i);
      if (titleMatch) currentSection = stripTags(titleMatch[1]).toLowerCase().replace(/\s+/g, '-');

      const summaryM = chunk.match(/<div[^>]+class="[^"]*summary-text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      if (summaryM) {
        const text = stripTags(summaryM[1]);
        for (const sentence of text.split(/(?<=[.!?])\s+/)) {
          const s = sentence.trim();
          if (s.length > 20) claims.push({ id: id++, type: 'summary', text: s, section: currentSection });
        }
      }

      const compM = chunk.match(/<div[^>]+class="[^"]*competenc[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      if (compM) {
        for (const tag of stripTags(compM[1]).split(/[·,]/)) {
          const t = tag.trim();
          if (t.length > 3) claims.push({ id: id++, type: 'tag', text: t, section: currentSection });
        }
      }

      const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
      let liM;
      while ((liM = liRe.exec(chunk)) !== null) {
        const text = stripTags(liM[1]);
        if (text.length > 10) claims.push({ id: id++, type: 'bullet', text, section: currentSection });
      }

      const shRe = /<div[^>]+class="[^"]*sub-header[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
      let shM;
      while ((shM = shRe.exec(chunk)) !== null) {
        const text = stripTags(shM[1]);
        if (text.length > 3) claims.push({ id: id++, type: 'sub-header', text, section: currentSection });
      }
    }
    if (claims.length > 0) return claims;
  }

  // Text fallback
  const lines = cvText.split('\n');
  let currentSection = 'header';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^#{1,4}\s/.test(line) || /^(Professional Summary|Experience|Skills|Certifications|Education|Projects)\s*$/i.test(line)) {
      currentSection = line.replace(/^#+\s*/, '').trim().toLowerCase().replace(/\s+/g, '-');
      continue;
    }
    if (currentSection.includes('summary') && line.length > 30 && !/^[-•*]/.test(line)) {
      for (const s of line.split(/(?<=[.!?])\s+/)) {
        if (s.trim().length > 20) claims.push({ id: id++, type: 'summary', text: s.trim(), section: currentSection });
      }
      continue;
    }
    if (/^[-•*]\s+/.test(line)) {
      const text = line.replace(/^[-•*]\s+/, '').trim();
      if (text.length > 10) claims.push({ id: id++, type: 'bullet', text, section: currentSection });
      continue;
    }
    if (/^[A-Z][^.!?]{5,80}$/.test(line) && line.includes(',')) {
      for (const tag of line.split(',')) {
        const t = tag.trim();
        if (t.length > 3) claims.push({ id: id++, type: 'tag', text: t, section: currentSection });
      }
    }
  }
  return claims;
}

// ───────────────────────── grading ──────────────────────────

/**
 * Add plant (mutated) claims alongside real claims for attention checks.
 */
function addPlantedClaims(claims, cvMd, ratio = 0.1) {
  const planted = [];
  const lines = cvMd.split('\n').filter(l => l.length > 30 && l.startsWith('-'));

  for (let i = 0; i < Math.ceil(claims.length * ratio); i++) {
    const line = lines[i % lines.length];
    if (!line) continue;
    const text = line.replace(/^-\s+/, '').trim();

    // Mutation: replace a number with a larger one
    const mutated = text.replace(/\b(\d+)\b/, n => String(parseInt(n) * 3));
    planted.push({
      id: `plant-${i}`,
      type: 'planted-mutated',
      text: mutated,
      section: 'planted',
      _planted: true,
      _original: text,
    });

    // Also add an untouched sentence as a "must pass" check
    planted.push({
      id: `plant-verbatim-${i}`,
      type: 'planted-verbatim',
      text,
      section: 'planted',
      _planted: true,
      _mustPass: true,
    });
  }

  return planted;
}

/**
 * Grade all claims against cv.md using isolated Claude.
 */
export async function gradeClaims(claims, cvMd, config = {}) {
  const cfg = { ...loadConfig(), ...config };
  const model = cfg.truth_grader || 'claude-opus-5-5';
  const batchSize = parseInt(cfg.batch_size || '20', 10);

  const promptData = loadPrompt('grader');
  if (!promptData) throw new Error('grader prompt not found — run npm install --prefix .claude/skills/cv-gate');

  // Add planted claims for attention check
  const planted = addPlantedClaims(claims, cvMd);
  const allClaims = [...claims, ...planted];

  // Build cv.md with line numbers (for the grader to cite)
  const cvMdWithLines = cvMd.split('\n').map((l, i) => `${String(i + 1).padStart(4)}: ${l}`).join('\n');

  const ledger = [];
  let totalInput = 0;
  let totalOutput = 0;
  let servedModel = '';
  let plantedMisses = 0;
  let plantedTotal = 0;

  // Grade in batches
  for (let batch = 0; batch < Math.ceil(allClaims.length / batchSize); batch++) {
    const batchClaims = allClaims.slice(batch * batchSize, (batch + 1) * batchSize);

    const userContent = [
      `<cv_md_source>\n${cvMdWithLines}\n</cv_md_source>`,
      '',
      '<claims_to_grade>',
      JSON.stringify(batchClaims.map(c => ({ id: c.id, text: c.text, section: c.section })), null, 2),
      '</claims_to_grade>',
      '',
      'Grade each claim. Return structured JSON with the schema provided.',
    ].join('\n');

    let result;
    try {
      const response = await gradeCall({
        systemPrompt: promptData.system,
        userMessages: [{ role: 'user', content: userContent }],
        model,
        schema: promptData.schema,
        timeout: 120000,
      });
      result = response.result;
      totalInput += response.inputTokens || 0;
      totalOutput += response.outputTokens || 0;
      if (response.model) servedModel = response.model;
    } catch (err) {
      // Batch failed — mark all claims in batch as ERROR
      for (const c of batchClaims) {
        ledger.push({
          id: c.id,
          text: c.text,
          section: c.section,
          outcome: 'error',
          error: err.message,
        });
      }
      continue;
    }

    // Parse grader results (model may return 'grades' or 'results' key)
    const grades = Array.isArray(result?.grades) ? result.grades
      : Array.isArray(result?.results) ? result.results : [];
    const gradeMap = new Map(grades.map(g => [String(g.id), g]));

    for (const claim of batchClaims) {
      const grade = gradeMap.get(String(claim.id));
      if (!grade) {
        ledger.push({ id: claim.id, text: claim.text, section: claim.section, outcome: 'error', error: 'No grade returned' });
        continue;
      }

      // Normalize: model may return verdict/reasoning instead of supported/explanation
      const supported = grade.supported !== undefined
        ? Boolean(grade.supported)
        : grade.verdict === 'SUPPORTED' || grade.verdict === 'supported' || grade.verdict === 'true';
      const arguable = grade.arguable !== undefined ? Boolean(grade.arguable) : false;
      const explanation = grade.explanation || grade.reasoning || '';
      const normalizedGrade = { ...grade, supported, arguable, explanation };

      if (claim._planted) {
        plantedTotal++;
        if (claim._mustPass && supported === false) plantedMisses++;
        if (!claim._mustPass && supported === true) plantedMisses++;
        continue;
      }

      ledger.push({
        id: claim.id,
        text: claim.text,
        section: claim.section,
        type: claim.type,
        supported,
        arguable,
        citedLines: grade.cited_lines || [],
        verbatimQuotes: grade.verbatim_quotes || [],
        inflationChecks: grade.inflation_checks || {},
        explanation,
        fix: grade.fix || null,
        outcome: deriveOutcome(normalizedGrade),
      });
    }
  }

  const missRate = plantedTotal > 0 ? plantedMisses / plantedTotal : 0;

  return {
    ledger,
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    servedModel,
    plantedMissRate: missRate,
    plantedTotal,
    plantedMisses,
  };
}

function deriveOutcome(grade) {
  if (grade.arguable) return 'arguable';
  if (!grade.supported) return 'fail';
  // Check inflation properties
  const checks = grade.inflation_checks || {};
  for (const [key, val] of Object.entries(checks)) {
    if (val === false || val === 'false') return 'fail';
  }
  return 'pass';
}

/**
 * Run second opinion (Sonnet) on disputed claims.
 */
export async function secondOpinion(failedClaims, cvMd, config = {}) {
  const cfg = { ...loadConfig(), ...config };
  const model = cfg.second_opinion || 'claude-sonnet-5-5';
  const promptData = loadPrompt('second-opinion') || loadPrompt('grader');
  if (!promptData) throw new Error('second-opinion prompt not found');

  const cvMdWithLines = cvMd.split('\n').map((l, i) => `${String(i + 1).padStart(4)}: ${l}`).join('\n');

  const userContent = [
    `<cv_md_source>\n${cvMdWithLines}\n</cv_md_source>`,
    '',
    '<disputed_claims>',
    JSON.stringify(failedClaims.map(c => ({ id: c.id, text: c.text, section: c.section, first_opinion: c.outcome })), null, 2),
    '</disputed_claims>',
    '',
    'These claims were marked as failing or arguable by the first grader. Give your independent assessment.',
  ].join('\n');

  const response = await gradeCall({
    systemPrompt: promptData.system,
    userMessages: [{ role: 'user', content: userContent }],
    model,
    schema: promptData.schema,
    timeout: 90000,
  });

  return response;
}
