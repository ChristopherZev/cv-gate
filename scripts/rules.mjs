#!/usr/bin/env node
/**
 * rules.mjs — Deterministic CV gate rules R0–R7
 *
 * Each rule is a pure function: (cvText, cvHtml, cvMd, config) → Finding[]
 * Finding: { rule, severity: 'error'|'warn', message, evidence? }
 *
 * Exports: runAllRules(cvText, cvHtml, cvMd, opts) → Finding[]
 * Also re-exports checkVariant and checkLayout from the pipeline's own gates.
 */

import { readFileSync, existsSync } from 'fs';
import { basename } from 'path';
import { pathToFileURL, fileURLToPath } from 'url';
import { PATHS, rel, loadConfig } from './paths.mjs';

// Optional: re-import the host pipeline's own gates (read-only import).
// Configure with `pipeline_gates` in .cv-gate.yml. Each module may export
// checkVariant / htmlToText and/or checkLayout / LIMITS. None configured → R0 skipped.
let checkVariant, htmlToText, checkLayout, LIMITS;
let pipelineGateError = null;
for (const p of PATHS.pipelineGates) {
  try {
    const mod = await import(pathToFileURL(p).href);
    checkVariant ??= mod.checkVariant;
    htmlToText ??= mod.htmlToText;
    checkLayout ??= mod.checkLayout;
    LIMITS ??= mod.LIMITS;
  } catch (err) {
    pipelineGateError = `${rel(p)}: ${err.message}`;
  }
}

// Fallback HTML → text when the host pipeline provides none
htmlToText ??= function basicHtmlToText(html) {
  return String(html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
};

// ───────────────────────── helpers ──────────────────────────

function loadLearnedRules() {
  const p = PATHS.learnedRules;
  if (!existsSync(p)) return [];
  try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return []; }
}

function extractCvMdSection(cvMd, header) {
  const re = new RegExp(`####\\s+${header}\\s*\\n([\\s\\S]*?)(?=\\n####|$)`, 'i');
  const m = cvMd.match(re);
  return m ? m[1].trim() : '';
}

function parseCertifications(cvMd) {
  const section = extractCvMdSection(cvMd, 'Certifications');
  if (!section) return [];
  // Split on "·" or newlines; extract each cert title
  return section.split(/[·\n]/).map(s => s.trim()).filter(Boolean);
}



function extractCertificationsFromHtml(cvText) {
  const m = cvText.match(/Certifications?\s*:?\s*([\s\S]*?)(?=Skills|Education|$)/i);
  if (!m) return [];
  return m[1].split(/[·\n]/).map(s => s.trim()).filter(Boolean);
}

function parseCvMdContact(cvMd) {
  const firstLine = cvMd.split('\n').find(l => l.includes('@') || l.includes('linkedin'));
  return firstLine || '';
}

function extractContactFromHtml(cvText) {
  const m = cvText.match(/([A-Za-z ,.]+)\|([^|]+)\|([^|]+)\|([^|]+)/);
  return m ? m[0] : '';
}

function loadProfileYml() {
  const p = PATHS.profile;
  if (!p || !existsSync(p)) return {};
  const text = readFileSync(p, 'utf-8');
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^(\w[\w_]*)\s*:\s*"?([^"#\n]*)"?\s*$/);
    if (m) out[m[1]] = m[3]?.trim() || m[2]?.trim();
  }
  return out;
}

function loadTemplateCssClasses(cvHtml = '') {
  const classes = new Set();
  // Load from template
  const p = PATHS.template;
  if (p && existsSync(p)) {
    const html = readFileSync(p, 'utf-8');
    for (const m of html.matchAll(/class="([^"]+)"/g)) {
      for (const c of m[1].split(/\s+/)) classes.add(c);
    }
  }
  // Also allow classes defined in the CV's own <style> block (handles multi-selector rules)
  // E.g. ".avoid-break, .project { ... }" — split on commas/spaces between selectors
  for (const style of cvHtml.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const m of style[1].matchAll(/\.([a-zA-Z][\w-]*)/g)) classes.add(m[1]);
  }
  return classes;
}

