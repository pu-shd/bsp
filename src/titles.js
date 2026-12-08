/**
 * Find a human title for a document from its content.
 *
 *   .pptx  first slide's title placeholder, else its largest text
 *   .docx  Title / Heading 1 paragraph, else document properties, else first line
 *   .pdf   largest text on the first page (via poppler's pdftotext), else
 *          the PDF's Title metadata, else its first line of text
 *   .html  <title>, else the first <h1>
 *   .txt   first line
 *   .doc   first line, via macOS textutil when available
 *
 * Every extractor fails soft: when nothing usable is found the caller falls
 * back to the file name without its extension. Results carry their source so
 * a report can show how each name was chosen.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { readZipEntries } = require('./unzip');

const MAX_TITLE = 255; // Drupal's name field limit
const MAX_LINE_TITLE = 150; // A "first line" longer than this is body text
const TOOL_TIMEOUT_MS = 30000;

// Titles that tools fill in by default and that say nothing about the content
const JUNK_TITLES = [
  /^(microsoft )?(powerpoint|word) presentation$/i,
  /^presentation\s*\d*$/i,
  /^document\s*\d*$/i,
  /^slide\s*\d+$/i,
  /^untitled\b/i,
  /^title$/i,
  /^microsoft (word|powerpoint|excel) - /i,
  /\.(docx?|pptx?|xlsx?|pdf|txt|rtf|html?|tex|dvi)$/i,
  /^(click to )?add title$/i,
  /^(https?:\/\/|www\.)\S+$/i,
  /^(received|from|to|date|subject|message-id):\s/i,
  /^page \d+( of \d+)?$/i,
  /^(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{4}$/i,
  /^DOT HS \d/i,
  /^\d+\.\s*report no\b/i,
  /\bword count\b/i
];

// A line ending in one of these continues on the next line
const CONTINUES = /\b(a|an|and|at|by|for|from|in|of|on|or|the|to|with|&)$/i;

// Page 1 boilerplate that means the real title is on page 2
const COVER_SHEETS = [/From the holdings of the Department of Special Collections/i];

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Plain text of a markup fragment. Strips tags until none are left, so nested
 * input like "<scr<x>ipt>" cannot leave a tag behind, then drops stray brackets.
 */
function stripTags(markup) {
  let text = String(markup);
  let previous;
  do {
    previous = text;
    text = text.replace(/<[^<>]*>/g, ' ');
  } while (text !== previous);
  return text.replace(/[<>]/g, ' ');
}

function safeCodePoint(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/**
 * Collapse whitespace, trim stray punctuation, cap at Drupal's limit.
 * Returns '' when what is left is not a usable title.
 */
function cleanTitle(raw) {
  if (typeof raw !== 'string') return '';
  let title = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f­​﻿]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s\-–—:|•·,;]+|[\s\-–—:|•·,;]+$/g, '')
    .trim();

  if (title.length > MAX_TITLE) {
    const cut = title.slice(0, MAX_TITLE - 1);
    const space = cut.lastIndexOf(' ');
    title = `${space > MAX_TITLE * 0.6 ? cut.slice(0, space) : cut}…`;
  }

  return isUsableTitle(title) ? title : '';
}

function letterCount(text) {
  return (String(text).match(/\p{L}/gu) || []).length;
}

function isUsableTitle(title) {
  const letters = letterCount(title);
  if (letters < 3) return false;
  // A lone word ("Confidential", "Invitation") says less than the file name
  if (!/\s/.test(title)) return false;
  // Letter-spaced text ("A M E R I C A N") that could not be rejoined
  const tokens = title.split(' ');
  if (tokens.length >= 6 && tokens.filter(token => token.length === 1).length / tokens.length > 0.5) return false;
  return !JUNK_TITLES.some(pattern => pattern.test(title));
}

/**
 * True when text reads like a sentence of body copy rather than a heading.
 */
function looksLikeBodyText(title) {
  if (/^\p{Ll}/u.test(title)) return true;
  const words = title.split(' ');
  const lowercase = words.filter(word => /^\p{Ll}/u.test(word)).length;
  return words.length >= 10 && lowercase / words.length > 0.5
    && (/[.!?] \p{Lu}/u.test(title) || /[.,;]$/.test(title) || title.length > 100);
}

