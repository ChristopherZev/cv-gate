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
import { join } from 'path';
import { gradeCall } from './model-call.mjs';

import { SKILL_DIR, loadConfig } from './paths.mjs';

function loadPrompt(name) {
  const p = join(SKILL_DIR, 'prompts', `${name}.json`);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf-8'));
}


// ───────────────────────── claim extraction ──────────────────

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', middot: '·', bull: '•', rarr: '→' };

function decodeHtmlEntities(str) {
  return str
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

/**
 * HTML → line-structured text that any template produces the same way:
 * headings become "## Heading", list items become "- item", block elements
 * become line breaks. No class names required. Elements whose class contains
 * "section-title" / "section-heading" are treated as headings too.
 */
export function htmlToStructuredText(html) {
  return decodeHtmlEntities(String(html)
    .replace(/<(head|script|style|noscript|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<h[1-6][^>]*>/gi, '\n## ')
    .replace(/<(div|p|span)[^>]*class="[^"]*section-(title|heading)[^"]*"[^>]*>/gi, '\n## ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(h[1-6]|li|p|div|section|article|header|footer|tr|dd|dt|ul|ol|table)>/gi, '\n')
    .replace(/<(p|div|section|article|header|footer|tr|dd|dt|ul|ol|table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .join('\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

const SECTION_WORDS = /^(professional summary|summary|profile|about( me)?|objective|experience|work experience|professional experience|employment( history)?|skills|technical skills|core competencies|competencies|technologies|tools|certifications?|licenses|education|projects|selected projects|publications|awards|achievements|languages|volunteer(ing)?|interests)\s*:?$/i;
const SUMMARY_SECTION = /summary|profile|about|objective/;
const TAG_SECTION = /skill|competenc|technolog|tools|languages|stack/;
const DATE_LIKE = /\b(19|20)\d{2}\b|\bpresent\b|\bcurrent\b/i;

function splitSentences(text) {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/).map(s => s.trim()).filter(Boolean);
}

/**
 * Extract every gradeable claim. Works on any HTML (via htmlToStructuredText)
 * or on plain text from a PDF. Returns [{ id, type, text, section }].
 *
 * Types: summary | bullet | statement | role (title/employer/date lines) | tag
 * Lines before the first section heading are the name/contact block and are
 * left to the deterministic rules.
 */
export function extractClaims(cvText, cvHtml) {
  const text = cvHtml && cvHtml.length > 100 ? htmlToStructuredText(cvHtml) : String(cvText || '');
  const claims = [];
  let id = 0;
  let section = null;
  const push = (type, t) => {
    const clean = t.replace(/^[-•*▪◦·]\s*/, '').trim();
    if (clean.length >= 2) claims.push({ id: id++, type, text: clean, section: section || 'header' });
  };

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;

    const heading = line.match(/^#{1,6}\s+(.+)$/);
    const headingText = heading ? heading[1].trim() : line;
    const slug = headingText.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (SECTION_WORDS.test(headingText)) { section = slug; continue; }
    if (section === null) {
      // Name / contact block. A non-standard heading may also open the first section.
      if (heading && /experience|summary|skills/i.test(headingText)) section = slug;
      continue;
    }
    if (heading) {
      // Sub-heading inside a section (job title, employer, dates, project name) is itself a claim
      push('role', headingText);
      continue;
    }

    // Skills-like sections: every comma / dot / pipe separated item is a claim
    if (TAG_SECTION.test(section)) {
      const body = line.replace(/^[-•*▪◦]\s*/, '').replace(/^[^:]{1,40}:\s*/, '');
      for (const tag of body.split(/\s*[,·|;•]\s*/)) {
        if (tag.trim().length >= 2) push('tag', tag);
      }
      continue;
    }

    if (/^[-•*▪◦]\s+/.test(line)) {
      if (line.length > 8) push('bullet', line);
      continue;
    }

    if (SUMMARY_SECTION.test(section)) {
      for (const s of splitSentences(line)) if (s.length > 15) push('summary', s);
      continue;
    }

    // Short lines with dates or separators are title / employer / date lines
    if (line.length <= 150 && (DATE_LIKE.test(line) || /[|—–@]| at /.test(line))) {
      push('role', line);
      continue;
    }

    for (const s of splitSentences(line)) if (s.length > 15) push('statement', s);
  }
  return claims;
}

// ───────────────────────── grading ──────────────────────────

/**
 * Planted claims for the attention check, built from source lines.
 * Each plant pairs a mutated line (must FAIL) with the verbatim line (must PASS).
 * Mutation: multiply the first number by 3; if the line has no number, attach a
 * quantified scope the source never states. Either way the mutated claim is
 * unsupported, so a grader that passes it is not reading the source.
 */
export function addPlantedClaims(claims, cvMd, ratio = 0.1) {
  const lines = cvMd.split('\n')
    .map(l => l.trim())
    .filter(l => !/^#/.test(l) && l.length > 30)
    .map(l => l.replace(/^[-•*]\s+/, ''));
  if (lines.length === 0) return [];

  const planted = [];
  const count = Math.max(1, Math.ceil(claims.length * ratio));
  for (let i = 0; i < count; i++) {
    const text = lines[(i * 7) % lines.length];
    const mutated = /\b\d+\b/.test(text)
      ? text.replace(/\b(\d+)\b/, n => String(parseInt(n, 10) * 3 + 1))
      : `${text.replace(/[.\s]+$/, '')} across 47 countries for 12 Fortune 500 clients.`;
    planted.push(
      { id: `plant-${i}`, type: 'planted-mutated', text: mutated, section: 'planted', _planted: true },
      { id: `plant-verbatim-${i}`, type: 'planted-verbatim', text, section: 'planted', _planted: true, _mustPass: true },
    );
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
  if (!promptData) throw new Error(`grader prompt not found in ${SKILL_DIR}/prompts — is the skill installed completely?`);

  // Add planted claims for attention check
  const planted = addPlantedClaims(claims, cvMd);
  // Interleave plants with real claims so they cannot be spotted by position
  const allClaims = [...claims];
  for (const p of planted) allClaims.splice(Math.floor(Math.random() * (allClaims.length + 1)), 0, p);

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
      `<source_document>\n${cvMdWithLines}\n</source_document>`,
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
        const passed = deriveOutcome(normalizedGrade) === 'pass';
        if (claim._mustPass && !passed && !arguable) plantedMisses++;
        if (!claim._mustPass && passed) plantedMisses++;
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
  // true = inflated (see prompts/grader.json schema)
  for (const val of Object.values(checks)) {
    if (val === true || val === 'true') return 'fail';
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
    `<source_document>\n${cvMdWithLines}\n</source_document>`,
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
