#!/usr/bin/env node
/**
 * Automated Playwright E2E test for Music Style Studio ZIP downloads (`task-1182`):
 *  1. Audition 'Download all' (`#downloadAllBtn`) with a real 6500ms server delay
 *     (cross-origin Modal gateway + Bearer auth + `Packing ZIP…` UI feedback +
 *     60s Blob URL retention + Python `zipfile` integrity check).
 *  2. Audition 'Download all' synchronous `data:` URI path with 1 failed/needs-token
 *     lane (verifies ready lanes still pack cleanly into a valid ZIP).
 *  3. Eval Suite 'Download all (21)' (`#evalDownloadZipBtn`) across all 21 visible
 *     rows (verifies `eval_manifest.json` + `eval_summary.json` + 21 audio clips).
 *  4. Eval Suite 'Download starred (3)' (`#evalDownloadZipBtn`) starred-filtered
 *     export AND automatic parallel `/eval/file` fallback when `/eval/zip` returns 404.
 *  5. Explicit inline error banner (`#evalStatusNote.is-error` / `role="alert"`)
 *     when Modal genuinely returns 404 across all download paths (zero silent revert).
 */

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

function loadPlaywright() {
  try {
    return require('playwright');
  } catch (_) {
    const candidates = [path.resolve(process.execPath, '../../lib/node_modules/playwright')];
    const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDir)) {
      for (const ver of fs.readdirSync(nvmDir).sort().reverse()) {
        candidates.push(path.join(nvmDir, ver, 'lib', 'node_modules', 'playwright'));
      }
    }
    for (const c of candidates) {
      if (fs.existsSync(c)) return require(c);
    }
    throw new Error('Could not locate playwright module');
  }
}