/**
 * Undo pdftotext's split of letter-spaced small caps:
 * "I NTERNATIONAL T ASK F ORCE" -> "INTERNATIONAL TASK FORCE".
 */
function joinSmallCaps(text) {
  const pattern = /(^|[\s(\-])(\p{Lu}) (\p{Lu}{2,})(?=$|[\s),\-])/gu;
  const hits = (text.match(pattern) || []).length;
  return hits >= 2 ? text.replace(pattern, '$1$2$3').replace(/ -(\p{Lu})/gu, '-$1') : text;
}

/**
 * First line that reads like a title: has letters, is not a bare number, and
 * is short enough not to be a paragraph.
 */
function firstMeaningfulLine(text) {
  const lines = String(text).split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => letterCount(line) >= 2 || /\d/.test(line));
  for (let i = 0; i < lines.length; i++) {
    let candidate = lines[i];
    // "CITY OF THE" / "FUTURE": a title broken across lines
    for (let j = i + 1; j < Math.min(lines.length, i + 4) && CONTINUES.test(candidate); j++) {
      candidate = `${candidate} ${lines[j]}`;
    }
    const title = cleanTitle(joinSmallCaps(candidate));
    if (title && title.length <= MAX_LINE_TITLE && !looksLikeBodyText(title)) return title;
  }
  return '';
}

function readXml(entries, name) {
  const read = entries.get(name);
  return read ? read().toString('utf8') : null;
}

function coreTitle(entries) {
  const core = readXml(entries, 'docProps/core.xml');
  const match = core && core.match(/<dc:title>([\s\S]*?)<\/dc:title>/);
  return match ? cleanTitle(decodeEntities(match[1])) : '';
}

// --- PowerPoint ---

function firstSlidePath(entries) {
  const presentation = readXml(entries, 'ppt/presentation.xml');
  const rels = readXml(entries, 'ppt/_rels/presentation.xml.rels');
  if (presentation && rels) {
    const firstId = (presentation.match(/<p:sldId\b[^>]*\br:id="([^"]+)"/) || [])[1];
    if (firstId) {
      const rel = rels.match(new RegExp(`<Relationship\\b[^>]*\\bId="${firstId}"[^>]*>`));
      const target = rel && (rel[0].match(/\bTarget="([^"]+)"/) || [])[1];
      if (target) {
        const resolved = target.startsWith('/') ? target.slice(1) : path.posix.normalize(`ppt/${target}`);
        if (entries.has(resolved)) return resolved;
      }
    }
  }
  return entries.has('ppt/slides/slide1.xml') ? 'ppt/slides/slide1.xml' : null;
}

/**
 * Paragraphs of one shape, each with its text and largest run size.
 */
function shapeParagraphs(shapeXml) {
  return (shapeXml.match(/<a:p>[\s\S]*?<\/a:p>|<a:p\s[\s\S]*?<\/a:p>/g) || []).map(paragraph => {
    const text = decodeEntities(
      paragraph
        .replace(/<a:br\b[^>]*\/>|<a:br\b[^>]*>[\s\S]*?<\/a:br>/g, '<a:t> </a:t>')
        .match(/<a:t>[\s\S]*?<\/a:t>/g)?.map(run => run.slice(5, -6)).join('') || ''
    );
    const sizes = (paragraph.match(/<a:(?:rPr|endParaRPr|defRPr)\b[^>]*\bsz="(\d+)"/g) || [])
      .map(attr => parseInt(attr.match(/sz="(\d+)"/)[1], 10));
    return { text, size: sizes.length > 0 ? Math.max(...sizes) : 0 };
  });
}

function titleFromSlide(slideXml) {
  const shapes = slideXml.match(/<p:sp>[\s\S]*?<\/p:sp>|<p:sp\s[\s\S]*?<\/p:sp>/g) || [];

  // A title placeholder is the author's own statement of the title
  for (const shape of shapes) {
    if (/<p:ph\b[^>]*\btype="(ctrTitle|title)"/.test(shape)) {
      const title = cleanTitle(shapeParagraphs(shape).map(p => p.text).join(' '));
      if (title) return { title, source: 'first slide title' };
    }
  }

  // Otherwise the largest text on the slide
  const paragraphs = shapes.flatMap((shape, index) =>
    shapeParagraphs(shape).map(p => ({ ...p, shape: index })));
  const sized = paragraphs.filter(p => cleanTitle(p.text) && p.size > 0);
  if (sized.length === 0) {
    const fallback = paragraphs.map(p => cleanTitle(p.text)).find(Boolean);
    return fallback && fallback.length <= MAX_LINE_TITLE ? { title: fallback, source: 'first slide text' } : null;
  }

  const largest = Math.max(...sized.map(p => p.size));
  const first = sized.find(p => p.size >= largest * 0.85);
  const title = cleanTitle(sized
    .filter(p => p.shape === first.shape && p.size >= largest * 0.85)
    .map(p => p.text)
    .join(' '));
  return title ? { title, source: 'first slide largest text' } : null;
}

