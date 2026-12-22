import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extractPhoneCandidates, extractTitleAndBody, generateDescriptionFromTitle, extractCaseFromOcr, isRedditText } from '../case-ocr.mjs';

test('extractPhoneCandidates finds and normalizes US and toll-free numbers while skipping callback number', () => {
  const lines = [
    'r/scamnumbers',
    'McAfee Geek Squad Renewal Scam',
    'Call (888) 555-0127 or 313-555-0100 for help',
    'Alt: 800.555.0199'
  ];
  const candidates = extractPhoneCandidates(lines);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].phone, '+18885550127');
  assert.equal(candidates[1].phone, '+18005550199');
  assert.equal(candidates.some(c => c.phone === '+13135550100'), false);
});

test('extractCaseFromOcr detects Reddit source and synthesizes description from title when body is absent', async () => {
  const ocrResult = {
    lines: [
      '9:41',
      '5G',
      'r/scamnumbers',
      'u/scamhunter • 2h',
      'Norton Antivirus Fake Renewal +1 (877) 555-0124',
      'Join',
      'Share',
      'Add a comment'
    ]
  };
  const extracted = await extractCaseFromOcr(ocrResult, {
    request: async () => { throw new Error('offline'); }
  });
  assert.equal(extracted.fromReddit, true);
  assert.equal(extracted.source, 'reddit');
  assert.equal(extracted.phone, '+18775550124');
  assert.equal(extracted.label, 'Norton Antivirus Fake Renewal');
  assert.equal(extracted.generatedDescription, true);
  assert.ok(extracted.reason.includes('Norton Antivirus'));
});

test('extractCaseFromOcr uses background AI description when available and strips URLs', async () => {
  const ocrResult = {
    lines: [
      'r/scamnumbers',
      'IRS Tax Warrant Scam 855-555-0123',
      'https://reddit.com/r/scamnumbers/123'
    ]
  };
  const extracted = await extractCaseFromOcr(ocrResult, {
    request: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'Caller claims there is an IRS tax warrant and demands immediate payment.' } }]
      })
    })
  });
  assert.equal(extracted.phone, '+18555550123');
  assert.equal(extracted.label, 'IRS Tax Warrant Scam');
  assert.equal(extracted.reason, 'Caller claims there is an IRS tax warrant and demands immediate payment.');
  assert.equal(extracted.generatedDescription, true);
});

test('extractTitleAndBody keeps description when present in screenshot', () => {
  const { title, body } = extractTitleAndBody([
    'r/scamnumbers',
    'u/testuser • 15m',
    'PayPal Invoice Scam 888-555-0126',
    'They say I was billed $650 for Bitcoin on PayPal and tell me to call this number.',
    'Share'
  ]);
  assert.equal(title, 'PayPal Invoice Scam');
  assert.equal(body, 'They say I was billed $650 for Bitcoin on PayPal and tell me to call this number.');
});

test('merged Reddit footer and following comments are not used as a description', () => {
  assert.deepEqual(extractTitleAndBody([
    'r/scamnumbers', 'Geek Squad Renewal Scam 888-555-0192',
    'Share   Add a comment', 'Someone in the comments says something unrelated'
  ]), { title: 'Geek Squad Renewal Scam', body: '' });
});

test('mobile OCR UI hides manual text fields on mobile and exposes file picker', async () => {
  const html = await readFile(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
  const css = await readFile(fileURLToPath(new URL('../public/style.css', import.meta.url)), 'utf8');
  assert.ok(html.includes('id="case-image-input"'));
  assert.ok(html.includes('id="pick-case-image"'));
  assert.ok(html.includes('class="case-manual-fields"'));
  assert.ok(css.includes('.case-manual-fields{display:none!important}'));
  assert.ok(css.includes('.mobile-ocr-entry{display:block'));
});

test('POST /api/cases/ocr extracts phone, Reddit source, and title-based description from an uploaded image', async () => {
  const { execFileSync, spawn } = await import('node:child_process');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'scam-ocr-http-'));
  const imgPath = join(dir, 'reddit-shot.png');
  execFileSync('python3', ['-c', `
from PIL import Image, ImageDraw, ImageFont
img = Image.new('RGB', (900, 420), (24, 24, 27))
d = ImageDraw.Draw(img)
font = ImageFont.load_default()
for candidate in ('/System/Library/Fonts/Helvetica.ttc', '/usr/share/fonts/adwaita-sans-fonts/AdwaitaSans-Regular.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf'):
    try:
        font = ImageFont.truetype(candidate, 32); break
    except Exception:
        pass
d.text((40, 40), 'r/scamnumbers', fill=(255, 120, 60), font=font)
d.text((40, 110), 'Geek Squad Renewal Scam 888-555-0192', fill=(245, 245, 245), font=font)
d.text((40, 200), 'Share   Add a comment', fill=(160, 160, 160), font=font)
img.save(${JSON.stringify(imgPath)})
`]);
  const b64 = (await readFile(imgPath)).toString('base64');
  const child = spawn(process.execPath, ['--import', resolve('tests/mock-fetch.mjs'), 'server.mjs'], {
    env: {
      ...process.env,
      PORT: '18891',
      WEBHOOK_PORT: '18892',
      DASHBOARD_USER: 'operator',
      DASHBOARD_PASSWORD: 'ocr-test-password',
      DATA_DIR: dir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch('http://127.0.0.1:18891/');
        if (r.ok) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'Test server must start');
    const login = await fetch('http://127.0.0.1:18891/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'operator', password: 'ocr-test-password' })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const res = await fetch('http://127.0.0.1:18891/api/cases/ocr', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ image: `data:image/png;base64,${b64}`, filename: 'reddit-shot.png' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.phone, '+18885550192');
    assert.equal(data.fromReddit, true);
    assert.ok(data.label.includes('Geek Squad'));
    assert.ok(data.reason.length > 10);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), new Promise(r => setTimeout(r, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractTitleAndBody strips merged Reddit header furniture and branding', () => {
  const { title, body } = extractTitleAndBody([
    'u/WISDOM1942 \u00b7 10m \u00b7 i.r.d.it \u00b7 Certified Epic Top 1% Poster Property purchase losers STILL cold calling seniors about (877) 555-0125 medical alert devices',
    'They said a doorbell camera was shipped and I owe a fee',
    'AutoModerator \u00b7 pinned comment',
    '87 comments'
  ]);
  assert.match(title, /Property purchase losers/);
  assert.match(body, /doorbell camera/);
  assert.doesNotMatch(title + ' ' + body, /ScamNumbers|Certified|Top 1%|WISDOM|AutoModerator|\bcomments\b/i);
});
test('Google Voice screenshot chrome defaults to Missed Call opener (Dec 13, 2026)', async () => {
  const extracted = await extractCaseFromOcr({lines:['.. 5G+','+1 404-555-0102',"Missed call Wed 11:49 AM This call didn't ring because of your availability_settings"]},{request:async()=>{throw new Error('offline')}});
  assert.equal(extracted.phone,'+14045550102');
  assert.equal(extracted.label,'Missed Call');
  assert.equal(extracted.reason,'"Hello there, I missed a call from this number, and was just returning a callback"');
});
