#!/usr/bin/env node
/**
 * pdf-read.mjs — PDF text extraction and HTML comparison for cv-gate
 *
 * Exports:
 *   extractPdfText(pdfPath)         → string
 *   comparePdfAndHtml(pdf, html)    → { match, issues }
 *   renderPdfPages(pdfPath, outDir) → string[] (PNG paths)
 */

import { existsSync, writeFileSync, mkdirSync, readdirSync } from 'fs';
import { join, dirname, basename } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawnSync } from 'child_process';

const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Extract text from PDF using pdfjs-dist (if available) or pdftotext.
 */
export async function extractPdfText(pdfPath) {
  if (!existsSync(pdfPath)) throw new Error(`PDF not found: ${pdfPath}`);

  // Try pdfjs-dist first (skill-local dependency)
  try {
    // The legacy build is the one pdfjs supports in Node
    const pdfjsPath = ['legacy/build/pdf.mjs', 'build/pdf.mjs']
      .map(f => join(SKILL_DIR, 'node_modules', 'pdfjs-dist', f))
      .find(existsSync);
    if (pdfjsPath) {
      return await extractWithPdfjs(pdfPath, pathToFileURL(pdfjsPath).href);
    }
  } catch {
    // Fall through
  }

  // Fallback: pdftotext CLI
  const result = spawnSync('pdftotext', ['-layout', pdfPath, '-'], { encoding: 'utf-8', timeout: 30000 });
  if (result.status === 0) return result.stdout;

  // Fallback: strings (least accurate)
  const strings = spawnSync('strings', [pdfPath], { encoding: 'utf-8', timeout: 10000 });
  if (strings.status === 0) return strings.stdout;

  throw new Error('No PDF text extraction method available. Install pdfjs-dist: npm install --prefix ' + SKILL_DIR);
}

async function extractWithPdfjs(pdfPath, pdfjsPath) {
  const { getDocument } = await import(pdfjsPath);
  const { readFileSync } = await import('fs');
  const data = new Uint8Array(readFileSync(pdfPath));
  const pdf = await getDocument({ data }).promise;
  const texts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    // Keep line breaks so bullets and headings survive extraction
    let pageText = '';
    for (const item of content.items) {
      pageText += item.str;
      pageText += item.hasEOL ? '\n' : (item.str && !/\s$/.test(item.str) ? ' ' : '');
    }
    texts.push(pageText);
  }
  return texts.join('\n');
}

/**
 * Compare PDF extracted text against HTML text to verify they match.
 */
export function comparePdfAndHtml(pdfText, htmlText) {
  const issues = [];

  // Normalize both texts for comparison
  const normalize = text => text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const pdfNorm = normalize(pdfText);
  const htmlNorm = normalize(htmlText);

  // Check key structural elements appear in PDF
  const keyPhrases = extractKeyPhrases(htmlText);
  for (const phrase of keyPhrases) {
    const phraseNorm = normalize(phrase);
    if (phraseNorm.length < 5) continue;
    if (!pdfNorm.includes(phraseNorm)) {
      issues.push({ type: 'missing-phrase', phrase, evidence: `Not found in PDF: "${phrase}"` });
    }
  }

  // Check page count (via PDF page markers in pdftext)
  const pageCount = (pdfText.match(/\f/g) || []).length + 1;
  if (pageCount > 2) {
    issues.push({ type: 'too-many-pages', pageCount });
  }

  return {
    match: issues.filter(i => i.type === 'missing-phrase').length === 0,
    pageCount,
    issues,
  };
}

function extractKeyPhrases(htmlText) {
  // Extract names, employers, dates, and titles
  const phrases = [];

  // Names (first line, all caps or Title Case)
  const firstLine = htmlText.split('\n').find(l => l.trim().length > 2);
  if (firstLine) phrases.push(firstLine.trim().slice(0, 50));

  // Employers from "### Employer" headings
  for (const m of htmlText.matchAll(/###\s+([^—\n]+)/g)) phrases.push(m[1].trim());

  // Dates
  for (const m of htmlText.matchAll(/\b(20\d\d)\b/g)) phrases.push(m[1]);

  return phrases.filter(p => p.length > 2);
}

/**
 * Render PDF pages as PNGs (requires poppler's pdftoppm or Ghostscript).
 */
export function renderPdfPages(pdfPath, outDir) {
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const prefix = join(outDir, 'page');

  const result = spawnSync(
    'pdftoppm',
    ['-png', '-r', '150', pdfPath, prefix],
    { encoding: 'utf-8', timeout: 30000 }
  );

  if (result.status === 0) {
    // Find generated PNG files
    return readdirSync(outDir)
      .filter(f => f.startsWith('page-') && f.endsWith('.png'))
      .sort()
      .map(f => join(outDir, f));
  }

  // Fallback: Ghostscript
  const gs = spawnSync(
    'gs',
    ['-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m', '-r150', `-sOutputFile=${prefix}-%02d.png`, pdfPath],
    { encoding: 'utf-8', timeout: 30000 }
  );

  if (gs.status === 0) {
    return readdirSync(outDir).filter(f => f.endsWith('.png')).sort().map(f => join(outDir, f));
  }

  return []; // PNG rendering not available
}