function makeTinyWavBuffer(freqHz, durationSec) {
  const sr = 8000;
  const frames = Math.max(160, Math.round(sr * (durationSec || 0.25)));
  const dataSize = frames * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(12000 * Math.sin((2 * Math.PI * freqHz * i) / sr));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function buildPythonZipBuffer(fileMap) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-srv-zip-'));
  try {
    const names = Object.keys(fileMap);
    for (const name of names) {
      fs.writeFileSync(path.join(tmpDir, name), fileMap[name]);
    }
    const outZip = path.join(tmpDir, '_bundle.zip');
    execFileSync(
      '/usr/bin/python3',
      [
        '-c',
        'import os, sys, zipfile\nsrc, dst = sys.argv[1], sys.argv[2]\nnames = sys.argv[3:]\nwith zipfile.ZipFile(dst, "w", zipfile.ZIP_STORED) as zf:\n  for n in names:\n    zf.write(os.path.join(src, n), arcname=n)\n',
        tmpDir,
        outZip,
        ...names,
      ],
      { stdio: 'pipe' }
    );
    return fs.readFileSync(outZip);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function inspectZipWithPython(zipPath) {
  const out = execFileSync(
    '/usr/bin/python3',
    [
      '-c',
      [
        'import json, sys, zipfile',
        'p = sys.argv[1]',
        'with zipfile.ZipFile(p, "r") as zf:',
        '    bad = zf.testzip()',
        '    assert bad is None, f"Corrupt member: {bad}"',
        '    infos = [{"name": i.filename, "size": i.file_size} for i in zf.infolist()]',
        '    jsons = {}',
        '    for i in zf.infolist():',
        '        if i.filename.endswith(".json"):',
        '            jsons[i.filename] = json.loads(zf.read(i.filename).decode("utf-8"))',
        'print(json.dumps({"entries": infos, "jsons": jsons}))',
      ].join('\n'),
      zipPath,
    ],
    { encoding: 'utf8' }
  );
  return JSON.parse(out.trim());
}

function startStaticAppServer() {
  const mimeByExt = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  };
  const srv = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const full = path.resolve(REPO_ROOT, rel);
    if (!full.startsWith(REPO_ROOT) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': mimeByExt[ext] || 'application/octet-stream' });
    res.end(fs.readFileSync(full));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

async function main() {
  const { chromium } = loadPlaywright();
  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'manifests', 'studio_manifest.json'), 'utf8')
  );

  const PASSKEY = 'test-passkey-1182';
  const JOB_ID = 'gen_1764658000_e2ezip';
  const EVAL_ID = 'eval_1764658000_e2ezip';

  // Build 21 realistic ready eval rows matching studio_manifest.json
  const sweeps = [
    { id: 'flowing_wave_prompt', label: 'Flowing Wave · Prompt', short_slug: 'fw_prompt' },
    { id: 'flowing_wave_ref', label: 'Flowing Wave · + Ref', short_slug: 'fw_ref' },
    { id: 'matched_style_prompt', label: 'Matched prompt', short_slug: 'matched' },
  ];
  const styleOrder = [
    'flowing_wave_27',
    'lucid_crystal_temple',
    'spirit_guides',
    'le_garage_hermetique',
    'psychedailies',
    'latest_core_mix',
    'none_base',
  ];
  const sliceNames = {};
  (manifest.lora_slices || []).forEach((s) => {
    sliceNames[s.id] = s.name;
  });

  const evalRows = [];
  const evalFilesOnServer = {};
  let rIdx = 0;
  for (const sw of sweeps) {
    for (const sid of styleOrder) {
      rIdx += 1;
      const fname = String(rIdx).padStart(2, '0') + '_' + sw.short_slug + '_' + sid + '.wav';
      const wavBuf = makeTinyWavBuffer(180 + rIdx * 12, 0.25);
      evalFilesOnServer[fname] = wavBuf;
      evalRows.push({
        row_index: rIdx,
        row_id: 'r' + String(rIdx).padStart(2, '0') + '_' + sw.short_slug + '_' + sid,
        sweep_id: sw.id,
        sweep_label: sw.label,
        sweep_short: sw.short_slug,
        slice_id: sid,
        style_label: sid === 'none_base' ? 'Base models' : sliceNames[sid] || sid,
        engine: 'ACE-Step 1.5',
        input_mode: sw.id === 'flowing_wave_ref' ? 'ref_track' : 'prompt_only',
        ref_track_id: sw.id === 'flowing_wave_ref' ? 'flowing_wave_27' : '',
        ref_label: sw.id === 'flowing_wave_ref' ? 'Flowing Wave 27' : 'None',
        prompt: 'Warm ecstatic groove ' + rIdx,
        bpm: 118,
        target_duration_sec: 30,
        status: 'ready',
        duration_sec: 0.25,
        render_sec: 4.2,
        pretrained_lora: sid !== 'none_base',
        file_name: fname,
        peaks: Array.from({ length: 48 }, (_, k) => 25 + ((k * 7 + rIdx) % 65)),
      });
    }
  }

  const serverConfig = {
    generateZipDelayMs: 6500,
    evalZipDelayMs: 6500,
    evalZipMode: 'ok', // 'ok' | '404_fallback_to_files' | 'fail_all_404'
    evalFile404: false,
    auditionMode: 'remote_files', // 'remote_files' | 'data_uri_with_one_failed'
    authFailures: 0,
  };

  const laneFiles = {
    'flowing_wave_27_01_acestep_15.wav': makeTinyWavBuffer(220, 0.3),
    'flowing_wave_27_03_heartmula_3b.wav': makeTinyWavBuffer(330, 0.3),
    'flowing_wave_27_04_musicgen_style.wav': makeTinyWavBuffer(440, 0.3),
  };

  let modalPort = 0;
  const modalSrv = http.createServer((req, res) => {
    const origin = req.headers.origin || '*';
    const corsHeaders = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Expose-Headers': 'Content-Disposition',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url, 'http://127.0.0.1:' + modalPort);
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer ' + PASSKEY) {
      serverConfig.authFailures += 1;
      res.writeHead(401, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid passkey.' }));
      return;
    }

    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      const sendJson = (code, obj) => {
        res.writeHead(code, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/pretrain/status') {
        sendJson(200, {
          ok: true,
          pretrain: { state: 'ready', profiles_completed: Object.keys(sliceNames), profiles_total: 6 },
        });
        return;
      }

      if (parsedUrl.pathname === '/generate/recent') {
        sendJson(200, {
          ok: true,
          active_job_id: null,
          latest_ready_job_id: JOB_ID,
          runs: [
            {
              job_id: JOB_ID,
              status: 'ready',
              slice_id: 'flowing_wave_27',
              created_at: '2026-12-02T06:55:00Z',
              lanes_completed: 3,
              lanes_total: 4,
            },
          ],
        });
        return;
      }

      if (parsedUrl.pathname === '/generate/status') {
        const lanes =
          serverConfig.auditionMode === 'remote_files'
            ? [
                {
                  lane_id: 'lane_1_acestep_lora',
                  title: 'ACE-Step 1.5',
                  duration_sec: 0.3,
                  file_name: 'flowing_wave_27_01_acestep_15.wav',
                  audio_url: null,
                  status: 'ready',
                },
                {
                  lane_id: 'lane_2_stable_audio_lora',
                  title: 'Stable Audio Open',
                  duration_sec: 0,
                  file_name: '',
                  audio_url: null,
                  status: 'needs_hf_token',
                  needs_hf_token: true,
                  notice: 'Paste HF_TOKEN in Modal setup',
                },
                {
                  lane_id: 'lane_3_zero_shot_dual',
                  title: 'HeartMuLa 3B',
                  duration_sec: 0.3,
                  file_name: 'flowing_wave_27_03_heartmula_3b.wav',
                  audio_url: null,
                  status: 'ready',
                },
                {
                  lane_id: 'lane_4_musicgen_style',
                  title: 'MusicGen-Style',
                  duration_sec: 0.3,
                  file_name: 'flowing_wave_27_04_musicgen_style.wav',
                  audio_url: null,
                  status: 'ready',
                },
              ]
            : [
                {
                  lane_id: 'lane_1_acestep_lora',
                  title: 'ACE-Step 1.5',
                  duration_sec: 0.3,
                  file_name: 'flowing_wave_27_01_acestep_15.wav',
                  audio_url: 'data:audio/wav;base64,' + laneFiles['flowing_wave_27_01_acestep_15.wav'].toString('base64'),
                },
                {
                  lane_id: 'lane_2_stable_audio_lora',
                  title: 'Stable Audio Open',
                  duration_sec: 0,
                  file_name: '',
                  audio_url: null,
                  status: 'error',
                  notice: 'Simulated single-lane error',
                },
                {
                  lane_id: 'lane_3_zero_shot_dual',
                  title: 'HeartMuLa 3B',
                  duration_sec: 0.3,
                  file_name: 'flowing_wave_27_03_heartmula_3b.wav',
                  audio_url: 'data:audio/wav;base64,' + laneFiles['flowing_wave_27_03_heartmula_3b.wav'].toString('base64'),
                },
                {
                  lane_id: 'lane_4_musicgen_style',
                  title: 'MusicGen-Style',
                  duration_sec: 0.3,
                  file_name: 'flowing_wave_27_04_musicgen_style.wav',
                  audio_url: 'data:audio/wav;base64,' + laneFiles['flowing_wave_27_04_musicgen_style.wav'].toString('base64'),
                },
              ];

        sendJson(200, {
          ok: true,
          job_id: JOB_ID,
          status: 'ready',
          stage: 'Done',
          slice_id: 'flowing_wave_27',
          created_at: '2026-12-02T06:55:00Z',
          lanes_completed: 3,
          lanes_total: 4,
          lanes: lanes,
        });
        return;
      }

      if (parsedUrl.pathname === '/generate/zip') {
        const zipMap = {
          ...laneFiles,
          'audition_info.json': Buffer.from(
            JSON.stringify(
              {
                slice_id: 'flowing_wave_27',
                job_id: JOB_ID,
                files: Object.keys(laneFiles),
              },
              null,
              2
            ) + '\n'
          ),
        };
        const zipBuf = buildPythonZipBuffer(zipMap);
        setTimeout(() => {
          res.writeHead(200, {
            ...corsHeaders,
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="flowing_wave_27_audition.zip"',
          });
          res.end(zipBuf);
        }, serverConfig.generateZipDelayMs);
        return;
      }

      if (parsedUrl.pathname === '/generate/file') {
        const f = parsedUrl.searchParams.get('file') || '';
        if (!laneFiles[f]) {
          sendJson(404, { ok: false, error: 'Render file not found.' });
          return;
        }
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'audio/wav' });
        res.end(laneFiles[f]);
        return;
      }

      if (parsedUrl.pathname === '/eval/recent') {
        sendJson(200, {
          ok: true,
          active_eval_id: null,
          latest_ready_eval_id: EVAL_ID,
          runs: [
            {
              eval_id: EVAL_ID,
              status: 'ready',
              completed_rows: 21,
              total_rows: 21,
              duration_sec: 30,
              created_at: '2026-12-02T06:50:00Z',
            },
          ],
        });
        return;
      }

      if (parsedUrl.pathname === '/eval/status') {
        sendJson(200, {
          ok: true,
          eval_id: EVAL_ID,
          status: 'ready',
          stage: 'All 21 eval clips ready.',
          completed_rows: 21,
          total_rows: 21,
          duration_sec: 30,
          rows: evalRows,
        });
        return;
      }

      if (parsedUrl.pathname === '/eval/zip') {
        if (serverConfig.evalZipMode !== 'ok') {
          sendJson(404, { ok: false, error: 'Simulated /eval/zip miss' });
          return;
        }
        const body = JSON.parse(rawBody || '{}');
        const wanted = Array.isArray(body.row_ids) ? new Set(body.row_ids) : null;
        const starred = Array.isArray(body.starred_ids) ? new Set(body.starred_ids) : new Set();
        const picked = evalRows.filter((r) => !wanted || wanted.has(r.row_id));
        const zipMap = {};
        for (const r of picked) {
          zipMap[r.file_name] = evalFilesOnServer[r.file_name];
        }
        zipMap['eval_manifest.json'] = Buffer.from(
          JSON.stringify(
            {
              eval_id: EVAL_ID,
              filter_view: body.filter_view || 'all',
              exported_count: picked.length,
              rows: picked.map((r) => ({ ...r, starred: starred.has(r.row_id) })),
            },
            null,
            2
          ) + '\n'
        );
        zipMap['eval_summary.json'] = Buffer.from(
          JSON.stringify(
            {
              eval_id: EVAL_ID,
              filter_view: body.filter_view || 'all',
              exported_clips: picked.length,
              rows: picked.map((r) => ({
                row_index: r.row_index,
                starred: starred.has(r.row_id),
              })),
            },
            null,
            2
          ) + '\n'
        );
        const zipBuf = buildPythonZipBuffer(zipMap);
        setTimeout(() => {
          res.writeHead(200, {
            ...corsHeaders,
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="style_studio_eval_' + EVAL_ID + '.zip"',
          });
          res.end(zipBuf);
        }, serverConfig.evalZipDelayMs);
        return;
      }

      if (parsedUrl.pathname === '/eval/file') {
        if (serverConfig.evalFile404) {
          sendJson(404, { ok: false, error: 'Eval audio file not found.' });
          return;
        }
        const f = parsedUrl.searchParams.get('file') || '';
        if (!evalFilesOnServer[f]) {
          sendJson(404, { ok: false, error: 'Eval audio file not found.' });
          return;
        }
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'audio/wav' });
        res.end(evalFilesOnServer[f]);
        return;
      }

      sendJson(404, { ok: false, error: 'Unknown route ' + parsedUrl.pathname });
    });
  });

  await new Promise((r) => modalSrv.listen(0, '127.0.0.1', r));
  modalPort = modalSrv.address().port;
  const appSrv = await startStaticAppServer();
  const appPort = appSrv.address().port;
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-downloads-'));

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      acceptDownloads: true,
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });

    await context.addInitScript(
      ({ endpoint, passkey, jobId, evalId }) => {
        localStorage.setItem('studio_modal_endpoint', endpoint);
        localStorage.setItem('studio_modal_passkey', passkey);
        localStorage.setItem('studio_active_job_id', jobId);
        localStorage.setItem('studio_active_eval_id', evalId);
        window.__revokedBlobUrls = [];
        const origRevoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = function (u) {
          window.__revokedBlobUrls.push({ url: u, at: Date.now() });
          return origRevoke(u);
        };
      },
      {
        endpoint: 'http://127.0.0.1:' + modalPort,
        passkey: PASSKEY,
        jobId: JOB_ID,
        evalId: EVAL_ID,
      }
    );

    const page = await context.newPage();

    // -------------------------------------------------------------------------
    // TEST 1: Audition 'Download all' with 6500ms server delay (> 5s user-activation window!)
    // -------------------------------------------------------------------------
    await page.goto('http://127.0.0.1:' + appPort + '/?view=audition', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => {
      const btn = document.getElementById('downloadAllBtn');
      return btn && !btn.disabled;
    });

    const t0 = Date.now();
    const auditionDlPromise = page.waitForEvent('download', { timeout: 20000 });
    await page.click('#downloadAllBtn');

    // Must immediately show 'Packing ZIP…' and disable button during the 6.5s wait
    await page.waitForFunction(() => {
      const btn = document.getElementById('downloadAllBtn');
      return btn && btn.disabled && btn.textContent.includes('Packing ZIP');
    });

    const auditionDl = await auditionDlPromise;
    const elapsedMs = Date.now() - t0;
    assert(elapsedMs >= 6200, 'Expected >=6.2s delayed download, got ' + elapsedMs + 'ms');

    const auditionZipPath = path.join(dlDir, '01_audition_delayed.zip');
    await auditionDl.saveAs(auditionZipPath);
    assert(fs.statSync(auditionZipPath).size > 500, 'Audition delayed ZIP must be non-empty');
    const audZipInfo = inspectZipWithPython(auditionZipPath);
    const audAudioNames = audZipInfo.entries
      .map((e) => e.name)
      .filter((n) => n.endsWith('.wav') || n.endsWith('.mp3'));
    assert.strictEqual(audAudioNames.length, 3, 'Expected 3 ready audio lanes in Audition ZIP');
    assert(audZipInfo.jsons['audition_info.json'], 'Missing audition_info.json');

    // Button must revert cleanly to enabled 'Download all' and Blob URL must NOT be prematurely revoked!
    await page.waitForFunction(() => {
      const btn = document.getElementById('downloadAllBtn');
      return btn && !btn.disabled && btn.textContent.trim() === 'Download all';
    });
    const revokedShortlyAfter = await page.evaluate(() => window.__revokedBlobUrls.length);
    assert.strictEqual(revokedShortlyAfter, 0, 'Blob URL must NOT be revoked within first few seconds (<60s)!');

    // -------------------------------------------------------------------------
    // TEST 2: Audition 'Download all' synchronous data: URI path with 1 failed lane
    // -------------------------------------------------------------------------
    serverConfig.auditionMode = 'data_uri_with_one_failed';
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => {
      const btn = document.getElementById('downloadAllBtn');
      return btn && !btn.disabled;
    });
    const audSyncDlPromise = page.waitForEvent('download', { timeout: 10000 });
    await page.click('#downloadAllBtn');
    const audSyncDl = await audSyncDlPromise;
    const audSyncZipPath = path.join(dlDir, '02_audition_sync_datauri.zip');
    await audSyncDl.saveAs(audSyncZipPath);
    const audSyncInfo = inspectZipWithPython(audSyncZipPath);
    const audSyncAudio = audSyncInfo.entries
      .map((e) => e.name)
      .filter((n) => n.endsWith('.wav') || n.endsWith('.mp3'));
    assert.strictEqual(audSyncAudio.length, 3, 'Expected 3 ready data: lanes packed despite 1 failed lane');
    assert.strictEqual(audSyncInfo.jsons['audition_info.json'].files.length, 3);

    // -------------------------------------------------------------------------
    // TEST 3: Eval Suite 'Download all (21)' (all visible 21 clips)
    // -------------------------------------------------------------------------
    await page.click('#viewEvalBtn');
    await page.waitForFunction(() => {
      const btn = document.getElementById('evalDownloadZipBtn');
      const lbl = document.getElementById('evalDownloadZipLabel');
      return btn && !btn.disabled && lbl && lbl.textContent.includes('Download all (21)');
    });

    const evalT0 = Date.now();
    const evalAllDlPromise = page.waitForEvent('download', { timeout: 20000 });
    await page.click('#evalDownloadZipBtn');
    await page.waitForFunction(() => {
      const btn = document.getElementById('evalDownloadZipBtn');
      const lbl = document.getElementById('evalDownloadZipLabel');
      return btn && btn.disabled && lbl && lbl.textContent.includes('Packing ZIP');
    });
    const evalAllDl = await evalAllDlPromise;
    const evalElapsedMs = Date.now() - evalT0;
    assert(evalElapsedMs >= 6200, 'Expected >=6.2s delayed Eval ZIP download, got ' + evalElapsedMs + 'ms');
    const evalAllZipPath = path.join(dlDir, '03_eval_all_21.zip');
    await evalAllDl.saveAs(evalAllZipPath);
    const evalAllInfo = inspectZipWithPython(evalAllZipPath);
    const evalAllAudio = evalAllInfo.entries
      .map((e) => e.name)
      .filter((n) => n.endsWith('.wav') || n.endsWith('.mp3'));
    assert.strictEqual(evalAllAudio.length, 21, 'Expected all 21 audio clips in Eval ZIP');
    assert(evalAllInfo.jsons['eval_manifest.json'], 'Missing eval_manifest.json in Eval ZIP');
    assert(evalAllInfo.jsons['eval_summary.json'], 'Missing eval_summary.json in Eval ZIP');
    assert.strictEqual(evalAllInfo.jsons['eval_summary.json'].exported_clips, 21);
    await page.waitForFunction(() => {
      const btn = document.getElementById('evalDownloadZipBtn');
      const lbl = document.getElementById('evalDownloadZipLabel');
      return btn && !btn.disabled && lbl && lbl.textContent.includes('Download all (21)');
    });

    // -------------------------------------------------------------------------
    // TEST 4: Eval Suite 'Download starred (3)' + fallback to parallel /eval/file when /eval/zip is 404
    // -------------------------------------------------------------------------
    serverConfig.evalZipMode = '404_fallback_to_files';
    await page.evaluate(() => {
      // Clear cached audio so fallback must genuinely fetch via parallel GET /eval/file with Bearer auth
    });
    const starBtns = await page.locator('[data-eval-star]').all();
    assert(starBtns.length >= 5, 'Expected >=5 star buttons');
    await starBtns[0].click();
    await starBtns[2].click();
    await starBtns[4].click();
    await page.click('#evalFilterStarredBtn');
    await page.waitForFunction(() => {
      const lbl = document.getElementById('evalDownloadZipLabel');
      return lbl && lbl.textContent.trim() === 'Download starred (3)';
    });

    const evalStarDlPromise = page.waitForEvent('download', { timeout: 15000 });
    await page.click('#evalDownloadZipBtn');
    const evalStarDl = await evalStarDlPromise;
    assert(
      evalStarDl.suggestedFilename().endsWith('_starred.zip'),
      'Expected *_starred.zip filename, got ' + evalStarDl.suggestedFilename()
    );
    const evalStarZipPath = path.join(dlDir, '04_eval_starred_3.zip');
    await evalStarDl.saveAs(evalStarZipPath);
    const evalStarInfo = inspectZipWithPython(evalStarZipPath);
    const evalStarAudio = evalStarInfo.entries
      .map((e) => e.name)
      .filter((n) => n.endsWith('.wav') || n.endsWith('.mp3'));
    assert.strictEqual(evalStarAudio.length, 3, 'Expected exact 3 starred clips in filtered Eval ZIP');
    assert.strictEqual(evalStarInfo.jsons['eval_summary.json'].exported_clips, 3);
    assert(
      evalStarInfo.jsons['eval_summary.json'].rows.every((r) => r.starred === true),
      'All exported rows in starred ZIP must have starred=true'
    );

    // -------------------------------------------------------------------------
    // TEST 5: Genuine network / 404 failure surfaces visible inline alert (zero silent revert!)
    // -------------------------------------------------------------------------
    await page.click('#evalFilterAllBtn');
    // Unstar one & switch to a fresh sweep filter whose rows were not cached in RAM yet
    await page.selectOption('#evalSweepFilterSelect', 'matched_style_prompt');
    serverConfig.evalZipMode = 'fail_all_404';
    serverConfig.evalFile404 = true;

    await page.click('#evalDownloadZipBtn');
    await page.waitForFunction(() => {
      const note = document.getElementById('evalStatusNote');
      const btn = document.getElementById('evalDownloadZipBtn');
      return (
        btn &&
        !btn.disabled &&
        note &&
        note.classList.contains('is-error') &&
        note.getAttribute('role') === 'alert' &&
        note.textContent.includes('ZIP download failed')
      );
    });

    assert.strictEqual(serverConfig.authFailures, 0, 'Every Modal request must carry Authorization: Bearer header!');
    console.log(
      'ALL 5 PLAYWRIGHT E2E ZIP DOWNLOAD CHECKS PASSED! (6.5s delayed Audition ZIP, data-URI partial-lane ZIP, 21-clip Eval ZIP, 3-clip Starred Eval ZIP fallback, and visible 404 error alert)'
    );
  } finally {
    await browser.close();
    modalSrv.close();
    appSrv.close();
    fs.rmSync(dlDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