function titleFromPptx(buffer) {
  const entries = readZipEntries(buffer);
  const slidePath = firstSlidePath(entries);
  const fromSlide = slidePath ? titleFromSlide(readXml(entries, slidePath)) : null;
  if (fromSlide) return fromSlide;
  const core = coreTitle(entries);
  return core ? { title: core, source: 'document properties' } : null;
}

// --- Word ---

function titleFromDocx(buffer) {
  const entries = readZipEntries(buffer);
  const documentXml = readXml(entries, 'word/document.xml') || '';
  const paragraphs = (documentXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || []).map(paragraph => ({
    style: (paragraph.match(/<w:pStyle\b[^>]*\bw:val="([^"]+)"/) || [])[1] || '',
    text: decodeEntities((paragraph.match(/<w:t\b[^>]*>[\s\S]*?<\/w:t>/g) || [])
      // Inner text of each run; XML escapes "<", so any bracket left is junk
      .map(run => run.replace(/^<w:t\b[^>]*>/, '').replace(/<\/w:t>$/, '').replace(/[<>]/g, '')).join(''))
  }));

  for (const style of [/^Title$/i, /^Heading ?1$/i]) {
    const match = paragraphs.find(p => style.test(p.style) && cleanTitle(p.text));
    if (match) return { title: cleanTitle(match.text), source: style.source.includes('Title') ? 'Title paragraph' : 'Heading 1' };
  }

  const core = coreTitle(entries);
  if (core) return { title: core, source: 'document properties' };

  const line = firstMeaningfulLine(paragraphs.map(p => p.text).join('\n'));
  return line ? { title: line, source: 'first line' } : null;
}

// --- PDF ---

