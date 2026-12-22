import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizePhoneNumber } from './audio.mjs';
import { contextError } from './call-profile.mjs';
import { modelChat } from './model.mjs';

const execFileAsync = promisify(execFile);
const rootDir = fileURLToPath(new URL('.', import.meta.url));

const OWN_CALLBACK_NUMBERS = new Set(['+13135550100']);
const TOLL_FREE_PREFIXES = new Set(['800', '888', '877', '866', '855', '844', '833']);

const UI_CHROME_LINE_RE = /^(?:r\/[a-z0-9_]+|u\/[a-z0-9_-]+(?:\s*[•·]\s*\d+[smhdwy])?|\d{1,2}:\d{2}(?:\s?[AP]M)?|(?:LTE|5G\+?|4G|Wi-?Fi|\d{1,3}%)|[.\s]*(?:5G\+?|LTE|4G)|missed call\b.*|.*availability[_ ]settings.*|.*didn'?t ring because.*|google voice|calls|messages|voicemail|search(?: calls| messages)?|archive|block(?:\/report)?|spam|unread|Join|Joined|Share|Save|Hide|Report|Reply|Vote|Upvote|Downvote|Best|Top|New|Controversial|Old|Q&A|Comments?|Add a comment|Be the first to comment|AutoModerator|MOD|OP|\d+(?:\.\d+)?[kKmM]?|\d+\s+comments?|[•·|<>«»↑↓]+|Posted by.*)$/i;
const URL_RE = /(?:https?:\/\/|ftp:\/\/|www\.)\S+|(?:^|[\s(])(?:[a-z\d-]+\.)+(?:com|org|net|io|co|gov|edu|info|biz|xyz|uk|us|ca|app|online|site|link)(?:\/\S*)?/gi;

export function stripUrls(text) {
  return String(text || '')
    .replace(URL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isRedditText(text) {
  const s = String(text || '');
  return /\br\/scamnumbers\b/i.test(s) ||
    /(?:^|\s)r\/[a-z0-9_]{2,}/i.test(s) ||
    /(?:^|\s)u\/[a-z0-9_-]{2,}/i.test(s) ||
    /\b(?:add a comment|best comments|posted by u\/|automoderator|reddit)\b/i.test(s);
}

export function stripRedditChrome(text) {
  return String(text || '')
    .replace(/\br\/[a-z0-9_]+\b/gi, ' ')
    .replace(/\bu\/[a-z0-9_-]+\b/gi, ' ')
    .replace(/\bcertified\s+epic\b/gi, ' ')
    .replace(/\btop\s+\d+(?:\.\d+)?%\s+poster\b/gi, ' ')
    .replace(/\b\d[\d,]*\s*(?:points?|karma)\b/gi, ' ')
    .replace(/\b\d[\d,]*\s+comments?\b/gi, ' ')
    .replace(/\bautomoderator\b/gi, ' ')
    .replace(/\b[a-z\d](?:[a-z\d-]*\.){2,}[a-z]{2,}\b/gi, ' ')
    .replace(/\b\d+\s*[smhdwy](?:\s+ago)?\b/gi, ' ')
    .replace(/[\u2022\u00b7|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-\u2013\u2014:;,]+|[\s\-\u2013\u2014:;,]+$/g, '')
    .trim();
}

function formatDisplayPhone(e164) {
  const m = String(e164 || '').match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  if (m) return `(${m[1]}) ${m[2]}-${m[3]}`;
  return e164;
}

export function extractPhoneCandidates(lines) {
  const list = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
  const seen = new Map();

  // Patterns from most explicit to bare 10/11 digits
  const patterns = [
    /(?:\+?1[\s.\-\u2010-\u2015]*)?\(([2-9]\d{2})\)[\s.\-\u2010-\u2015]*(\d{3})[\s.\-\u2010-\u2015]*(\d{4})\b/g,
    /(?:\+?1[\s.\-\u2010-\u2015]+)?([2-9]\d{2})[\s.\-\u2010-\u2015]+(\d{3})[\s.\-\u2010-\u2015]+(\d{4})\b/g,
    /\+[1-9]\d{1,3}[\s.\-]*\d(?:[\s.\-]*\d){6,12}/g,
    /\b1?([2-9]\d{2})(\d{3})(\d{4})\b/g
  ];

  list.forEach((line, lineIdx) => {
    const cleanLine = stripUrls(line);
    if (!cleanLine) return;
    // Skip currency amounts like $1,234,567.89
    const lineNoMoney = cleanLine.replace(/\$\s?[\d,.]+/g, ' ');

    for (let patIdx = 0; patIdx < patterns.length; patIdx++) {
      const re = new RegExp(patterns[patIdx].source, 'g');
      let m;
      while ((m = re.exec(lineNoMoney)) !== null) {
        const raw = m[0].trim();
        const normalized = normalizePhoneNumber(raw);
        if (!normalized || !/^\+[1-9]\d{7,14}$/.test(normalized)) continue;
        if (OWN_CALLBACK_NUMBERS.has(normalized)) continue;

        let score = 100 - Math.min(40, lineIdx * 2) - patIdx * 8;
        const npa = normalized.startsWith('+1') && normalized.length === 12 ? normalized.slice(2, 5) : '';
        if (TOLL_FREE_PREFIXES.has(npa)) score += 15;
        if (/^[\s(+]*1?[\s.(]*[2-9]\d{2}[\s).\-]+\d{3}[\s.\-]+\d{4}$/.test(raw)) score += 10;

        const prev = seen.get(normalized);
        if (!prev || score > prev.score) {
          seen.set(normalized, {
            phone: normalized,
            display: formatDisplayPhone(normalized),
            raw,
            score,
            lineIdx
          });
        }
      }
    }
  });

  return [...seen.values()].sort((a, b) => b.score - a.score || a.lineIdx - b.lineIdx);
}

function stripPhoneMatches(text) {
  return String(text || '')
    .replace(/(?:\+?1[\s.\-]*)?\(?[2-9]\d{2}\)?[\s.\-]*\d{3}[\s.\-]*\d{4}\b/g, ' ')
    .replace(/\+[1-9]\d{7,14}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|,;]+|[\s\-–—:|,;]+$/g, '')
    .trim();
}

function isSubstantiveLine(line) {
  const s = stripUrls(line).trim();
  if (!s || s.length < 3) return false;
  if (UI_CHROME_LINE_RE.test(s)) return false;
  // Filter lines that are solely punctuation/numbers/time
  if (/^[\d\s.:/%+\-–—()]+$/.test(s)) return false;
  // Filter Reddit timestamp/flair fragments like "• 3h ago" or "2h"
  if (/^[•·]?\s*\d+\s*[smhdwy](?:\s+ago)?$/i.test(s)) return false;
  return true;
}

export function extractTitleAndBody(lines) {
  const list = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
  const substantive = [];

  for (const rawLine of list) {
    // Bot comments are furniture, not case story: drop the whole line.
    if (/^\s*(?:u\/[a-z0-9_-]+\s*[\u2022\u00b7]\s*)?automoderator\b/i.test(String(rawLine || ''))) continue;
    const line = stripRedditChrome(stripUrls(rawLine)).replace(/^[.\s]*(?:5G\+?|LTE|4G)\b[\s.]*/i,'').trim();
    // Vision may merge several footer buttons into one line. Stop before comments.
    if (/^(?:add a comment|view all comments|top comments?|best comments?|share\s+(?:add a comment|\d+\s+comments?))\b/i.test(line)) break;
    if (!isSubstantiveLine(line)) continue;
    // Strip leading Reddit bullet/user prefix if inline
    const cleaned = line.replace(/^[•·]\s*/, '').trim();
    if (!cleaned) continue;
    // Stop before comment section footer chrome
    if (/^(?:add a comment|view all comments|top comments?|best comments?)$/i.test(cleaned)) break;
    substantive.push(cleaned);
  }

  if (!substantive.length) return { title: '', body: '' };

  // Prefer the first line that still has meaningful words after removing any phone number
  let titleIdx = 0;
  for (let i = 0; i < substantive.length; i++) {
    if (stripPhoneMatches(substantive[i]).length >= 3) {
      titleIdx = i;
      break;
    }
  }

  const rawTitle = substantive[titleIdx];
  const titleWithoutPhone = stripPhoneMatches(rawTitle);
  const title = (titleWithoutPhone.length >= 3 ? titleWithoutPhone : rawTitle).slice(0, 100);

  const bodyLines = substantive
    .slice(titleIdx + 1)
    .map(l => stripPhoneMatches(l))
    .filter(l => l.length >= 4);
  const body = bodyLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);

  return { title, body };
}

export async function generateDescriptionFromTitle(title, { request = fetch } = {}) {
  const cleanTitle = stripUrls(stripPhoneMatches(title)) || stripUrls(title);
  if (!cleanTitle) {
    return 'Reported call number; ask what company, message, or notice they are calling about.';
  }

  // Try the local persona model (Apple FM on Mac, Llama on Dan) briefly.
  try {
    const content = await modelChat([
      { role: 'system', content: 'Write a single short plain-text sentence (under 25 words, no URLs or links, no quotes, and do not use words like scam, scammer, fraud, or fake) describing the call notice or offer from this post title so an older caller knows what to ask about.' },
      { role: 'user', content: `Post title: ${cleanTitle}` }
    ], { temperature: 0.3, maxTokens: 70, request, timeoutMs: 8000 });
    const candidate = stripUrls(String(content || '').replace(/["`*_#]/g, '').trim()).slice(0, 500);
    if (candidate && candidate.length >= 8 && !contextError(candidate)) return candidate;
  } catch {
    // Fall back deterministically when the local model service is not running
  }

  // Deterministic description derived from title
  if (cleanTitle.split(/\s+/).length >= 4 && !contextError(cleanTitle)) {
    return cleanTitle.slice(0, 500);
  }
  const fallback = `${cleanTitle}; ask what this notice or claim is regarding and what they need.`.slice(0, 500);
  return contextError(fallback) ? 'Reported call number; ask what company or notice this is about.' : fallback;
}

export async function extractCaseFromOcr(ocrResult, { request = fetch, fmBaseUrl } = {}) {
  const lines = Array.isArray(ocrResult?.lines)
    ? ocrResult.lines
    : String(ocrResult?.text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const fullText = lines.join('\n');

  const phoneCandidates = extractPhoneCandidates(lines);
  const primaryPhone = phoneCandidates[0]?.phone || '';
  const fromReddit = isRedditText(fullText);

  const { title, body } = extractTitleAndBody(lines);
  // Phone-app screenshots (Google Voice etc., Dec 13, 2026): OCR chrome like
  // '.. 5G+' or 'Missed call ... availability_settings' is not case context.
  // With no real context, use Andrew's defaults instead of inventing a story.
  const chromeOnly = !fromReddit && (!title || title.length < 4 || /5G|availability|missed call|didn'?t ring/i.test(title) || /availability[_ ]settings|didn'?t ring/i.test(body));
  let label = chromeOnly ? 'Missed Call' : (title || (primaryPhone ? `Scam Number ${formatDisplayPhone(primaryPhone)}` : 'Scanned Case'));
  label = label.slice(0, 100);

  let reason = chromeOnly ? '"Hello there, I missed a call from this number, and was just returning a callback"' : body;
  let generatedDescription = false;
  if (!reason || contextError(reason)) {
    reason = await generateDescriptionFromTitle(label, { request, fmBaseUrl });
    generatedDescription = true;
  }

  return {
    phone: primaryPhone,
    phoneCandidates,
    label,
    reason,
    fromReddit,
    source: fromReddit ? 'reddit' : '',
    generatedDescription,
    rawLines: lines
  };
}

export async function runImageOcr(imagePath) {
  const helperPath = join(rootDir, 'ocr_helper');
  // ocr_helper is a macOS Vision binary; on Dan/Linux use tesseract.
  let hasHelper = false;
  if (process.platform !== 'darwin') {
    // Dan/Linux tesseract: dark-mode screenshots OCR poorly at native size
    // ("r/scamnumbers" -> "riscamnumbers"), so also OCR a 4x upscaled
    // grayscale-inverted copy and merge the lines (Dec 22 2026).
    const tess = process.env.TESSERACT_CLI || '/usr/bin/tesseract';
    const read = async (img) => (await execFileAsync(tess, [img, 'stdout', '--psm', '6'], { timeout: 25000, maxBuffer: 2 * 1024 * 1024 })).stdout
      .split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const lines = await read(imagePath);
    try {
      const { mkdtemp, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const dir = await mkdtemp(join(tmpdir(), 'scam-ocr-'));
      try {
        const big = join(dir, 'big.png');
        await execFileAsync(process.env.FFMPEG_CLI || '/usr/bin/ffmpeg',
          ['-y', '-v', 'error', '-i', imagePath, '-vf', 'scale=iw*4:ih*4:flags=lanczos,format=gray,negate', big],
          { timeout: 25000 });
        for (const line of await read(big)) if (!lines.includes(line)) lines.push(line);
      } finally { await rm(dir, { recursive: true, force: true }); }
    } catch {}
    return { lines, observations: [] };
  }
  try {
    await access(helperPath);
    hasHelper = true;
  } catch {}

  if (hasHelper) {
    const { stdout } = await execFileAsync(helperPath, [imagePath], { timeout: 25000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  // Fallback to tesseract CLI if ocr_helper binary is missing
  const { stdout } = await execFileAsync(process.env.TESSERACT_CLI || (process.platform === 'darwin' ? '/opt/homebrew/bin/tesseract' : '/usr/bin/tesseract'), [imagePath, 'stdout'], { timeout: 25000, maxBuffer: 2 * 1024 * 1024 });
  const lines = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return { lines, observations: [] };
}
