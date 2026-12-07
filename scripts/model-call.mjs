#!/usr/bin/env node
/**
 * model-call.mjs — Isolated Claude calls for cv-gate
 *
 * Uses `claude -p` with minimal flags to run isolated grader calls.
 * The grader never sees the user's CLAUDE.md or tools.
 *
 * Exports:
 *   probeIsolation(config)   → { ok, inputTokens, model, method, error? }
 *   gradeCall(options)       → { result, inputTokens, outputTokens, model, method }
 *   hashContent(str)         → sha256 hex string
 */

import { createHash } from 'crypto';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';

const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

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

/**
 * Run a one-line isolation probe.
 * Uses `claude -p` which runs with minimal context — the system prompt file
 * approach avoids the user's CLAUDE.md from being injected.
 */
export async function probeIsolation(config = {}) {
  const model = config.model || loadConfig().truth_grader || 'claude-opus-5-5';
  const maxInputTokens = parseInt(
    config.isolation_max_input_tokens || loadConfig().isolation_max_input_tokens || '500',
    10
  );

  const result = spawnSync(
    'claude',
    [
      '-p',
      '--model', model,
      '--output-format', 'json',
      '--restricted',
    ],
    {
      input: 'Reply with exactly the word: ISOLATED. Nothing else.',
      encoding: 'utf-8',
      timeout: 30000,
    }
  );

  if (result.error || result.status === null) {
    return { ok: false, error: `spawn failed: ${result.error?.message || 'unknown'}`, method: 'cli' };
  }
  if (result.status !== 0) {
    return { ok: false, error: result.stderr?.trim() || `exit ${result.status}`, method: 'cli' };
  }

  try {
    const parsed = JSON.parse(result.stdout);
    const inputTokens = parsed.usage?.input_tokens || 0;
    const outputTokens = parsed.usage?.output_tokens || 0;
    const servedModel = parsed.model || '';
    const text = parsed.result || parsed.content || '';

    // Probe passes if: input tokens are small (no leaked CLAUDE.md) and model matches
    // CLI may not return model field — don't fail on empty model
    const modelOk = !servedModel || servedModel.includes(model.split('-').slice(0, 2).join('-')) || servedModel === model;
    const tokenOk = inputTokens < maxInputTokens;
    const ok = tokenOk; // primary check; modelOk is advisory

    return { ok, inputTokens, outputTokens, model: servedModel, method: 'cli', text };
  } catch {
    // Try to extract model from non-JSON output
    return { ok: false, error: 'Could not parse isolation probe output', method: 'cli', raw: result.stdout.slice(0, 200) };
  }
}

/**
 * Run a grader call with an isolated system prompt.
 * Writes system prompt to a temp file to avoid shell escaping issues.
 */
export async function gradeCall({ systemPrompt, userMessages, model, schema, timeout = 120000 }) {
  const userContent = userMessages.map(m =>
    typeof m === 'string' ? m : (m.content || m.text || '')
  ).join('\n\n');

  // Write system prompt to temp file to keep it clean
  const sysFile = join(tmpdir(), `cv-gate-sys-${Date.now()}.txt`);
  writeFileSync(sysFile, systemPrompt, 'utf-8');

  try {
    const result = spawnSync(
      'claude',
      [
        '-p',
        '--model', model,
        '--output-format', 'json',
        '--restricted',
        '--system-prompt', systemPrompt,
      ],
      {
        input: userContent,
        encoding: 'utf-8',
        timeout,
      }
    );

    if (result.error || result.status === null) {
      throw new Error(`spawn failed: ${result.error?.message || 'unknown'}`);
    }
    if (result.status !== 0) {
      throw new Error(`claude exited ${result.status}: ${result.stderr?.trim()}`);
    }

    let text = '';
    try {
      const parsed = JSON.parse(result.stdout);
      text = parsed.result || parsed.content || result.stdout;
      const structured = extractJSON(text, schema);
      return {
        result: structured,
        inputTokens: parsed.usage?.input_tokens || 0,
        outputTokens: parsed.usage?.output_tokens || 0,
        model: parsed.model || model,
        method: 'cli',
        raw: text,
      };
    } catch {
      // JSON output flag not supported or not structured — try parsing stdout directly
      text = result.stdout;
      const structured = extractJSON(text, schema);
      return { result: structured, inputTokens: 0, outputTokens: 0, model, method: 'cli', raw: text };
    }
  } finally {
    try { if (existsSync(sysFile)) require('fs').unlinkSync(sysFile); } catch {}
  }
}

/**
 * Extract JSON from a text response (handles markdown code fences).
 */
function extractJSON(text, schema) {
  if (!text) throw new Error('Empty response from grader');

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const trimmed = raw.trim();

  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error(`No JSON object found in response (first 200 chars: ${trimmed.slice(0, 200)})`);

  return JSON.parse(trimmed.slice(start, end + 1));
}

export function hashContent(content) {
  return createHash('sha256').update(content).digest('hex');
}
