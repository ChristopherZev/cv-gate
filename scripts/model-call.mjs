#!/usr/bin/env node
/**
 * model-call.mjs — Isolated Claude calls for cv-gate
 *
 * Uses `claude -p` with isolation flags, from an empty temp dir, so the grader
 * sees only the rubric and the claims: no CLAUDE.md, tools, MCP or project files.
 *
 * Exports:
 *   probeIsolation(config)   → { ok, contextTokens, model, method, error? }
 *   gradeCall(options)       → { result, inputTokens, outputTokens, model, method }
 *   hashContent(str)         → sha256 hex string
 */

import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';

import { loadConfig } from './paths.mjs';

/**
 * Flags that strip the grader down to the rubric: no tools, no MCP servers,
 * no skills or slash commands, no CLAUDE.md / settings / plugins / hooks,
 * nothing saved. Probe and grader use the same flags so the probe measures
 * exactly the context the grader gets.
 */
function isolatedArgs(model, systemPrompt) {
  return [
    '-p',
    '--model', model,
    '--output-format', 'json',
    '--safe-mode',
    '--restricted',
    '--tools', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt', systemPrompt,
  ];
}

/** Run claude from an empty temp dir so file context from the project cannot leak in. */
function runIsolated(model, systemPrompt, input, timeout) {
  const cwd = mkdtempSync(join(tmpdir(), 'cv-gate-grader-'));
  try {
    return spawnSync('claude', isolatedArgs(model, systemPrompt), {
      input,
      encoding: 'utf-8',
      timeout,
      cwd,
      maxBuffer: 32 * 1024 * 1024,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Total prompt tokens, cached or not. input_tokens alone hides cached context. */
function contextTokens(usage = {}) {
  return (usage.input_tokens || 0)
    + (usage.cache_creation_input_tokens || 0)
    + (usage.cache_read_input_tokens || 0);
}

function servedModels(parsed) {
  const fromUsage = Object.keys(parsed.modelUsage || {});
  if (fromUsage.length > 0) return fromUsage;
  return parsed.model ? [parsed.model] : [];
}

function modelMatches(served, wanted) {
  return served.some(m => m === wanted || m.startsWith(`${wanted}-`) || m.startsWith(`${wanted}[`));
}

const PROBE_SYSTEM = 'Reply with the single word ISOLATED.';

/**
 * Isolation probe: same flags and working-dir setup as a grader call, with a
 * one-line system prompt. Passes only if the total context is small (no leaked
 * CLAUDE.md, tools or project files) and the configured model served it.
 */
export async function probeIsolation(config = {}) {
  const cfg = { ...loadConfig(), ...config };
  const model = cfg.model || cfg.truth_grader || 'claude-opus-5-5';
  const maxTokens = parseInt(cfg.isolation_max_context_tokens || '1500', 10);

  const result = runIsolated(model, PROBE_SYSTEM, 'Reply now.', 60000);

  if (result.error || result.status === null) {
    return { ok: false, error: `spawn failed: ${result.error?.message || 'timeout'}`, method: 'cli' };
  }
  if (result.status !== 0) {
    return { ok: false, error: result.stderr?.trim() || `exit ${result.status}`, method: 'cli' };
  }

  let parsed;
  try { parsed = JSON.parse(result.stdout); }
  catch { return { ok: false, error: 'Could not parse isolation probe output', method: 'cli', raw: result.stdout.slice(0, 200) }; }

  const tokens = contextTokens(parsed.usage);
  const served = servedModels(parsed);
  const tokenOk = tokens > 0 && tokens < maxTokens;
  const modelOk = modelMatches(served, model);

  return {
    ok: tokenOk && modelOk,
    error: !tokenOk ? `context ${tokens} tokens (limit ${maxTokens}) — grader is not isolated`
      : !modelOk ? `served model [${served.join(', ')}] is not the configured ${model}` : undefined,
    contextTokens: tokens,
    limit: maxTokens,
    model: served.join(', '),
    requestedModel: model,
    method: 'cli',
  };
}

/**
 * Run a grader call with the rubric as the only system prompt.
 */
export async function gradeCall({ systemPrompt, userMessages, model, schema, timeout = 120000 }) {
  const userContent = userMessages.map(m =>
    typeof m === 'string' ? m : (m.content || m.text || '')
  ).join('\n\n');

  const result = runIsolated(model, systemPrompt, userContent, timeout);

  if (result.error || result.status === null) {
    throw new Error(`spawn failed: ${result.error?.message || 'timeout'}`);
  }
  if (result.status !== 0) {
    throw new Error(`claude exited ${result.status}: ${result.stderr?.trim()}`);
  }

  let parsed;
  try { parsed = JSON.parse(result.stdout); }
  catch { throw new Error(`grader output was not JSON (first 200 chars: ${result.stdout.slice(0, 200)})`); }
  if (parsed.is_error) throw new Error(`grader returned an error: ${parsed.result || parsed.subtype}`);

  const served = servedModels(parsed);
  if (!modelMatches(served, model)) {
    throw new Error(`served model [${served.join(', ')}] is not the configured ${model}`);
  }

  return {
    result: extractJSON(parsed.result || '', schema),
    inputTokens: contextTokens(parsed.usage),
    outputTokens: parsed.usage?.output_tokens || 0,
    model: served.join(', '),
    method: 'cli',
    raw: parsed.result,
  };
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