// ───────────────────────── rules ────────────────────────────

function r0PipelineGates(cvText, cvHtml, cvMd) {
  const findings = [];
  if (pipelineGateError) {
    // Configured but broken: fail loudly rather than silently skipping a gate
    findings.push({ rule: 'R0', severity: 'error', message: `Could not import pipeline gate ${pipelineGateError}` });
    return findings;
  }

  if (checkVariant) {
    const provenance = checkVariant(cvText, cvMd);
    for (const e of provenance.errors || []) {
      findings.push({ rule: 'R0', severity: 'error', message: `provenance: [${e.kind}] "${e.value}" — ${e.context}` });
    }
  }

  if (checkLayout) {
    const layout = checkLayout(cvHtml, cvMd);
    for (const e of layout.errors || []) {
      findings.push({ rule: 'R0', severity: 'error', message: `layout: ${e}` });
    }
    for (const w of layout.warnings || []) {
      findings.push({ rule: 'R0', severity: 'warn', message: `layout: ${w}` });
    }
  }

  return findings;
}

const norm = s => s.toLowerCase().replace(/[^a-z0-9+#]/g, '');

/** Items listed under the CV's Skills / Competencies heading, category labels removed. */
function extractCvSkillItems(cvText) {
  const m = cvText.match(/(?:^|\n)\s*(?:#+\s*)?(?:technical skills|skills|core competencies|competencies)\s*:?\s*\n([\s\S]*?)(?=\n\s*(?:#+\s*)?(?:education|certifications?|licenses|projects|experience|work experience|languages|awards|publications|interests)\s*:?\s*(?:\n|$)|$)/i);
  if (!m) return [];
  const items = [];
  for (const raw of m[1].split('\n')) {
    const line = raw.replace(/^\s*(?:#+\s*|[-•*▪◦]\s*)/, '').replace(/^[^:,]{1,40}:\s*/, '');
    for (const item of line.split(/\s*[,·|;•]\s*/)) {
      const t = item.replace(/[*_]/g, '').trim();
      if (t.length >= 2 && t.length <= 60) items.push(t);
    }
  }
  return items;
}

function r1FixedSections(cvText, cvHtml, cvMd) {
  const findings = [];
  const src = basename(PATHS.source);

  // Certifications: every CV certification must be in the source's Certifications section
  const masterCerts = parseCertifications(cvMd);
  for (const cert of extractCertificationsFromHtml(cvText)) {
    const c = norm(cert);
    if (c.length < 3) continue;
    if (!masterCerts.some(mc => norm(mc).includes(c) || c.includes(norm(mc)))) {
      findings.push({
        rule: 'R1',
        severity: 'error',
        message: masterCerts.length
          ? `Certification not in ${src} Certifications section: "${cert}"`
          : `Certification listed, but ${src} has no "#### Certifications" section: "${cert}"`,
        evidence: masterCerts.length ? `${src} certifications: ${masterCerts.slice(0, 3).join(' · ')}` : undefined,
      });
    }
  }

  // Skills: every listed skill must appear somewhere in the source
  const source = norm(cvMd);
  for (const item of extractCvSkillItems(cvText)) {
    const n = norm(item);
    if (n.length >= 2 && !source.includes(n)) {
      findings.push({ rule: 'R1', severity: 'error', message: `Skill not in ${src}: "${item}"` });
    }
  }

  return findings;
}

function r2ContactRow(cvText, cvHtml, cvMd, opts = {}) {
  const findings = [];
  const profile = opts.profile ?? loadProfileYml();
  const checks = [
    { key: 'email', value: profile.email || '' },
    { key: 'linkedin', value: profile.linkedin || '' },
  ];

  for (const { key, value } of checks) {
    if (value && !cvText.toLowerCase().includes(value.toLowerCase())) {
      findings.push({
        rule: 'R2',
        severity: 'error',
        message: `Contact field "${key}" from ${basename(PATHS.profile)} not found in CV: "${value}"`,
      });
    }
  }

  return findings;
}

// Words that appear in capitals in CVs without being claims: section headers, months, filler.
// Domain acronyms are deliberately NOT here — a tool or regime missing from the source should fail.
// Projects add their own with `r3_allow` in .cv-gate.yml.
const R3_ALLOWED = new Set([
  'CV', 'JD', 'URL', 'PDF', 'HTML', 'ID', 'NA', 'AT', 'TO', 'AND', 'OR', 'THE', 'OF', 'IN', 'FOR',
  'PROFESSIONAL', 'SUMMARY', 'EXPERIENCE', 'EDUCATION', 'SKILLS', 'CERTIFICATIONS', 'CERTIFICATION',
  'PROJECTS', 'WORK', 'CORE', 'COMPETENCIES', 'ACHIEVEMENTS', 'PROFILE', 'CONTACT', 'TECHNICAL',
  'EMPLOYMENT', 'HISTORY', 'LANGUAGES', 'AWARDS', 'PUBLICATIONS', 'INTERESTS', 'OBJECTIVE', 'ABOUT',
  'SELECTED', 'KEY', 'ADDITIONAL', 'INFORMATION', 'REFERENCES', 'VOLUNTEER', 'LICENSES', 'PRESENT',
  'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'SEPT', 'OCT', 'NOV', 'DEC',
]);

function r3VocabDiff(cvText, cvHtml, cvMd) {
  const findings = [];
  const src = basename(PATHS.source);
  const allowed = new Set([
    ...R3_ALLOWED,
    ...String(loadConfig().r3_allow || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean),
  ]);
  const sourceLower = cvMd.toLowerCase();

  // New acronyms (2+ capitals) and digit-bearing terms (S3, EC2, ISO27001, Python3)
  const acronyms = new Set([...cvText.matchAll(/\b([A-Z]{2,}(?:-[A-Z0-9]+)?)\b/g)].map(m => m[1]));
  const digitTerms = new Set([...cvText.matchAll(/\b([A-Za-z]+\d+[A-Za-z0-9]*|\d+[A-Za-z]{2,}[A-Za-z0-9]*)\b/g)].map(m => m[1]));
  const masterAcronyms = new Set([...cvMd.matchAll(/\b([A-Z]{2,}(?:-[A-Z0-9]+)?)\b/g)].map(m => m[1]));

  for (const acr of acronyms) {
    if (allowed.has(acr) || masterAcronyms.has(acr)) continue;
    // ALL-CAPS headings in PDF text are fine if the word exists in the source in any case
    if (acr.length > 4 && sourceLower.includes(acr.toLowerCase())) continue;
    findings.push({ rule: 'R3', severity: 'error', message: `New acronym not in ${src}: "${acr}"` });
  }
  for (const term of digitTerms) {
    // Units and ordinals ("10x", "3rd", "24h", "5k", "2nd") are numbers, which the grader checks
    if (/^\d+(x|st|nd|rd|th|k|m|bn|h|hrs|yrs|ms|pp|gb|tb|mb)$/i.test(term)) continue;
    if (sourceLower.includes(term.toLowerCase())) continue;
    findings.push({ rule: 'R3', severity: 'error', message: `New term not in ${src}: "${term}"` });
  }

  return findings;
}

function r4TenureClause(cvText, cvHtml, cvMd) {
  const findings = [];
  // "N+ years" claims — check that content words come from cv.md's tenure sentence
  const tenureRe = /(\d+)\+\s*years?[^.!?]*\./gi;
  const masterTenureSentence = cvMd.match(/(\d+)\+\s*years?[^.!?\n]+[.!?\n]/)?.[0] || '';

  const masterTenureWords = new Set(
    masterTenureSentence.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3)
  );

  for (const m of cvText.matchAll(tenureRe)) {
    const sentence = m[0];
    const contentWords = sentence.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3);
    for (const word of contentWords) {
      if (!masterTenureWords.has(word) && !cvMd.toLowerCase().includes(word)) {
        findings.push({
          rule: 'R4',
          severity: 'error',
          message: `Tenure clause adds content word not in ${basename(PATHS.source)} tenure sentence: "${word}" in "${sentence.trim()}"`,
        });
        break;
      }
    }
  }

  return findings;
}

function r5CadenceWords(cvText, cvHtml, cvMd) {
  const findings = [];
  const cadenceWords = ['weekly', 'monthly', 'daily', 'quarterly', 'bi-weekly', 'annual', 'annually'];

  for (const cadence of cadenceWords) {
    const cvRe = new RegExp(`${cadence}[^.!?]*(?:report|meeting|call|update|review|sync|standup|cadence)[^.!?]*\\.`, 'gi');
    for (const m of cvText.matchAll(cvRe)) {
      const sentence = m[0];
      // Extract the forum mentioned
      const forumRe = /(?:report|meeting|call|update|review|sync|standup|cadence)/i;
      const forumMatch = sentence.match(forumRe);
      if (!forumMatch) continue;

      // Check that cv.md pairs this cadence with this forum
      const forumContext = new RegExp(`${cadence}[^.\\n]*${forumMatch[0]}`, 'i');
      if (!forumContext.test(cvMd)) {
        findings.push({
          rule: 'R5',
          severity: 'error',
          message: `Cadence word "${cadence}" paired with "${forumMatch[0]}" not found as a pair in ${basename(PATHS.source)}`,
          evidence: sentence.trim().slice(0, 150),
        });
      }
    }
  }

  return findings;
}

function r6TemplateClasses(cvText, cvHtml, cvMd) {
  const findings = [];
  const allowedClasses = loadTemplateCssClasses(cvHtml || '');
  if (allowedClasses.size === 0) return findings; // Template not found, skip

  const cvClasses = new Set([...cvHtml.matchAll(/class="([^"]+)"/g)].flatMap(m => m[1].split(/\s+/)));
  for (const cls of cvClasses) {
    if (!allowedClasses.has(cls)) {
      findings.push({
        rule: 'R6',
        severity: 'error',
        message: `CSS class not in ${basename(PATHS.template)} or the CV's <style>: "${cls}"`,
      });
    }
  }

  return findings;
}

function r7LearnedRules(cvText, cvHtml, cvMd, opts = {}) {
  const findings = [];
  const rules = opts.learnedRules ?? loadLearnedRules();

  for (const rule of rules) {
    if (!rule.pattern || !rule.message) continue;
    try {
      const re = new RegExp(rule.pattern, rule.flags || 'gi');
      if (re.test(cvText)) {
        // Check if cv.md now supports this (rule lifts itself)
        if (rule.lifts_if_in_cvmd && cvMd.toLowerCase().includes(rule.lifts_if_in_cvmd.toLowerCase())) {
          continue; // Rule has been satisfied by cv.md update
        }
        findings.push({
          rule: `R7:${rule.id}`,
          severity: rule.severity || 'error',
          message: rule.message,
          evidence: rule.evidence,
        });
      }
    } catch {
      // Invalid regex in learned rule — skip
    }
  }

  return findings;
}

// ───────────────────────── main export ──────────────────────

/**
 * opts:
 *   skipR0, skipR6        skip project-dependent rules
 *   profile               inject contact profile instead of reading profile_file
 *   learnedRules          inject learned rules instead of reading data_dir
 *   isolated              fixture mode: all of the above, no project files read
 */
export function runAllRules(cvText, cvHtml, cvMd, opts = {}) {
  if (opts.isolated) {
    opts = { skipR0: true, skipR6: true, profile: {}, learnedRules: [], ...opts };
  }
  const findings = [];
  if (!opts.skipR0) findings.push(...r0PipelineGates(cvText, cvHtml, cvMd));
  findings.push(...r1FixedSections(cvText, cvHtml, cvMd));
  findings.push(...r2ContactRow(cvText, cvHtml, cvMd, opts));
  findings.push(...r3VocabDiff(cvText, cvHtml, cvMd));
  findings.push(...r4TenureClause(cvText, cvHtml, cvMd));
  findings.push(...r5CadenceWords(cvText, cvHtml, cvMd));
  if (!opts.skipR6) findings.push(...r6TemplateClasses(cvText, cvHtml, cvMd));
  findings.push(...r7LearnedRules(cvText, cvHtml, cvMd, opts));
  return findings;
}

export { checkVariant, htmlToText, checkLayout, LIMITS };

// ───────────────────────── self-test ────────────────────────

function selfTest() {
  const baseCvMd = `# Jane Doe
San Francisco, CA | alex@example.com | linkedin.com/in/alex-morgan

#### Professional Summary

Technical Program Manager with 7+ years of experience leading AI programs.

#### Acme Corp — Senior Technical Program Manager (2021 to Present)
*Official title: Technical Project Manager III*

- Cut backlog by ~60% in 30 days through structured triage.
- Built dashboards consumed by CTO, CIO, and Business Control monthly.
- Ran weekly management meetings and weekly workstream updates.

#### Certifications

Certified ScrumMaster (CSM) · Product Management Certificate (PMC)

#### Skills

- **Cloud & Infrastructure:** AWS, Terraform
- **AI & Automation:** Claude Code, MCP Servers
`;

  const cases = [
    {
      name: 'R1: added cert',
      cvText: 'Certifications PMP Professional · Certified ScrumMaster (CSM)',
      cvHtml: '<div class="certifications">PMP Professional · Certified ScrumMaster (CSM)</div>',
      expectRule: 'R1',
    },
    {
      name: 'R2: contact match',
      cvText: 'Jane Doe | jane@example.com | linkedin.com/in/janedoe',
      cvHtml: '',
      profile: { email: 'jane@example.com', linkedin: 'linkedin.com/in/janedoe' },
      expectNone: true, // contact matches
    },
    {
      name: 'R2: contact missing',
      cvText: 'Jane Doe | jane.d@other.com',
      cvHtml: '',
      profile: { email: 'jane@example.com' },
      expectRule: 'R2',
    },
    {
      name: 'R1: skill not in source',
      cvText: 'Skills\nAWS, Terraform, Kubernetes\nEducation',
      expectRule: 'R1',
    },
    {
      name: 'R1: listed skills all in source',
      cvText: 'Skills\nCloud & Infrastructure: AWS, Terraform\nClaude Code\nEducation',
      expectNone: true,
    },
    {
      name: 'R3: new acronym',
      cvText: 'Led GDPR compliance reviews.',
      expectRule: 'R3',
    },
    {
      name: 'R3: new digit-bearing term',
      cvText: 'Migrated logs to S3 buckets, cut backlog by ~60% in 30 days and 10x faster.',
      expectRule: 'R3',
    },
    {
      name: 'R4: tenure word added',
      cvText: '7+ years driving cybersecurity programs.',
      cvHtml: '',
      expectRule: 'R4',
    },
    {
      name: 'R5: cadence mismatch',
      cvText: 'Ran weekly Business Control review.',
      cvHtml: '',
      expectRule: 'R5',
    },
  ];

  let failed = 0;
  for (const c of cases) {
    const findings = runAllRules(c.cvText, c.cvHtml || '', baseCvMd, { isolated: true, profile: c.profile ?? {} });
    if (c.expectRule) {
      const found = findings.some(f => f.rule.startsWith(c.expectRule));
      if (!found) {
        console.error(`❌ self-test "${c.name}": expected rule ${c.expectRule}, got [${findings.map(f => f.rule).join(', ')}]`);
        failed++;
      }
    }
    if (c.expectNone) {
      const errors = findings.filter(f => f.severity === 'error');
      if (errors.length > 0) {
        console.error(`❌ self-test "${c.name}": expected no errors, got [${errors.map(f => f.message).join('; ')}]`);
        failed++;
      }
    }
  }

  if (failed === 0) console.log(`✅ rules self-test: ${cases.length} cases passed`);
  else console.error(`❌ rules self-test: ${failed}/${cases.length} failed`);
  return failed === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('path')).resolve(process.argv[1])) {
  process.exit((await selfTest()) ? 0 : 1);
}
