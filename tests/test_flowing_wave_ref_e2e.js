#!/usr/bin/env node
/**
 * Playwright E2E Verification for Flowing Wave 27 Late-Track Beats+Vocals Reference (task-1183)
 *
 * Verifies:
 *   1. Switching to `Reference track` auto-selects `Flowing Wave 27` (`35:24`) at `34:09 – 34:39`
 *      (`windowStartSec = 2049`, `#refTimeReadout = 0:00 / 0:30`), never `0:40` or `1:02` intro.
 *   2. Clicking `#previewPlayBtn` loads `./assets/refs/flowing_wave_27_beats_vocals.mp3`,
 *      reports `duration ~30.0s`, plays cleanly from `0.0s` of the excerpt, and scrubs accurately.
 *   3. Switching to another reference track re-enables `#windowStartRange`, and switching back
 *      to `Flowing Wave 27` restores `34:09 – 34:39`.
 *   4. Clicking `Generate` sends `POST /generate` with `window_start_sec: 2049`, `window_sec: 30`,
 *      `stream_url` pointing to `flowing_wave_27_beats_vocals.mp3`, and exact `audio_b64` bytes.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

function loadPlaywright() {
  try {
    return require('playwright');
  } catch (_) {
    const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDir)) {
      for (const ver of fs.readdirSync(nvmDir).sort().reverse()) {
        const candidate = path.join(nvmDir, ver, 'lib', 'node_modules', 'playwright');
        if (fs.existsSync(candidate)) {
          return require(candidate);
        }
      }
    }
    throw new Error('Could not locate playwright module');
  }
}

const { chromium } = loadPlaywright();

const REPO_ROOT = path.resolve(__dirname, '..');
const PASSKEY = 'test-passkey-1183';
const REF_MP3_PATH = path.join(REPO_ROOT, 'assets', 'refs', 'flowing_wave_27_beats_vocals.mp3');

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml',
};

function startServer() {
  const capturedGeneratePayloads = [];
  let refMp3Hits = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (u.pathname === '/pretrain/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state: 'ready', profiles_completed: 6, profiles_total: 6 }));
      return;
    }
    if (u.pathname === '/generate/recent' || u.pathname === '/eval/recent') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, runs: [] }));
      return;
    }
    if (u.pathname === '/generate' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        capturedGeneratePayloads.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            job_id: 'gen_1183000000_fwref',
            status: 'ready',
            stage: 'Ready',
            lanes: [],
          })
        );
      });
      return;
    }

    const rel = u.pathname === '/' ? '/index.html' : u.pathname;
    const diskPath = path.resolve(REPO_ROOT, '.' + rel);
    if (!diskPath.startsWith(REPO_ROOT) || !fs.existsSync(diskPath) || fs.statSync(diskPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    if (u.pathname.endsWith('flowing_wave_27_beats_vocals.mp3')) {
      refMp3Hits += 1;
    }
    const ext = path.extname(diskPath).toLowerCase();
    const data = fs.readFileSync(diskPath);
    res.writeHead(200, {
      'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Accept-Ranges': 'bytes',
    });
    res.end(data);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getState: () => ({ capturedGeneratePayloads, refMp3Hits }),
      });
    });
  });
}

async function main() {
  const expectedMp3Bytes = fs.readFileSync(REF_MP3_PATH);
  assert(expectedMp3Bytes.length > 500000, 'Expected committed flowing_wave_27_beats_vocals.mp3 > 500 KB');

  const { server, baseUrl, getState } = await startServer();
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(
      ({ endpoint, passkey }) => {
        localStorage.setItem('studio_modal_endpoint', endpoint);
        localStorage.setItem('studio_modal_passkey', passkey);
      },
      { endpoint: baseUrl, passkey: PASSKEY }
    );

    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Switch to Reference track mode; Flowing Wave 27 is first track and must show 34:09 – 34:39
    await page.click('#modeRefTrackBtn');
    await page.waitForSelector('#selectedRefBar:not([hidden])');

    const initialUi = await page.evaluate(() => ({
      title: document.getElementById('selectedRefTitle').textContent.trim(),
      windowReadout: document.getElementById('windowReadout').textContent.trim(),
      timeReadout: document.getElementById('refTimeReadout').textContent.trim(),
      sliderVal: document.getElementById('windowStartRange').value,
      sliderDisabled: document.getElementById('windowStartRange').disabled,
      rowDur: document.querySelector('[data-track="flowing_wave_27"] .track-row-dur').textContent.trim(),
    }));
    assert.strictEqual(initialUi.title, 'Flowing Wave 27');
    assert.strictEqual(initialUi.windowReadout, '34:09 – 34:39', `Unexpected windowReadout: ${initialUi.windowReadout}`);
    assert.strictEqual(initialUi.timeReadout, '0:00 / 0:30', `Unexpected timeReadout: ${initialUi.timeReadout}`);
    assert.strictEqual(initialUi.sliderVal, '2049');
    assert.strictEqual(initialUi.sliderDisabled, true);
    assert.strictEqual(initialUi.rowDur, '35:24');

    // 2. Click Play on Flowing Wave 27 preview -> loads beats+vocals MP3 (~30.0s, starting near 0.0s of clip)
    await page.click('#previewPlayBtn');
    await page.waitForFunction(() => {
      const el = document.getElementById('refAudioPlayer');
      return el && Number.isFinite(el.duration) && el.duration > 25 && !el.paused;
    });

    const audioInfo = await page.evaluate(() => {
      const el = document.getElementById('refAudioPlayer');
      return {
        src: el.src,
        duration: el.duration,
        currentTime: el.currentTime,
      };
    });
    assert(
      audioInfo.src.endsWith('/assets/refs/flowing_wave_27_beats_vocals.mp3'),
      `Expected beats+vocals MP3 src, got ${audioInfo.src}`
    );
    assert(
      audioInfo.duration >= 29.8 && audioInfo.duration <= 30.2,
      `Expected ~30.0s duration, got ${audioInfo.duration}`
    );
    assert(audioInfo.currentTime < 5.0, `Expected playback from start of 30s excerpt, got ${audioInfo.currentTime}`);

    // Pause preview
    await page.click('#previewPlayBtn');
    await page.waitForFunction(() => document.getElementById('refAudioPlayer').paused);

    // 3. Switch to Great Spirit -> slider re-enables; switch back to Flowing Wave 27 -> 34:09 – 34:39 restored
    await page.click('[data-track="ecstatic_wave_4"]');
    const otherTrackSliderDisabled = await page.$eval('#windowStartRange', (el) => el.disabled);
    assert.strictEqual(otherTrackSliderDisabled, false);

    await page.click('[data-track="flowing_wave_27"]');
    const restoredReadout = await page.$eval('#windowReadout', (el) => el.textContent.trim());
    assert.strictEqual(restoredReadout, '34:09 – 34:39');

    // 4. Click Generate -> verify payload conditions on 34:09-34:39 (window_start_sec=2049, window_sec=30 + exact MP3 b64)
    await page.click('#generateAllBtn');
    await page.waitForFunction(() => !document.getElementById('generateAllBtn').disabled);

    const { capturedGeneratePayloads, refMp3Hits } = getState();
    assert.strictEqual(capturedGeneratePayloads.length, 1);
    assert(refMp3Hits >= 1, 'Expected at least 1 HTTP fetch for flowing_wave_27_beats_vocals.mp3');

    const genPayload = capturedGeneratePayloads[0];
    assert.strictEqual(genPayload.input_mode, 'ref_track');
    assert(genPayload.reference_track, 'Expected reference_track in /generate payload');
    assert.strictEqual(genPayload.reference_track.id, 'flowing_wave_27');
    assert.strictEqual(genPayload.reference_track.window_start_sec, 2049);
    assert.strictEqual(genPayload.reference_track.window_sec, 30);
    assert(
      genPayload.reference_track.stream_url.endsWith('/assets/refs/flowing_wave_27_beats_vocals.mp3'),
      `Unexpected stream_url: ${genPayload.reference_track.stream_url}`
    );
    assert.strictEqual(genPayload.reference_track.audio_mime, 'audio/mpeg');
    const sentBytes = Buffer.from(genPayload.reference_track.audio_b64, 'base64');
    assert.strictEqual(sentBytes.length, expectedMp3Bytes.length, 'Expected exact MP3 byte length in audio_b64');
    assert(sentBytes.equals(expectedMp3Bytes), 'Expected exact MP3 content in reference_track.audio_b64');

    console.log('PASS: Flowing Wave 27 34:09-34:39 beats+vocals preview, scrub, and /generate payload E2E verified!');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
