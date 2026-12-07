/**
 * paths.mjs — single source of truth for where cv-gate reads and writes.
 *
 * Project root resolution (first match wins):
 *   1. CV_GATE_PROJECT_DIR env var
 *   2. CLAUDE_PROJECT_DIR env var (set by Claude Code for hooks)
 *   3. process.cwd()
 *
 * Config resolution: skill-level config.yml, then overridden key-by-key by an
 * optional project-level `.cv-gate.yml` in the project root. Projects should put
 * their path settings in `.cv-gate.yml` so the skill folder stays untouched.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname, isAbsolute, resolve } from 'path';
import { fileURLToPath } from 'url';

export const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

export const PROJECT_DIR = resolve(
  process.env.CV_GATE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
);

/** Flat `key: value` YAML reader — top-level keys only, comments stripped. */
function parseFlatYaml(p) {
  if (!existsSync(p)) return {};
  const out = {};
  for (const line of readFileSync(p, 'utf-8').split('\n')) {
    const m = line.match(/^(\w[\w_]*)\s*:\s*(?:"([^"]*)"|'([^']*)'|([^#\n]*))/);
    if (!m) continue;
    const value = (m[2] ?? m[3] ?? m[4] ?? '').trim();
    out[m[1]] = value;
  }
  return out;
}

const DEFAULTS = {
  source_file: 'cv.md',
  output_dir: 'output',
  html_dirs: 'output/tmp,output',
  evidence_dir: 'output/evidence',
  data_dir: 'data/cv-gate',
  cv_prefix: 'cv-',
  profile_file: 'config/profile.yml',
  template_file: 'templates/cv-template.html',
  tracker_file: 'data/applications.md',
  jds_dir: 'jds',
  pipeline_gates: '',
  regenerate_cmd: '',
};

let cached;
export function loadConfig() {
  if (cached) return cached;
  cached = {
    ...DEFAULTS,
    ...parseFlatYaml(join(SKILL_DIR, 'config.yml')),
    ...parseFlatYaml(join(PROJECT_DIR, '.cv-gate.yml')),
  };
  return cached;
}

function abs(p) {
  if (!p) return '';
  return isAbsolute(p) ? p : join(PROJECT_DIR, p);
}

function list(v) {
  return String(v || '').split(',').map(s => s.trim()).filter(Boolean);
}

const c = loadConfig();

export const PATHS = {
  source: abs(c.source_file),
  outputDir: abs(c.output_dir),
  htmlDirs: list(c.html_dirs).map(abs),
  evidenceDir: abs(c.evidence_dir),
  dataDir: abs(c.data_dir),
  runsDir: join(abs(c.data_dir), 'runs'),
  openRun: join(abs(c.data_dir), 'open-run.json'),
  learnedRules: join(abs(c.data_dir), 'learned-rules.json'),
  labelledSet: join(abs(c.data_dir), 'labelled-set.jsonl'),
  evalReport: join(abs(c.data_dir), 'eval-report.json'),
  profile: abs(c.profile_file),
  template: abs(c.template_file),
  tracker: abs(c.tracker_file),
  jdsDir: abs(c.jds_dir),
  pipelineGates: list(c.pipeline_gates).map(abs),
  projectConfig: join(PROJECT_DIR, '.cv-gate.yml'),
};

export const CV_PREFIX = c.cv_prefix || 'cv-';
export const REGENERATE_CMD = c.regenerate_cmd || '';

/** Path relative to the project root, for log messages. */
export function rel(p) {
  return p.startsWith(PROJECT_DIR + '/') ? p.slice(PROJECT_DIR.length + 1) : p;
}