function run(command, args, runner) {
  return new Promise((resolve, reject) => {
    runner(command, args, { timeout: TOOL_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/**
 * Lines of one page from `pdftotext -bbox-layout`, with their heights.
 */
function parseBboxLines(xhtml) {
  return (xhtml.match(/<line\b[^>]*>[\s\S]*?<\/line>/g) || []).map(line => {
    const attr = name => parseFloat((line.match(new RegExp(`\\b${name}="([\\d.]+)"`)) || [])[1]);
    const words = (line.match(/<word\b[^>]*>[\s\S]*?<\/word>/g) || [])
      .map(word => decodeEntities(stripTags(word)).trim());
    return { text: words.join(' '), yMin: attr('yMin'), yMax: attr('yMax'), height: attr('yMax') - attr('yMin') };
  }).filter(line => line.text.trim() && Number.isFinite(line.height));
}

/**
 * Title from one page's lines: the run of lines in the largest type, when that
 * type clearly stands out from the body text.
 */
function titleFromPdfLines(lines) {
  let candidates = lines.filter(line => cleanTitle(line.text));
  if (candidates.length === 0) return '';

  // The largest type must stand out: it may cover at most half of the
  // page's lines (all of them, not just candidates), else it is body text.
  // Lines with under three letters (watermark letters, page numbers) do not count
  const wordy = lines.filter(line => letterCount(line.text) >= 3);
  const largest = Math.max(...candidates.map(line => line.height));
  const inLargest = wordy.filter(line => line.height >= largest * 0.9).length;
  if (wordy.length > 1 && inLargest > wordy.length / 2) return '';

  candidates = candidates.filter(line => letterCount(line.text) >= 3);
  const startIndex = candidates.findIndex(line => line.height >= largest * 0.9);
  const picked = [candidates[startIndex]];
  for (let i = startIndex + 1; i < candidates.length; i++) {
    const line = candidates[i];
    const previous = picked[picked.length - 1];
    const closeBelow = line.yMin - previous.yMax < previous.height * 1.5 && line.yMin >= previous.yMin;
    if (line.height >= largest * 0.9 && closeBelow) picked.push(line);
    else break;
  }
  const title = cleanTitle(joinSmallCaps(picked.map(line => line.text).join(' ')));
  return title && !looksLikeBodyText(title) ? title : '';
}

async function titleFromPdf(file, runner) {
  for (const page of [1, 2]) {
    let xhtml;
    try {
      xhtml = await run('pdftotext', ['-f', String(page), '-l', String(page), '-bbox-layout', '-q', file, '-'], runner);
    } catch (error) {
      if (error.code === 'ENOENT') throw Object.assign(new Error('pdftotext not installed'), { code: 'ENOENT' });
      break;
    }
    const lines = parseBboxLines(xhtml);
    const pageText = lines.map(line => line.text).join('\n');
    if (page === 1 && COVER_SHEETS.some(pattern => pattern.test(pageText))) continue;

    const largest = titleFromPdfLines(lines);
    if (largest) return { title: largest, source: page === 1 ? 'first page largest text' : 'second page largest text' };

    try {
      const info = await run('pdfinfo', ['-q', file], runner);
      const meta = cleanTitle((info.match(/^Title:\s*(.*)$/m) || [])[1] || '');
      if (meta) return { title: meta, source: 'PDF metadata' };
    } catch {
      // No metadata is fine
    }

    const line = firstMeaningfulLine(pageText);
    if (line) return { title: line, source: page === 1 ? 'first line' : 'second page first line' };
    break;
  }

  return null;
}

// --- HTML, text, legacy Word ---

function titleFromHtml(buffer) {
  const html = buffer.toString('utf8');
  const strip = text => cleanTitle(decodeEntities(stripTags(text)));
  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleTag && strip(titleTag[1]);
  if (title) return { title, source: 'HTML title' };
  const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const h1 = heading && strip(heading[1]);
  return h1 ? { title: h1, source: 'HTML heading' } : null;
}

function titleFromText(buffer) {
  const line = firstMeaningfulLine(buffer.toString('utf8'));
  return line ? { title: line, source: 'first line' } : null;
}

async function titleFromDoc(file, runner) {
  try {
    const text = await run('textutil', ['-convert', 'txt', '-stdout', file], runner);
    const line = firstMeaningfulLine(text);
    return line ? { title: line, source: 'first line' } : null;
  } catch {
    return null; // textutil is macOS-only
  }
}

/**
 * The file name without its extension: the fallback name.
 */
function fileNameTitle(file) {
  const base = path.basename(file);
  const ext = path.extname(base);
  return (ext ? base.slice(0, -ext.length) : base).trim() || base;
}

/**
 * @param {string} file - Absolute path
 * @param {Object} [options]
 * @param {Function} [options.execFile] - child_process.execFile, injectable for tests
 * @returns {Promise<{title: string, source: string, warning?: string}>}
 */
async function extractTitle(file, { execFile: runner = execFile } = {}) {
  const ext = path.extname(file).slice(1).toLowerCase();
  let found = null;
  let warning;

  try {
    switch (ext) {
      case 'pptx':
      case 'ppsx':
        found = titleFromPptx(fs.readFileSync(file));
        break;
      case 'docx':
        found = titleFromDocx(fs.readFileSync(file));
        break;
      case 'pdf':
        found = await titleFromPdf(file, runner);
        break;
      case 'html':
      case 'htm':
        found = titleFromHtml(fs.readFileSync(file));
        break;
      case 'txt':
        found = titleFromText(fs.readFileSync(file));
        break;
      case 'doc':
        found = await titleFromDoc(file, runner);
        break;
      default:
        break;
    }
  } catch (error) {
    warning = error.code === 'ENOENT'
      ? 'install poppler (brew install poppler) to read PDF titles'
      : `could not read title: ${error.message}`;
  }

  if (found && found.title) return found;
  return { title: fileNameTitle(file), source: 'file name', ...(warning ? { warning } : {}) };
}

module.exports = {
  extractTitle,
  cleanTitle,
  fileNameTitle,
  firstMeaningfulLine,
  titleFromSlide,
  titleFromPptx,
  titleFromDocx,
  titleFromHtml,
  parseBboxLines,
  titleFromPdfLines,
  looksLikeBodyText,
  joinSmallCaps,
  stripTags,
  decodeEntities
};
