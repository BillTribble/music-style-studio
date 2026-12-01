(function () {
  const LS_ENDPOINT_KEY = 'studio_modal_endpoint';
  const LS_PASSKEY_KEY = 'studio_modal_passkey';

  const state = {
    manifest: null,
    activeSliceId: 'psychedailies',
    activePresetId: 'psychedailies_breaks',
    modalEndpoint: '',
    modalPasskey: '',
    modalErrorText: '',
    modalAuthError: false,
    pendingGenerateAfterSave: false,
    generating: false,
    laneResults: {},
    playingLaneId: null,
    inputMode: 'prompt_only', // 'prompt_only' | 'ref_track'
    enabledAlbums: new Set(),
    searchQuery: '',
    selectedTrackId: null,
    windowStartSec: 40,
    blindShuffle: false,
    laneOrder: [0, 1, 2, 3],
    customStyleRefs: [],
    customRefTracks: [],
    albumMenuOpen: false,
    activeRefPlaybackId: null,
    loadedRefTrackId: null,
    activeStylePlaybackId: null,
    loadedStyleId: null,
    activeLaneId: null,
    rafId: 0,
    pretrainStatus: null,
    pretrainPollTimerId: null,
    pretrainSubmitting: false,
  };

  function loadStoredModalConfig() {
    try {
      state.modalEndpoint = (localStorage.getItem(LS_ENDPOINT_KEY) || '').trim();
      state.modalPasskey = (localStorage.getItem(LS_PASSKEY_KEY) || '').trim();
    } catch (_) {
      state.modalEndpoint = '';
      state.modalPasskey = '';
    }
  }

  function isModalReady() {
    return Boolean(state.modalEndpoint && state.modalPasskey);
  }

  function validateModalUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return { ok: false, error: 'Enter your Modal endpoint URL.' };
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      return { ok: false, error: 'Enter a valid https:// URL.' };
    }
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
      return { ok: false, error: 'Modal endpoint must use https://.' };
    }
    return { ok: true, normalized: parsed.toString().replace(/\/+$/, '') };
  }

  function buildEndpointRouteUrl(baseEndpoint, routePath) {
    const parsed = new URL(baseEndpoint);
    let cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (cleanPath === '/generate' || cleanPath === '/health' || cleanPath === '/pretrain' || cleanPath === '/pretrain/status') {
      cleanPath = '';
    }
    parsed.pathname = (cleanPath ? cleanPath : '') + routePath;
    return parsed.toString();
  }

  function buildGenerateUrl(baseEndpoint) {
    const parsed = new URL(baseEndpoint);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/health' || cleanPath === '/pretrain' || cleanPath === '/pretrain/status') {
      parsed.pathname = '/generate';
    } else {
      parsed.pathname = cleanPath;
    }
    return parsed.toString();
  }

  function fmtSec(sec) {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m + ':' + String(rem).padStart(2, '0');
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatGeneratingElapsedLabel(prefixColdStart) {
    const sec = state.generateStartedAt
      ? Math.max(0, Math.floor((Date.now() - state.generateStartedAt) / 1000))
      : 0;
    if (sec >= 6 && prefixColdStart) {
      return 'Waking GPU · ' + sec + 's…';
    }
    return 'Generating · ' + sec + 's…';
  }

  function updatePretrainPanel() {
    const box = document.getElementById('pretrainSection');
    const countEl = document.getElementById('pretrainCountBadge');
    const detailEl = document.getElementById('pretrainDetailText');
    const btnEl = document.getElementById('pretrainTriggerBtn');
    if (!box || !countEl || !detailEl || !btnEl) return;

    const ready = isModalReady();
    box.hidden = !ready;
    if (!ready) return;

    const st = state.pretrainStatus;
    const doneCount = st && Array.isArray(st.profiles_completed) ? st.profiles_completed.length : 0;
    const totalCount = st && st.profiles_total ? st.profiles_total : 5;
    countEl.textContent = doneCount + ' / ' + totalCount + ' ready';

    const running = Boolean(st && (st.state === 'queued' || st.state === 'running'));
    if (st && st.detail) {
      detailEl.textContent = st.detail;
    } else {
      detailEl.textContent = 'Train once across all 52 Music Map tracks onto your Modal Volume.';
    }

    btnEl.disabled = running || state.pretrainSubmitting;
    if (state.pretrainSubmitting) {
      btnEl.textContent = 'Starting pre-train…';
    } else if (running) {
      btnEl.textContent = 'Pre-training on L4 GPU…';
    } else if (doneCount >= totalCount) {
      btnEl.textContent = 'Re-run pre-train';
    } else if (doneCount > 0) {
      btnEl.textContent = 'Resume pre-training';
    } else {
      btnEl.textContent = 'Pre-train profiles';
    }
  }

  function updateModalStatus() {
    const badge = document.getElementById('modalStatusBtn');
    const text = document.getElementById('modalStatusText');
    const clearBtn = document.getElementById('modalClearBtn');
    const genBtn = document.getElementById('generateAllBtn');
    if (!badge || !text) return;

    const ready = isModalReady();
    const st = state.pretrainStatus;
    const pretraining = Boolean(st && (st.state === 'queued' || st.state === 'running'));
    const doneCount = st && Array.isArray(st.profiles_completed) ? st.profiles_completed.length : 0;
    const totalCount = st && st.profiles_total ? st.profiles_total : 5;

    badge.classList.toggle('is-queued', state.generating || pretraining);
    badge.classList.toggle('is-error', !state.generating && Boolean(state.modalErrorText));
    badge.classList.toggle('is-active', !state.generating && !pretraining && !state.modalErrorText && ready);

    if (state.generating) {
      const sec = state.generateStartedAt
        ? Math.max(0, Math.floor((Date.now() - state.generateStartedAt) / 1000))
        : 0;
      text.textContent = sec >= 6 ? 'Modal · Waking GPU ' + sec + 's' : 'Modal · Generating ' + sec + 's';
    } else if (state.modalErrorText) {
      text.textContent = state.modalAuthError ? 'Modal · Check key' : 'Modal · Error';
    } else if (pretraining) {
      text.textContent = 'Modal · Pre-training ' + doneCount + '/' + totalCount;
    } else if (ready) {
      text.textContent = doneCount >= totalCount ? 'Modal · 5/5 trained' : 'Modal · Ready';
    } else {
      text.textContent = 'Modal · Setup';
    }

    if (clearBtn) {
      clearBtn.hidden = !ready;
    }
    if (genBtn) {
      genBtn.disabled = state.generating;
      genBtn.textContent = state.generating ? formatGeneratingElapsedLabel(true) : 'Generate';
    }
    updatePretrainPanel();
  }

  function openModalPopover(errorMessage, triggerGenerateOnSave) {
    const pop = document.getElementById('modalPopover');
    const btn = document.getElementById('modalStatusBtn');
    const epInput = document.getElementById('modalEndpointInput');
    const pkInput = document.getElementById('modalPasskeyInput');
    const errEl = document.getElementById('modalError');
    if (!pop || !btn) return;

    state.pendingGenerateAfterSave = Boolean(triggerGenerateOnSave);
    epInput.value = state.modalEndpoint;
    pkInput.value = state.modalPasskey;
    if (errorMessage) {
      state.modalErrorText = errorMessage;
      errEl.textContent = errorMessage;
      errEl.hidden = false;
    } else {
      errEl.hidden = true;
      errEl.textContent = '';
    }
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    updateModalStatus();
    setTimeout(() => {
      (state.modalEndpoint ? pkInput : epInput).focus();
    }, 0);
  }

  function closeModalPopover() {
    const pop = document.getElementById('modalPopover');
    const btn = document.getElementById('modalStatusBtn');
    if (!pop || !btn) return;
    pop.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    state.pendingGenerateAfterSave = false;
  }

  const IDB_NAME = 'studio_custom_audio';
  const IDB_VERSION = 1;
  const IDB_STORE = 'uploads';
  const MAX_RAW_CLIP_BYTES = 4 * 1024 * 1024;

  const PLAY_ICON_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5L8 5.5z"/></svg>';
  const PAUSE_ICON_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
  const CLOSE_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  const INFO_ICON_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>';

  const EXTRA_CORE_TRACK_META = {
    sketches_2026_1: { title: 'Arcadian Sunrise', duration_label: '4:39' },
    ecstatic_wave_4: { title: 'Great Spirit', duration_label: '7:11' },
  };

  function clamp(val, lo, hi) {
    return Math.max(lo, Math.min(hi, val));
  }

  function openUploadsDb() {
    return new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function loadStoredUploads() {
    const db = await openUploadsDb();
    if (!db) return;
    const rows = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } catch (_) {
        resolve([]);
      }
    });
    rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    state.customStyleRefs = [];
    state.customRefTracks = [];
    rows.forEach((rec) => {
      if (!rec || !rec.blob) return;
      const hydrated = Object.assign({}, rec, {
        isCustom: true,
        objectUrl: URL.createObjectURL(rec.blob),
      });
      if (rec.kind === 'style_ref') {
        state.customStyleRefs.push(hydrated);
      } else if (rec.kind === 'ref_track') {
        state.customRefTracks.push(hydrated);
      }
    });
  }

  async function putStoredUpload(rec) {
    const db = await openUploadsDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const copy = Object.assign({}, rec);
        delete copy.objectUrl;
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(copy);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  async function deleteStoredUpload(id) {
    const db = await openUploadsDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    const chunk = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return btoa(parts.join(''));
  }

  function computePeaksFromBuffer(audioBuf, count) {
    const nBars = count || 56;
    const ch0 = audioBuf.getChannelData(0);
    const ch1 = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : null;
    const total = ch0.length;
    if (!total) return Array.from({ length: nBars }, () => 45);
    const blockSize = Math.max(1, Math.floor(total / nBars));
    const raw = [];
    let maxPeak = 0.001;
    for (let b = 0; b < nBars; b++) {
      const start = b * blockSize;
      const end = Math.min(total, start + blockSize);
      const stride = Math.max(1, Math.floor((end - start) / 256));
      let sumSq = 0;
      let n = 0;
      for (let i = start; i < end; i += stride) {
        const s = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
        sumSq += s * s;
        n++;
      }
      const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
      raw.push(rms);
      if (rms > maxPeak) maxPeak = rms;
    }
    return raw.map((v) => Math.max(12, Math.min(100, Math.round((v / maxPeak) * 96))));
  }

  function encodeAudioBufferSliceWavB64(audioBuf, startSec, maxDurSec) {
    const targetSr = 16000;
    const srcSr = audioBuf.sampleRate || 44100;
    const dur = Math.max(0.5, Math.min(maxDurSec || 24, Math.max(0.5, audioBuf.duration - startSec)));
    const outSamples = Math.max(1, Math.floor(dur * targetSr));
    const ch0 = audioBuf.getChannelData(0);
    const ch1 = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : null;
    const wavBuf = new ArrayBuffer(44 + outSamples * 2);
    const view = new DataView(wavBuf);

    function writeAscii(offset, str) {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    }

    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + outSamples * 2, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, targetSr, true);
    view.setUint32(28, targetSr * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, outSamples * 2, true);

    for (let i = 0; i < outSamples; i++) {
      const tSec = startSec + i / targetSr;
      const srcIdx = Math.min(ch0.length - 1, Math.max(0, Math.floor(tSec * srcSr)));
      const sample = ch1 ? 0.5 * (ch0[srcIdx] + ch1[srcIdx]) : ch0[srcIdx];
      const s16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
      view.setInt16(44 + i * 2, s16, true);
    }

    return arrayBufferToBase64(wavBuf);
  }

  async function probeAudioDurationFallback(objectUrl) {
    return new Promise((resolve) => {
      const tempAudio = new Audio();
      let settled = false;
      const finish = (sec) => {
        if (settled) return;
        settled = true;
        tempAudio.removeAttribute('src');
        resolve(Number.isFinite(sec) && sec > 0 ? sec : 30);
      };
      const timer = setTimeout(() => finish(30), 1500);
      tempAudio.preload = 'metadata';
      tempAudio.onloadedmetadata = () => {
        clearTimeout(timer);
        finish(tempAudio.duration);
      };
      tempAudio.onerror = () => {
        clearTimeout(timer);
        finish(30);
      };
      tempAudio.src = objectUrl;
    });
  }

  async function analyzeAndPackAudioFile(file, kind) {
    const cleanTitle =
      String(file.name || 'Uploaded track')
        .replace(/\.[^/.]+$/, '')
        .replace(/[_]+/g, ' ')
        .trim() || 'Uploaded track';
    const rawBuf = await file.arrayBuffer();
    const objectUrl = URL.createObjectURL(file);
    let durationSec = 30;
    let peaks = null;
    let clipB64 = '';
    let clipMime = file.type || 'audio/mpeg';

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      let ctx = null;
      try {
        ctx = new AudioCtx();
        const decoded = await ctx.decodeAudioData(rawBuf.slice(0));
        durationSec = Math.max(1, decoded.duration || 30);
        peaks = computePeaksFromBuffer(decoded, 56);
        if (rawBuf.byteLength <= MAX_RAW_CLIP_BYTES) {
          clipB64 = arrayBufferToBase64(rawBuf);
          clipMime = file.type || 'audio/mpeg';
        } else {
          const midStart = Math.min(Math.max(0, durationSec * 0.2), Math.max(0, durationSec - 24));
          clipB64 = encodeAudioBufferSliceWavB64(decoded, midStart, 24);
          clipMime = 'audio/wav';
        }
      } catch (_) {
        peaks = null;
      } finally {
        if (ctx && typeof ctx.close === 'function') {
          ctx.close().catch(() => {});
        }
      }
    }

    if (!peaks) {
      durationSec = await probeAudioDurationFallback(objectUrl);
      peaks = Array.from({ length: 56 }, (_, idx) => {
        const env = Math.sin(((idx + 1) / 57) * Math.PI);
        const mod = ((idx * 37 + cleanTitle.length * 13) % 44) / 44;
        return Math.round(22 + env * (34 + mod * 42));
      });
      clipB64 = arrayBufferToBase64(rawBuf.slice(0, MAX_RAW_CLIP_BYTES));
      clipMime = file.type || 'audio/mpeg';
    }

    return {
      id: (kind === 'style_ref' ? 'custom_style_' : 'custom_ref_') + Date.now() + '_' + Math.floor(Math.random() * 1000),
      kind: kind,
      isCustom: true,
      era: 'uploaded',
      album: 'Uploaded',
      title: cleanTitle,
      fileName: file.name || cleanTitle + '.mp3',
      mimeType: file.type || 'audio/mpeg',
      duration_sec: durationSec,
      duration_label: fmtSec(durationSec),
      bpm: 120,
      preview_start_sec: 0,
      peaks: peaks,
      clipB64: clipB64,
      clipMime: clipMime,
      blob: file,
      objectUrl: objectUrl,
      createdAt: Date.now(),
    };
  }

  async function extractCustomRefWindowB64(trackItem, startSec, winSec) {
    if (!trackItem || !trackItem.blob) return trackItem ? trackItem.clipB64 || '' : '';
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return trackItem.clipB64 || '';
    let ctx = null;
    try {
      ctx = new AudioCtx();
      const buf = await trackItem.blob.arrayBuffer();
      const decoded = await ctx.decodeAudioData(buf);
      return encodeAudioBufferSliceWavB64(decoded, Math.max(0, startSec || 0), winSec || 20);
    } catch (_) {
      return trackItem.clipB64 || '';
    } finally {
      if (ctx && typeof ctx.close === 'function') {
        ctx.close().catch(() => {});
      }
    }
  }

  function allPickerTracks() {
    const base = state.manifest && Array.isArray(state.manifest.picker_tracks) ? state.manifest.picker_tracks : [];
    return state.customRefTracks.concat(base);
  }

  function findPickerTrack(id) {
    return allPickerTracks().find((x) => x.id === id) || null;
  }

  function getAlbumDefs() {
    const defs = [];
    if (state.customRefTracks.length > 0) {
      defs.push({
        id: 'uploaded',
        album: 'Uploaded',
        track_count: state.customRefTracks.length,
      });
    }
    if (state.manifest && Array.isArray(state.manifest.picker_albums)) {
      return defs.concat(state.manifest.picker_albums);
    }
    return defs;
  }

  function pauseOtherPlayers(exceptKind) {
    const refEl = document.getElementById('refAudioPlayer');
    const styleEl = document.getElementById('styleAudioPlayer');
    const laneEl = document.getElementById('laneAudioPlayer');

    if (exceptKind !== 'ref' && refEl && !refEl.paused) {
      refEl.pause();
    }
    if (exceptKind !== 'style' && styleEl && !styleEl.paused) {
      styleEl.pause();
    }
    if (exceptKind !== 'lane' && laneEl && !laneEl.paused) {
      laneEl.pause();
      state.playingLaneId = null;
    }
    syncAllPlayheads();
  }

  let styleInfoHideTimer = 0;
  let openStyleInfoId = null;

  function resolveStyleTrackDetails(styleId) {
    if (styleId === 'none_base') {
      return {
        title: 'Base models',
        countLabel: '',
        emptyText: 'No personal tracks — raw unconditioned models',
        tracks: [],
      };
    }

    const custom = state.customStyleRefs.find((x) => x.id === styleId);
    if (custom) {
      return {
        title: custom.title,
        countLabel: '1 track',
        emptyText: '',
        tracks: [{ title: custom.fileName || custom.title, duration: custom.duration_label }],
      };
    }

    const slice =
      state.manifest && Array.isArray(state.manifest.lora_slices)
        ? state.manifest.lora_slices.find((s) => s.id === styleId)
        : null;
    if (!slice) {
      return { title: styleId, countLabel: '', emptyText: '', tracks: [] };
    }

    const pickerMap = {};
    if (state.manifest && Array.isArray(state.manifest.picker_tracks)) {
      state.manifest.picker_tracks.forEach((t) => {
        pickerMap[t.id] = { title: t.title, duration: t.duration_label || fmtSec(t.duration_sec || 0) };
      });
    }
    if (state.manifest && state.manifest.flowing_wave_27_master) {
      const fw = state.manifest.flowing_wave_27_master;
      pickerMap[fw.id] = { title: 'Flowing Wave 27', duration: fmtSec(fw.duration_sec || 2124) };
    }
    Object.keys(EXTRA_CORE_TRACK_META).forEach((k) => {
      if (!pickerMap[k]) {
        pickerMap[k] = {
          title: EXTRA_CORE_TRACK_META[k].title,
          duration: EXTRA_CORE_TRACK_META[k].duration_label,
        };
      }
    });

    const tracks = (slice.track_ids || []).map((tid) => {
      return pickerMap[tid] || { title: tid, duration: '' };
    });

    return {
      title: slice.name,
      countLabel: tracks.length === 1 ? '1 track' : tracks.length + ' tracks',
      emptyText: '',
      tracks: tracks,
    };
  }

  function clearStyleInfoHideTimer() {
    if (styleInfoHideTimer) {
      clearTimeout(styleInfoHideTimer);
      styleInfoHideTimer = 0;
    }
  }

  function closeStyleInfoPopover() {
    clearStyleInfoHideTimer();
    openStyleInfoId = null;
    const pop = document.getElementById('styleInfoPopover');
    if (pop) pop.hidden = true;
    document.querySelectorAll('.style-info-btn.is-open').forEach((b) => b.classList.remove('is-open'));
  }

  function scheduleCloseStyleInfoPopover() {
    clearStyleInfoHideTimer();
    styleInfoHideTimer = setTimeout(() => {
      const pop = document.getElementById('styleInfoPopover');
      if ((pop && pop.matches(':hover')) || document.querySelector('[data-style-info]:hover')) {
        return;
      }
      closeStyleInfoPopover();
    }, 130);
  }

  function openStyleInfoPopover(styleId, anchorEl) {
    const pop = document.getElementById('styleInfoPopover');
    if (!pop || !anchorEl) return;
    clearStyleInfoHideTimer();
    openStyleInfoId = styleId;

    document.querySelectorAll('.style-info-btn.is-open').forEach((b) => b.classList.remove('is-open'));
    anchorEl.classList.add('is-open');

    const info = resolveStyleTrackDetails(styleId);
    let bodyHtml = '';
    if (info.emptyText) {
      bodyHtml = '<p class="style-info-empty">' + escapeHtml(info.emptyText) + '</p>';
    } else {
      bodyHtml =
        '<ul class="style-info-tracks">' +
        info.tracks
          .map(
            (tr) =>
              '<li class="style-info-track-item">' +
              '<span class="style-info-track-name">' +
              escapeHtml(tr.title) +
              '</span>' +
              (tr.duration
                ? '<span class="num-readout style-info-track-dur">' + escapeHtml(tr.duration) + '</span>'
                : '') +
              '</li>'
          )
          .join('') +
        '</ul>';
    }

    pop.innerHTML =
      '<div class="style-info-head">' +
      '<span class="style-info-title">' +
      escapeHtml(info.title) +
      '</span>' +
      (info.countLabel
        ? '<span class="num-readout style-info-count">' + escapeHtml(info.countLabel) + '</span>'
        : '') +
      '</div>' +
      bodyHtml;

    pop.hidden = false;
    const anchorRect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;

    let left = anchorRect.right + 10;
    if (left + popRect.width > vw - margin) {
      left = anchorRect.left - popRect.width - 10;
    }
    if (left < margin) {
      left = clamp(anchorRect.right - popRect.width, margin, Math.max(margin, vw - popRect.width - margin));
    }

    let top = anchorRect.top - 8;
    if (top + popRect.height > vh - margin) {
      top = Math.max(margin, vh - popRect.height - margin);
    }
    if (top < margin) top = margin;

    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function renderProfiles() {
    const list = document.getElementById('profileList');
    if (!list || !state.manifest) return;
    const styleEl = document.getElementById('styleAudioPlayer');
    closeStyleInfoPopover();

    const customHtml = state.customStyleRefs
      .map((item) => {
        const active = item.id === state.activeSliceId;
        const isPlaying = Boolean(
          styleEl && !styleEl.paused && state.activeStylePlaybackId === item.id
        );
        return (
          '<div class="profile-row-wrap' +
          (active ? ' active' : '') +
          '">' +
          '<button type="button" class="profile-select-hit" role="radio" aria-checked="' +
          active +
          '" data-slice="' +
          escapeHtml(item.id) +
          '">' +
          '<span class="profile-select-name">' +
          escapeHtml(item.title) +
          '</span>' +
          '<span class="profile-meta num-readout">' +
          escapeHtml(item.duration_label) +
          '</span>' +
          '</button>' +
          '<button type="button" class="row-icon-btn' +
          (isPlaying ? ' is-playing' : '') +
          '" data-style-play="' +
          escapeHtml(item.id) +
          '" aria-label="' +
          (isPlaying ? 'Pause ' : 'Play ') +
          escapeHtml(item.title) +
          '" title="' +
          (isPlaying ? 'Pause' : 'Play') +
          '">' +
          (isPlaying ? PAUSE_ICON_SVG : PLAY_ICON_SVG) +
          '</button>' +
          '<button type="button" class="row-icon-btn" data-style-remove="' +
          escapeHtml(item.id) +
          '" aria-label="Remove ' +
          escapeHtml(item.title) +
          '" title="Remove">' +
          CLOSE_ICON_SVG +
          '</button>' +
          '<button type="button" class="row-icon-btn style-info-btn" data-style-info="' +
          escapeHtml(item.id) +
          '" aria-label="Tracks in ' +
          escapeHtml(item.title) +
          '">' +
          INFO_ICON_SVG +
          '</button>' +
          '</div>'
        );
      })
      .join('');

    const items = state.manifest.lora_slices.concat([
      {
        id: 'none_base',
        name: 'Base models',
        track_count: 0,
        duration_label: '',
      },
    ]);

    const builtinHtml = items
      .map((sl) => {
        const active = sl.id === state.activeSliceId;
        let meta = '';
        if (sl.id !== 'none_base') {
          meta = sl.track_count === 1 ? sl.duration_label : sl.track_count + ' tracks';
        }
        return (
          '<div class="profile-row-wrap' +
          (active ? ' active' : '') +
          '">' +
          '<button type="button" class="profile-select-hit" role="radio" aria-checked="' +
          active +
          '" data-slice="' +
          escapeHtml(sl.id) +
          '">' +
          '<span class="profile-select-name">' +
          escapeHtml(sl.name) +
          '</span>' +
          (meta ? '<span class="profile-meta num-readout">' + escapeHtml(meta) + '</span>' : '') +
          '</button>' +
          '<button type="button" class="row-icon-btn style-info-btn" data-style-info="' +
          escapeHtml(sl.id) +
          '" aria-label="Tracks in ' +
          escapeHtml(sl.name) +
          '">' +
          INFO_ICON_SVG +
          '</button>' +
          '</div>'
        );
      })
      .join('');

    list.innerHTML = customHtml + builtinHtml;

    list.querySelectorAll('[data-slice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeSliceId = btn.dataset.slice;
        updateModalStatus();
        renderProfiles();
        renderStage();
      });
    });

    list.querySelectorAll('[data-style-info]').forEach((btn) => {
      const styleId = btn.getAttribute('data-style-info');
      btn.addEventListener('mouseenter', () => {
        openStyleInfoPopover(styleId, btn);
      });
      btn.addEventListener('mouseleave', () => {
        scheduleCloseStyleInfoPopover();
      });
      btn.addEventListener('focus', () => {
        openStyleInfoPopover(styleId, btn);
      });
      btn.addEventListener('blur', () => {
        scheduleCloseStyleInfoPopover();
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (openStyleInfoId === styleId) {
          closeStyleInfoPopover();
        } else {
          openStyleInfoPopover(styleId, btn);
        }
      });
    });

    list.querySelectorAll('[data-style-play]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleStylePlayback(btn.getAttribute('data-style-play'));
      });
    });

    list.querySelectorAll('[data-style-remove]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-style-remove');
        const idx = state.customStyleRefs.findIndex((x) => x.id === id);
        if (idx === -1) return;
        const removed = state.customStyleRefs[idx];
        if (state.activeStylePlaybackId === id) {
          if (styleEl) {
            styleEl.pause();
            styleEl.removeAttribute('src');
          }
          state.activeStylePlaybackId = null;
          state.loadedStyleId = null;
        }
        if (removed.objectUrl) {
          URL.revokeObjectURL(removed.objectUrl);
        }
        state.customStyleRefs.splice(idx, 1);
        await deleteStoredUpload(id);
        if (state.activeSliceId === id) {
          state.activeSliceId = state.customStyleRefs.length > 0 ? state.customStyleRefs[0].id : 'psychedailies';
        }
        updateModalStatus();
        renderProfiles();
        syncAllPlayheads();
        renderStage();
      });
    });
  }

  function toggleStylePlayback(styleId) {
    const item = state.customStyleRefs.find((x) => x.id === styleId);
    const styleEl = document.getElementById('styleAudioPlayer');
    if (!item || !styleEl) return;

    if (state.activeStylePlaybackId === styleId && !styleEl.paused) {
      styleEl.pause();
      renderProfiles();
      syncAllPlayheads();
      return;
    }

    pauseOtherPlayers('style');
    state.activeStylePlaybackId = styleId;
    state.activeSliceId = styleId;
    if (state.loadedStyleId !== styleId) {
      styleEl.src = item.objectUrl;
      state.loadedStyleId = styleId;
    }
    styleEl.play().catch(() => {});
    renderProfiles();
    renderStage();
    startPlayheadRaf();
  }

  function renderPromptPresets() {
    const row = document.getElementById('promptPresetRow');
    if (!row || !state.manifest.prompt_presets) return;
    row.innerHTML = state.manifest.prompt_presets
      .map((p) => {
        const active = p.id === state.activePresetId;
        return (
          '<button type="button" class="chip-btn' +
          (active ? ' active' : '') +
          '" data-preset="' +
          escapeHtml(p.id) +
          '">' +
          escapeHtml(p.label) +
          '</button>'
        );
      })
      .join('');

    row.querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = state.manifest.prompt_presets.find((x) => x.id === btn.dataset.preset);
        if (!preset) return;
        state.activePresetId = preset.id;
        if (preset.slice_id) {
          state.activeSliceId = preset.slice_id;
        }
        document.getElementById('promptInput').value = preset.prompt;
        if (preset.bpm) {
          document.getElementById('bpmInput').value = String(preset.bpm);
        }
        updateModalStatus();
        renderProfiles();
        renderPromptPresets();
        renderStage();
      });
    });
  }

  function updateAlbumFilterButton() {
    const btn = document.getElementById('albumFilterBtn');
    const labelEl = document.getElementById('albumFilterLabel');
    if (!btn || !labelEl) return;
    const defs = getAlbumDefs();
    const total = defs.length;
    const checkedCount = defs.filter((d) => state.enabledAlbums.has(d.id)).length;
    if (checkedCount === 0 || checkedCount === total) {
      labelEl.textContent = 'All';
      btn.classList.remove('active');
    } else if (checkedCount === 1) {
      labelEl.textContent = '1 album';
      btn.classList.add('active');
    } else {
      labelEl.textContent = checkedCount + ' albums';
      btn.classList.add('active');
    }
    btn.setAttribute('aria-expanded', String(Boolean(state.albumMenuOpen)));
  }

  function renderAlbumFilterMenu() {
    const menu = document.getElementById('albumFilterMenu');
    if (!menu) return;
    const defs = getAlbumDefs();
    const total = defs.length;
    const checkedCount = defs.filter((d) => state.enabledAlbums.has(d.id)).length;
    const allTracksCount = allPickerTracks().length;
    const allChecked = checkedCount === total;

    const allRowHtml =
      '<label class="album-check-row is-all-row">' +
      '<input type="checkbox" data-album-all="1"' +
      (allChecked ? ' checked' : '') +
      '>' +
      '<span class="album-check-name">All</span>' +
      '<span class="num-readout album-check-count">' +
      allTracksCount +
      '</span>' +
      '</label>' +
      '<div class="album-menu-divider" role="separator"></div>';

    const rowsHtml = defs
      .map((alb) => {
        const isChecked = state.enabledAlbums.has(alb.id);
        return (
          '<label class="album-check-row">' +
          '<input type="checkbox" data-album-check="' +
          escapeHtml(alb.id) +
          '"' +
          (isChecked ? ' checked' : '') +
          '>' +
          '<span class="album-check-name">' +
          escapeHtml(alb.album) +
          '</span>' +
          '<span class="num-readout album-check-count">' +
          escapeHtml(String(alb.track_count || 0)) +
          '</span>' +
          '</label>'
        );
      })
      .join('');

    menu.innerHTML = allRowHtml + rowsHtml;

    const allInput = menu.querySelector('[data-album-all]');
    if (allInput) {
      allInput.indeterminate = checkedCount > 0 && checkedCount < total;
      allInput.addEventListener('change', () => {
        if (checkedCount === total) {
          state.enabledAlbums.clear();
        } else {
          defs.forEach((d) => state.enabledAlbums.add(d.id));
        }
        updateAlbumFilterButton();
        renderAlbumFilterMenu();
        renderTrackList();
      });
    }

    menu.querySelectorAll('[data-album-check]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const id = inp.getAttribute('data-album-check');
        if (inp.checked) {
          state.enabledAlbums.add(id);
        } else {
          state.enabledAlbums.delete(id);
        }
        updateAlbumFilterButton();
        renderAlbumFilterMenu();
        renderTrackList();
      });
    });

    updateAlbumFilterButton();
  }

  function openAlbumMenu() {
    const menu = document.getElementById('albumFilterMenu');
    if (!menu) return;
    state.albumMenuOpen = true;
    renderAlbumFilterMenu();
    menu.hidden = false;
    updateAlbumFilterButton();
  }

  function closeAlbumMenu() {
    const menu = document.getElementById('albumFilterMenu');
    if (!menu) return;
    state.albumMenuOpen = false;
    menu.hidden = true;
    updateAlbumFilterButton();
  }

  function filteredTracks() {
    const q = state.searchQuery.trim().toLowerCase();
    const defs = getAlbumDefs();
    const checkedCount = defs.filter((d) => state.enabledAlbums.has(d.id)).length;
    const filterActive = checkedCount > 0 && checkedCount < defs.length;
    return allPickerTracks().filter((t) => {
      if (filterActive && !state.enabledAlbums.has(t.era)) return false;
      if (!q) return true;
      const hay = [t.title, t.album, t.key_label, t.cluster_label].concat(t.style_tags || []).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderTrackList() {
    const list = document.getElementById('trackList');
    if (!list) return;
    const tracks = filteredTracks();
    if (!state.selectedTrackId || !tracks.some((x) => x.id === state.selectedTrackId)) {
      state.selectedTrackId = tracks.length > 0 ? tracks[0].id : null;
    }
    list.innerHTML = tracks
      .map((t) => {
        const active = t.id === state.selectedTrackId;
        if (t.isCustom) {
          return (
            '<div class="track-row-wrap' +
            (active ? ' active' : '') +
            '">' +
            '<button type="button" class="track-select-hit" role="option" aria-selected="' +
            active +
            '" data-track="' +
            escapeHtml(t.id) +
            '">' +
            '<span class="track-row-title">' +
            escapeHtml(t.title) +
            '</span>' +
            '<span class="num-readout track-row-dur">' +
            escapeHtml(t.duration_label) +
            '</span>' +
            '</button>' +
            '<button type="button" class="row-icon-btn" data-ref-remove="' +
            escapeHtml(t.id) +
            '" aria-label="Remove ' +
            escapeHtml(t.title) +
            '" title="Remove">' +
            CLOSE_ICON_SVG +
            '</button>' +
            '</div>'
          );
        }
        return (
          '<button type="button" class="track-row' +
          (active ? ' active' : '') +
          '" role="option" aria-selected="' +
          active +
          '" data-track="' +
          escapeHtml(t.id) +
          '">' +
          '<span class="track-row-title">' +
          escapeHtml(t.title) +
          '</span>' +
          '<span class="num-readout track-row-dur">' +
          escapeHtml(t.duration_label) +
          '</span>' +
          '</button>'
        );
      })
      .join('');

    list.querySelectorAll('[data-track]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextId = btn.dataset.track;
        const refAudioEl = document.getElementById('refAudioPlayer');
        if (state.selectedTrackId !== nextId && refAudioEl && !refAudioEl.paused) {
          refAudioEl.pause();
        }
        state.selectedTrackId = nextId;
        const tr = findPickerTrack(state.selectedTrackId);
        if (tr) {
          state.windowStartSec = Math.min(
            Math.round(tr.preview_start_sec || 0),
            Math.max(0, Math.floor(tr.duration_sec - 20))
          );
          if (tr.bpm) {
            document.getElementById('bpmInput').value = Math.round(tr.bpm || 120);
          }
        }
        updateModalStatus();
        renderTrackList();
        renderSelectedTrack();
        renderStage();
      });
    });

    list.querySelectorAll('[data-ref-remove]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-ref-remove');
        const idx = state.customRefTracks.findIndex((x) => x.id === id);
        if (idx === -1) return;
        const removed = state.customRefTracks[idx];
        const refAudioEl = document.getElementById('refAudioPlayer');
        if (state.loadedRefTrackId === id && refAudioEl) {
          refAudioEl.pause();
          refAudioEl.removeAttribute('src');
          state.loadedRefTrackId = null;
          state.activeRefPlaybackId = null;
        }
        if (removed.objectUrl) {
          URL.revokeObjectURL(removed.objectUrl);
        }
        state.customRefTracks.splice(idx, 1);
        if (state.customRefTracks.length === 0) {
          state.enabledAlbums.delete('uploaded');
        }
        await deleteStoredUpload(id);
        renderAlbumFilterMenu();
        renderTrackList();
        syncAllPlayheads();
      });
    });

    renderSelectedTrack();
  }

  function renderSelectedTrack() {
    const bar = document.getElementById('selectedRefBar');
    if (!bar) return;
    if (state.inputMode !== 'ref_track' || !state.selectedTrackId) {
      bar.hidden = true;
      return;
    }
    const tr = findPickerTrack(state.selectedTrackId);
    if (!tr) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    document.getElementById('selectedRefTitle').textContent = tr.title;

    const slider = document.getElementById('windowStartRange');
    const maxStart = Math.max(0, Math.floor(tr.duration_sec - 20));
    slider.max = String(maxStart);
    slider.value = String(Math.min(state.windowStartSec, maxStart));
    const winStart = Number(slider.value);
    const winEnd = Math.min(tr.duration_sec, winStart + 20);
    document.getElementById('windowReadout').textContent = fmtSec(winStart) + ' – ' + fmtSec(winEnd);

    const peaks = tr.peaks && tr.peaks.length ? tr.peaks.slice(0, 56) : Array.from({ length: 48 }, () => 45);
    const strip = document.getElementById('waveformStrip');
    strip.innerHTML = peaks
      .map((p, idx) => {
        const posSec = (idx / peaks.length) * tr.duration_sec;
        const inWin = posSec >= winStart && posSec <= winEnd;
        const h = Math.max(10, Math.min(100, p));
        return '<span class="wf-bar' + (inWin ? ' in-window' : '') + '" style="height:' + h + '%"></span>';
      })
      .join('');

    syncAllPlayheads();
  }

  function parseWavDataUriDurationSec(audioUrl) {
    if (typeof audioUrl !== 'string') return 0;
    const prefixMatch = audioUrl.match(/^data:audio\/(?:x-)?wav;base64,/i);
    if (!prefixMatch) return 0;
    try {
      const b64Head = audioUrl.slice(prefixMatch[0].length, prefixMatch[0].length + 256);
      const padLen = b64Head.length - (b64Head.length % 4);
      if (padLen < 64) return 0;
      const bin = atob(b64Head.slice(0, padLen));
      if (bin.length < 44) return 0;
      if (bin.slice(0, 4) !== 'RIFF' || bin.slice(8, 12) !== 'WAVE') return 0;
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      const view = new DataView(bytes.buffer);
      let offset = 12;
      let byteRate = 0;
      let dataBytes = 0;
      while (offset + 8 <= bytes.length) {
        const chunkId = String.fromCharCode(
          bytes[offset],
          bytes[offset + 1],
          bytes[offset + 2],
          bytes[offset + 3]
        );
        const chunkSize = view.getUint32(offset + 4, true);
        if (chunkId === 'fmt ' && offset + 20 <= bytes.length) {
          byteRate = view.getUint32(offset + 16, true);
        } else if (chunkId === 'data') {
          dataBytes = chunkSize;
          break;
        }
        offset += 8 + chunkSize + (chunkSize % 2);
      }
      if (byteRate > 0 && dataBytes > 0) {
        return dataBytes / byteRate;
      }
    } catch (_) {}
    return 0;
  }

  function probeExactAudioDurationSec(audioUrl) {
    return new Promise((resolve) => {
      if (!audioUrl) {
        resolve(0);
        return;
      }
      const wavSec = parseWavDataUriDurationSec(audioUrl);
      if (wavSec > 0) {
        resolve(wavSec);
        return;
      }
      const tempAudio = new Audio();
      let settled = false;
      const finish = (sec) => {
        if (settled) return;
        settled = true;
        tempAudio.removeAttribute('src');
        resolve(Number.isFinite(sec) && sec > 0 ? sec : 0);
      };
      const timer = setTimeout(() => finish(0), 4000);
      tempAudio.preload = 'metadata';
      tempAudio.onloadedmetadata = () => {
        clearTimeout(timer);
        finish(tempAudio.duration);
      };
      tempAudio.onerror = () => {
        clearTimeout(timer);
        finish(0);
      };
      tempAudio.src = audioUrl;
    });
  }

  function buildWaveformBars(seedIdx) {
    let seed = (seedIdx + 1) * 97 + state.activeSliceId.length * 13;
    const bars = [];
    for (let i = 0; i < 32; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const wave = Math.sin((i / 31) * Math.PI);
      const jitter = 0.35 + ((seed % 100) / 100) * 0.65;
      const h = Math.round(18 + wave * jitter * 72);
      bars.push('<span class="lane-wf-bar" style="height:' + h + '%"></span>');
    }
    return bars.join('');
  }

  function renderStage() {
    const grid = document.getElementById('lanesGrid');
    if (!grid || !state.manifest) return;
    const isBase = state.activeSliceId === 'none_base';
    const letters = ['Track A', 'Track B', 'Track C', 'Track D'];
    const laneAudioEl = document.getElementById('laneAudioPlayer');

    grid.innerHTML = state.laneOrder
      .map((laneIdx, displayPos) => {
        const lane = state.manifest.lanes[laneIdx];
        const blind = state.blindShuffle;
        const title = blind ? letters[displayPos] : lane.title;
        const role = blind ? '' : isBase ? lane.base_role : lane.role;
        const rendered = state.laneResults[lane.lane_id];
        const hasAudio = Boolean(rendered && rendered.audio_url);
        const isPlaying = Boolean(
          hasAudio && state.playingLaneId === lane.lane_id && laneAudioEl && !laneAudioEl.paused
        );
        const actualSec = hasAudio
          ? Number(rendered.actual_duration_sec || parseWavDataUriDurationSec(rendered.audio_url) || 0)
          : 0;
        const timeLabel = state.generating
          ? formatGeneratingElapsedLabel(true)
          : hasAudio
            ? actualSec > 0
              ? fmtSec(actualSec)
              : '…'
            : '—';
        const iconSvg = isPlaying ? PAUSE_ICON_SVG : PLAY_ICON_SVG;

        return (
          '<article class="lane-card">' +
          '<div class="lane-head">' +
          '<h3 class="lane-title">' +
          escapeHtml(title) +
          '</h3>' +
          (role ? '<p class="lane-role">' + escapeHtml(role) + '</p>' : '') +
          '</div>' +
          '<div class="lane-player' +
          (state.generating || hasAudio ? ' is-queued' : '') +
          '">' +
          '<button type="button" class="play-circle-btn' +
          (hasAudio ? ' is-ready' : '') +
          '" data-lane-play="' +
          escapeHtml(lane.lane_id) +
          '" data-lane-label="' +
          escapeHtml(title) +
          '"' +
          (hasAudio && !state.generating ? '' : ' disabled') +
          ' aria-label="' +
          (isPlaying ? 'Pause ' : 'Play ') +
          escapeHtml(title) +
          '" title="' +
          (isPlaying ? 'Pause' : 'Play') +
          '">' +
          iconSvg +
          '</button>' +
          '<div class="lane-waveform' +
          (hasAudio && !state.generating ? ' is-scrubbable' : '') +
          '" data-lane-scrub="' +
          escapeHtml(lane.lane_id) +
          '"' +
          (hasAudio && !state.generating
            ? ' role="slider" tabindex="0" aria-label="' +
              escapeHtml(title) +
              ' playhead" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"'
            : ' aria-hidden="true"') +
          '>' +
          buildWaveformBars(laneIdx) +
          '<span class="playhead-cursor" data-lane-cursor="' +
          escapeHtml(lane.lane_id) +
          '" hidden aria-hidden="true"></span>' +
          '</div>' +
          '<span class="lane-time num-readout" data-lane-time="' +
          escapeHtml(lane.lane_id) +
          '" data-default-sec="' +
          escapeHtml(String(actualSec)) +
          '">' +
          escapeHtml(timeLabel) +
          '</span>' +
          '</div>' +
          '</article>'
        );
      })
      .join('');

    grid.querySelectorAll('[data-lane-play]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const laneId = btn.getAttribute('data-lane-play');
        const rendered = state.laneResults[laneId];
        if (!rendered || !rendered.audio_url || !laneAudioEl) return;

        if (state.playingLaneId === laneId && !laneAudioEl.paused) {
          laneAudioEl.pause();
          state.playingLaneId = null;
          syncAllPlayheads();
          return;
        }

        pauseOtherPlayers('lane');
        state.playingLaneId = laneId;
        if (state.activeLaneId !== laneId || laneAudioEl.src !== rendered.audio_url) {
          laneAudioEl.src = rendered.audio_url;
          state.activeLaneId = laneId;
        }
        laneAudioEl.play().catch(() => {
          state.playingLaneId = null;
          syncAllPlayheads();
        });
        startPlayheadRaf();
      });
    });

    grid.querySelectorAll('[data-lane-scrub]').forEach((scrubEl) => {
      const laneId = scrubEl.getAttribute('data-lane-scrub');
      const rendered = state.laneResults[laneId];
      if (!rendered || !rendered.audio_url || state.generating) return;
      attachScrubHandler(scrubEl, (ratio) => {
        if (!laneAudioEl) return;
        if (state.activeLaneId !== laneId) {
          pauseOtherPlayers('lane');
          laneAudioEl.src = rendered.audio_url;
          state.activeLaneId = laneId;
        }
        const total =
          Number.isFinite(laneAudioEl.duration) && laneAudioEl.duration > 0
            ? laneAudioEl.duration
            : rendered.actual_duration_sec || parseWavDataUriDurationSec(rendered.audio_url) || 3;
        try {
          laneAudioEl.currentTime = ratio * total;
        } catch (_) {}
        syncAllPlayheads();
      });
    });

    syncAllPlayheads();
  }

  function attachScrubHandler(el, onScrub) {
    if (!el) return;
    let dragging = false;

    function applyClientX(clientX) {
      const rect = el.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      onScrub(ratio);
    }

    el.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      dragging = true;
      try {
        el.setPointerCapture(e.pointerId);
      } catch (_) {}
      applyClientX(e.clientX);
    });

    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      applyClientX(e.clientX);
    });

    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      try {
        el.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }

    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);

    el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const nowPct = Number(el.getAttribute('aria-valuenow') || 0) / 100;
      const step = e.key === 'ArrowRight' ? 0.05 : -0.05;
      onScrub(clamp(nowPct + step, 0, 1));
    });
  }

  function syncAllPlayheads() {
    // 1. Reference Track Playhead & Icon
    const refEl = document.getElementById('refAudioPlayer');
    const refBtn = document.getElementById('previewPlayBtn');
    const refCursor = document.getElementById('refPlayheadCursor');
    const refTimeEl = document.getElementById('refTimeReadout');
    const refScrubStage = document.getElementById('waveformScrubStage');
    const tr = state.selectedTrackId ? findPickerTrack(state.selectedTrackId) : null;

    if (refBtn && tr) {
      const refPlaying = Boolean(refEl && !refEl.paused && state.loadedRefTrackId === tr.id);
      refBtn.innerHTML = refPlaying ? PAUSE_ICON_SVG : PLAY_ICON_SVG;
      refBtn.setAttribute('aria-label', (refPlaying ? 'Pause ' : 'Play ') + tr.title);
      refBtn.setAttribute('title', refPlaying ? 'Pause' : 'Play');

      const refLoadedForSelected = Boolean(refEl && state.loadedRefTrackId === tr.id && refEl.src);
      const totalDur =
        refLoadedForSelected && Number.isFinite(refEl.duration) && refEl.duration > 0
          ? refEl.duration
          : tr.duration_sec || 30;
      const curSec = refLoadedForSelected ? refEl.currentTime || 0 : state.windowStartSec || 0;
      const ratio = totalDur > 0 ? clamp(curSec / totalDur, 0, 1) : 0;
      const showRefPlayhead = Boolean(
        refLoadedForSelected && (!refEl.paused || curSec > 0 || state.activeRefPlaybackId === tr.id)
      );

      if (refTimeEl) {
        refTimeEl.textContent = fmtSec(curSec) + ' / ' + fmtSec(totalDur);
      }
      if (refScrubStage) {
        refScrubStage.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      }
      if (refCursor) {
        refCursor.hidden = !showRefPlayhead;
        refCursor.style.left = (ratio * 100).toFixed(2) + '%';
      }
      const bars = document.querySelectorAll('#waveformStrip .wf-bar');
      if (bars.length > 0) {
        const playedIdx = showRefPlayhead ? Math.floor(ratio * bars.length) : -1;
        bars.forEach((b, idx) => {
          b.classList.toggle('is-played', idx <= playedIdx);
        });
      }
    }

    // 2. Uploaded Style Reference Playhead & Row Icons
    const styleEl = document.getElementById('styleAudioPlayer');
    const styleBar = document.getElementById('stylePlaybackBar');
    const styleTitleEl = document.getElementById('stylePlaybackTitle');
    const styleFill = document.getElementById('styleScrubFill');
    const styleHead = document.getElementById('styleScrubPlayhead');
    const styleTimeEl = document.getElementById('styleTimeReadout');
    const styleScrubTrack = document.getElementById('styleScrubTrack');
    const activeStyleItem = state.activeStylePlaybackId
      ? state.customStyleRefs.find((x) => x.id === state.activeStylePlaybackId)
      : null;

    if (styleBar) {
      if (activeStyleItem && styleEl && state.loadedStyleId === activeStyleItem.id) {
        styleBar.hidden = false;
        if (styleTitleEl) styleTitleEl.textContent = activeStyleItem.title;
        const totalStyleDur =
          Number.isFinite(styleEl.duration) && styleEl.duration > 0
            ? styleEl.duration
            : activeStyleItem.duration_sec || 30;
        const curStyleSec = styleEl.currentTime || 0;
        const sRatio = totalStyleDur > 0 ? clamp(curStyleSec / totalStyleDur, 0, 1) : 0;
        const pctStr = (sRatio * 100).toFixed(2) + '%';
        if (styleFill) styleFill.style.width = pctStr;
        if (styleHead) styleHead.style.left = pctStr;
        if (styleScrubTrack) styleScrubTrack.setAttribute('aria-valuenow', String(Math.round(sRatio * 100)));
        if (styleTimeEl) styleTimeEl.textContent = fmtSec(curStyleSec) + ' / ' + fmtSec(totalStyleDur);
      } else {
        styleBar.hidden = true;
      }
    }

    document.querySelectorAll('[data-style-play]').forEach((btn) => {
      const id = btn.getAttribute('data-style-play');
      const item = state.customStyleRefs.find((x) => x.id === id);
      const playing = Boolean(styleEl && !styleEl.paused && state.activeStylePlaybackId === id);
      btn.classList.toggle('is-playing', playing);
      btn.innerHTML = playing ? PAUSE_ICON_SVG : PLAY_ICON_SVG;
      if (item) {
        btn.setAttribute('aria-label', (playing ? 'Pause ' : 'Play ') + item.title);
        btn.setAttribute('title', playing ? 'Pause' : 'Play');
      }
    });

    // 3. Audition Engine Lanes Playhead & Icons
    const laneEl = document.getElementById('laneAudioPlayer');
    document.querySelectorAll('[data-lane-play]').forEach((btn) => {
      const laneId = btn.getAttribute('data-lane-play');
      const label = btn.getAttribute('data-lane-label') || 'track';
      const isPlaying = Boolean(laneEl && !laneEl.paused && state.playingLaneId === laneId);
      btn.innerHTML = isPlaying ? PAUSE_ICON_SVG : PLAY_ICON_SVG;
      btn.setAttribute('aria-label', (isPlaying ? 'Pause ' : 'Play ') + label);
      btn.setAttribute('title', isPlaying ? 'Pause' : 'Play');

      const cursor = document.querySelector('[data-lane-cursor="' + laneId + '"]');
      const scrubWrap = document.querySelector('[data-lane-scrub="' + laneId + '"]');
      const timeSpan = document.querySelector('[data-lane-time="' + laneId + '"]');
      const isActiveLane = Boolean(laneEl && state.activeLaneId === laneId && laneEl.src && !state.generating);

      if (isActiveLane) {
        const fallbackSec = Number(timeSpan ? timeSpan.getAttribute('data-default-sec') : 3) || 3;
        const totalLaneDur =
          Number.isFinite(laneEl.duration) && laneEl.duration > 0 ? laneEl.duration : fallbackSec;
        const curLaneSec = laneEl.currentTime || 0;
        const lRatio = totalLaneDur > 0 ? clamp(curLaneSec / totalLaneDur, 0, 1) : 0;
        const showLaneHead = !laneEl.paused || curLaneSec > 0;

        if (cursor) {
          cursor.hidden = !showLaneHead;
          cursor.style.left = (lRatio * 100).toFixed(2) + '%';
        }
        if (scrubWrap) {
          scrubWrap.setAttribute('aria-valuenow', String(Math.round(lRatio * 100)));
          const lBars = scrubWrap.querySelectorAll('.lane-wf-bar');
          const playedIdx = showLaneHead ? Math.floor(lRatio * lBars.length) : -1;
          lBars.forEach((b, idx) => {
            b.classList.toggle('is-played', idx <= playedIdx);
          });
        }
        if (timeSpan && showLaneHead) {
          timeSpan.textContent = fmtSec(curLaneSec) + ' / ' + fmtSec(totalLaneDur);
        }
      } else {
        if (cursor) cursor.hidden = true;
        if (scrubWrap) {
          scrubWrap.querySelectorAll('.lane-wf-bar.is-played').forEach((b) => b.classList.remove('is-played'));
        }
      }
    });
  }

  function isAnyAudioPlaying() {
    const refEl = document.getElementById('refAudioPlayer');
    const styleEl = document.getElementById('styleAudioPlayer');
    const laneEl = document.getElementById('laneAudioPlayer');
    return Boolean(
      (refEl && !refEl.paused) || (styleEl && !styleEl.paused) || (laneEl && !laneEl.paused)
    );
  }

  function startPlayheadRaf() {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    function step() {
      syncAllPlayheads();
      if (isAnyAudioPlaying()) {
        state.rafId = requestAnimationFrame(step);
      } else {
        state.rafId = 0;
      }
    }
    state.rafId = requestAnimationFrame(step);
  }

  const SILENT_WAV_DATA_URI =
    'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQIAAAAAAA==';
  const GENERATE_TIMEOUT_MS = 600000;

  function clearPretrainPoll() {
    if (state.pretrainPollTimerId) {
      clearTimeout(state.pretrainPollTimerId);
      state.pretrainPollTimerId = null;
    }
  }

  async function refreshPretrainStatus() {
    if (!isModalReady()) {
      clearPretrainPoll();
      state.pretrainStatus = null;
      updateModalStatus();
      return;
    }
    try {
      const res = await fetch(buildEndpointRouteUrl(state.modalEndpoint, '/pretrain/status'), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + state.modalPasskey },
      });
      if (res.status === 404) {
        state.pretrainStatus = {
          state: 'idle',
          profiles_completed: [],
          profiles_total: 5,
          detail: 'Redeploy Modal worker (git pull && .venv/bin/modal deploy backends/modal_worker.py) to enable 1-click pre-training.',
        };
        updateModalStatus();
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.pretrain) {
        state.pretrainStatus = data.pretrain;
        updateModalStatus();
        if (data.pretrain.state === 'queued' || data.pretrain.state === 'running') {
          clearPretrainPoll();
          state.pretrainPollTimerId = setTimeout(refreshPretrainStatus, 5000);
        }
      }
    } catch (_) {}
  }

  async function triggerModalPretrain() {
    if (!isModalReady() || state.pretrainSubmitting) return;
    const errEl = document.getElementById('modalError');
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = '';
    }
    state.pretrainSubmitting = true;
    updateModalStatus();

    const st = state.pretrainStatus;
    const doneCount = st && Array.isArray(st.profiles_completed) ? st.profiles_completed.length : 0;
    const totalCount = st && st.profiles_total ? st.profiles_total : 5;
    const force = doneCount >= totalCount;

    try {
      const res = await fetch(buildEndpointRouteUrl(state.modalEndpoint, '/pretrain'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + state.modalPasskey,
        },
        body: JSON.stringify({ force: force }),
      });
      state.pretrainSubmitting = false;
      if (res.status === 401 || res.status === 403) {
        state.modalAuthError = true;
        openModalPopover('Invalid passkey.', false);
        return;
      }
      if (res.status === 404) {
        openModalPopover('Run git pull && .venv/bin/modal deploy backends/modal_worker.py first.', false);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        openModalPopover((data && (data.error || data.detail)) || 'Could not start pre-training (' + res.status + ').', false);
        return;
      }
      if (data.pretrain) {
        state.pretrainStatus = data.pretrain;
      }
      updateModalStatus();
      clearPretrainPoll();
      state.pretrainPollTimerId = setTimeout(refreshPretrainStatus, 3500);
    } catch (_) {
      state.pretrainSubmitting = false;
      openModalPopover('Could not reach Modal endpoint.', false);
    }
  }

  function unlockLaneAudioGesture() {
    const laneAudioEl = document.getElementById('laneAudioPlayer');
    if (!laneAudioEl) return;
    pauseOtherPlayers('lane');
    try {
      laneAudioEl.muted = true;
      laneAudioEl.src = SILENT_WAV_DATA_URI;
      const p = laneAudioEl.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          laneAudioEl.pause();
          laneAudioEl.muted = false;
        }).catch(() => {
          laneAudioEl.muted = false;
        });
      } else {
        laneAudioEl.pause();
        laneAudioEl.muted = false;
      }
    } catch (_) {
      laneAudioEl.muted = false;
    }
  }

  function startGeneratingTimer() {
    stopGeneratingTimer();
    state.generateStartedAt = Date.now();
    state.generateTimerId = setInterval(() => {
      if (!state.generating) {
        stopGeneratingTimer();
        return;
      }
      updateModalStatus();
      const label = formatGeneratingElapsedLabel(true);
      document.querySelectorAll('[data-lane-time]').forEach((el) => {
        el.textContent = label;
      });
    }, 500);
  }

  function stopGeneratingTimer() {
    if (state.generateTimerId) {
      clearInterval(state.generateTimerId);
      state.generateTimerId = 0;
    }
  }

  async function runModalGeneration() {
    if (!isModalReady()) {
      openModalPopover('', true);
      return;
    }
    if (state.generating) return;

    const laneAudioEl = document.getElementById('laneAudioPlayer');
    if (laneAudioEl && !laneAudioEl.paused) {
      laneAudioEl.pause();
    }
    pauseOtherPlayers('none');
    state.playingLaneId = null;
    state.activeLaneId = null;
    state.modalErrorText = '';
    state.modalAuthError = false;
    state.generating = true;
    startGeneratingTimer();
    updateModalStatus();
    renderStage();

    let refPayload = null;
    let customRefClipB64 = '';
    if (state.inputMode === 'ref_track' && state.selectedTrackId) {
      const tr = findPickerTrack(state.selectedTrackId);
      if (tr) {
        refPayload = {
          id: tr.id,
          title: tr.title,
          stream_url: tr.isCustom ? '' : tr.stream_url || '',
          window_start_sec: state.windowStartSec,
          window_sec: 20,
        };
        if (tr.isCustom) {
          customRefClipB64 = await extractCustomRefWindowB64(tr, state.windowStartSec, 20);
          if (customRefClipB64) {
            refPayload.audio_b64 = customRefClipB64;
            refPayload.audio_mime = 'audio/wav';
          }
        }
      }
    }

    const customStyle = state.customStyleRefs.find((x) => x.id === state.activeSliceId) || null;

    const payload = {
      slice_id: state.activeSliceId,
      input_mode: state.inputMode,
      prompt: document.getElementById('promptInput').value.trim(),
      bpm: Number(document.getElementById('bpmInput').value || 128),
      duration_sec: Number(document.getElementById('durationSelect').value || 45),
      reference_track: refPayload,
    };

    if (customStyle && customStyle.clipB64) {
      payload.reference_audio_b64 = customStyle.clipB64;
      payload.reference_audio_name = customStyle.fileName;
      payload.reference_audio_mime = customStyle.clipMime || customStyle.mimeType || 'audio/mpeg';
    } else if (customRefClipB64) {
      payload.reference_audio_b64 = customRefClipB64;
      payload.reference_audio_name = refPayload ? refPayload.title + '.wav' : 'reference.wav';
      payload.reference_audio_mime = 'audio/wav';
    }

    const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = abortCtrl
      ? setTimeout(() => {
          abortCtrl.abort();
        }, GENERATE_TIMEOUT_MS)
      : 0;
    let autoPlayLane = null;

    try {
      const res = await fetch(buildGenerateUrl(state.modalEndpoint), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + state.modalPasskey,
        },
        body: JSON.stringify(payload),
        signal: abortCtrl ? abortCtrl.signal : undefined,
      });

      if (res.status === 401 || res.status === 403) {
        state.modalAuthError = true;
        openModalPopover('Invalid passkey.', false);
        return;
      }
      if (!res.ok) {
        let errDetail = '';
        try {
          const errJson = await res.json();
          if (errJson && typeof errJson.error === 'string') {
            errDetail = errJson.error;
          } else if (
            res.status === 422 &&
            errJson &&
            Array.isArray(errJson.detail) &&
            errJson.detail.some((d) => d && Array.isArray(d.loc) && d.loc[1] === 'req')
          ) {
            errDetail = 'Update Modal worker: git pull && .venv/bin/modal deploy backends/modal_worker.py';
          }
        } catch (_) {}
        state.modalAuthError = false;
        openModalPopover(errDetail || 'Modal error (' + res.status + ').', false);
        return;
      }

      const data = await res.json();
      if (data && Array.isArray(data.profiles_ready)) {
        state.pretrainStatus = Object.assign({}, state.pretrainStatus || {}, {
          profiles_completed: data.profiles_ready,
          profiles_total: 5,
        });
      }
      const nextResults = {};
      if (data && Array.isArray(data.lanes)) {
        data.lanes.forEach((item) => {
          if (item && item.lane_id) {
            const wavSec = parseWavDataUriDurationSec(item.audio_url);
            item.actual_duration_sec = wavSec > 0
              ? wavSec
              : (data && Array.isArray(data.profiles_ready) && typeof item.duration_sec === 'number' ? item.duration_sec : 0);
            nextResults[item.lane_id] = item;
            if (!wavSec && item.audio_url) {
              probeExactAudioDurationSec(item.audio_url).then((measured) => {
                if (measured > 0 && state.laneResults[item.lane_id] === item) {
                  item.actual_duration_sec = measured;
                  renderStage();
                }
              });
            }
          }
        });
      }
      state.laneResults = nextResults;

      const firstLaneDef = state.manifest && state.manifest.lanes && state.manifest.lanes[state.laneOrder[0]];
      if (firstLaneDef && nextResults[firstLaneDef.lane_id] && nextResults[firstLaneDef.lane_id].audio_url) {
        autoPlayLane = nextResults[firstLaneDef.lane_id];
      }
    } catch (err) {
      const timedOut = Boolean(err && err.name === 'AbortError');
      state.modalAuthError = false;
      openModalPopover(
        timedOut
          ? 'GPU wake-up timed out (120s). Tap Generate again now that the container is warm.'
          : 'Could not reach Modal endpoint.',
        false
      );
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      stopGeneratingTimer();
      state.generating = false;
      updateModalStatus();
      renderStage();

      if (autoPlayLane && laneAudioEl) {
        state.activeLaneId = autoPlayLane.lane_id;
        state.playingLaneId = autoPlayLane.lane_id;
        laneAudioEl.muted = false;
        laneAudioEl.src = autoPlayLane.audio_url;
        laneAudioEl
          .play()
          .then(() => {
            startPlayheadRaf();
          })
          .catch(() => {
            state.playingLaneId = null;
            syncAllPlayheads();
          });
        syncAllPlayheads();
      }
    }
  }

  function wireControls() {
    const promptBtn = document.getElementById('modePromptOnlyBtn');
    const refBtn = document.getElementById('modeRefTrackBtn');
    const picker = document.getElementById('refPickerPanel');
    const modalStatusBtn = document.getElementById('modalStatusBtn');
    const modalPopover = document.getElementById('modalPopover');
    const modalSaveBtn = document.getElementById('modalSaveBtn');
    const modalClearBtn = document.getElementById('modalClearBtn');
    const epInput = document.getElementById('modalEndpointInput');
    const pkInput = document.getElementById('modalPasskeyInput');
    const laneAudioEl = document.getElementById('laneAudioPlayer');

    if (laneAudioEl) {
      laneAudioEl.addEventListener('timeupdate', syncAllPlayheads);
      laneAudioEl.addEventListener('loadedmetadata', syncAllPlayheads);
      laneAudioEl.addEventListener('pause', syncAllPlayheads);
      laneAudioEl.addEventListener('play', startPlayheadRaf);
      laneAudioEl.addEventListener('ended', () => {
        state.playingLaneId = null;
        syncAllPlayheads();
      });
    }

    modalStatusBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (modalPopover.hidden) {
        openModalPopover('', false);
      } else {
        closeModalPopover();
      }
    });

    function saveModalCredentials() {
      const check = validateModalUrl(epInput.value);
      const passkey = pkInput.value.trim();
      const errEl = document.getElementById('modalError');
      if (!check.ok) {
        errEl.textContent = check.error;
        errEl.hidden = false;
        epInput.focus();
        return;
      }
      if (!passkey) {
        errEl.textContent = 'Enter your passkey.';
        errEl.hidden = false;
        pkInput.focus();
        return;
      }

      state.modalEndpoint = check.normalized;
      state.modalPasskey = passkey;
      state.modalErrorText = '';
      state.modalAuthError = false;
      try {
        localStorage.setItem(LS_ENDPOINT_KEY, state.modalEndpoint);
        localStorage.setItem(LS_PASSKEY_KEY, state.modalPasskey);
      } catch (_) {}

      const shouldRun = state.pendingGenerateAfterSave;
      closeModalPopover();
      updateModalStatus();
      refreshPretrainStatus();
      if (shouldRun) {
        runModalGeneration();
      }
    }

    modalSaveBtn.addEventListener('click', saveModalCredentials);
    const pretrainBtn = document.getElementById('pretrainTriggerBtn');
    if (pretrainBtn) {
      pretrainBtn.addEventListener('click', triggerModalPretrain);
    }
    [epInput, pkInput].forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveModalCredentials();
        }
      });
    });

    modalClearBtn.addEventListener('click', () => {
      clearPretrainPoll();
      state.modalEndpoint = '';
      state.modalPasskey = '';
      state.modalErrorText = '';
      state.modalAuthError = false;
      state.pretrainStatus = null;
      try {
        localStorage.removeItem(LS_ENDPOINT_KEY);
        localStorage.removeItem(LS_PASSKEY_KEY);
      } catch (_) {}
      closeModalPopover();
      updateModalStatus();
    });

    const generateBtn = document.getElementById('generateAllBtn');
    document.addEventListener('click', (e) => {
      if (
        !modalPopover.hidden &&
        !modalPopover.contains(e.target) &&
        !modalStatusBtn.contains(e.target) &&
        !generateBtn.contains(e.target)
      ) {
        closeModalPopover();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modalPopover.hidden) {
        closeModalPopover();
        modalStatusBtn.focus();
      }
    });

    function setMode(mode) {
      state.inputMode = mode;
      const isPrompt = mode === 'prompt_only';
      promptBtn.classList.toggle('active', isPrompt);
      promptBtn.setAttribute('aria-selected', String(isPrompt));
      refBtn.classList.toggle('active', !isPrompt);
      refBtn.setAttribute('aria-selected', String(!isPrompt));
      picker.hidden = isPrompt;
      if (isPrompt && state.albumMenuOpen) {
        closeAlbumMenu();
      }
      updateModalStatus();
      renderSelectedTrack();
      renderStage();
    }

    promptBtn.addEventListener('click', () => setMode('prompt_only'));
    refBtn.addEventListener('click', () => setMode('ref_track'));

    const styleInfoPop = document.getElementById('styleInfoPopover');
    if (styleInfoPop) {
      styleInfoPop.addEventListener('mouseenter', () => {
        clearStyleInfoHideTimer();
      });
      styleInfoPop.addEventListener('mouseleave', () => {
        scheduleCloseStyleInfoPopover();
      });
      document.addEventListener('click', (e) => {
        if (
          !styleInfoPop.hidden &&
          !styleInfoPop.contains(e.target) &&
          !e.target.closest('[data-style-info]')
        ) {
          closeStyleInfoPopover();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !styleInfoPop.hidden) {
          closeStyleInfoPopover();
        }
      });
      window.addEventListener(
        'scroll',
        () => {
          if (styleInfoPop.hidden || !openStyleInfoId) return;
          const anchor = document.querySelector('[data-style-info="' + openStyleInfoId + '"]');
          if (anchor) {
            openStyleInfoPopover(openStyleInfoId, anchor);
          } else {
            closeStyleInfoPopover();
          }
        },
        { passive: true }
      );
    }

    const albumAnchor = document.getElementById('albumDropdownAnchor');
    const albumFilterBtn = document.getElementById('albumFilterBtn');
    const albumFilterMenu = document.getElementById('albumFilterMenu');

    if (albumFilterBtn) {
      albumFilterBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.albumMenuOpen) {
          closeAlbumMenu();
        } else {
          openAlbumMenu();
        }
      });
    }

    document.addEventListener('click', (e) => {
      if (
        state.albumMenuOpen &&
        albumAnchor &&
        !albumAnchor.contains(e.target)
      ) {
        closeAlbumMenu();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.albumMenuOpen) {
        closeAlbumMenu();
        if (albumFilterBtn) albumFilterBtn.focus();
      }
    });

    const uploadRefBtn = document.getElementById('uploadRefTrackBtn');
    const refFileInput = document.getElementById('refTrackFileInput');
    if (uploadRefBtn && refFileInput) {
      uploadRefBtn.addEventListener('click', () => {
        refFileInput.value = '';
        refFileInput.click();
      });
      refFileInput.addEventListener('change', async () => {
        const file = refFileInput.files && refFileInput.files[0];
        if (!file) return;
        const item = await analyzeAndPackAudioFile(file, 'ref_track');
        state.customRefTracks.unshift(item);
        state.enabledAlbums.add('uploaded');
        await putStoredUpload(item);
        state.selectedTrackId = item.id;
        state.windowStartSec = 0;
        if (state.inputMode !== 'ref_track') {
          setMode('ref_track');
        }
        renderAlbumFilterMenu();
        renderTrackList();
        renderSelectedTrack();
        renderStage();
      });
    }

    const uploadStyleBtn = document.getElementById('uploadStyleMp3Btn');
    const styleFileInput = document.getElementById('styleMp3FileInput');
    if (uploadStyleBtn && styleFileInput) {
      uploadStyleBtn.addEventListener('click', () => {
        styleFileInput.value = '';
        styleFileInput.click();
      });
      styleFileInput.addEventListener('change', async () => {
        const file = styleFileInput.files && styleFileInput.files[0];
        if (!file) return;
        const item = await analyzeAndPackAudioFile(file, 'style_ref');
        state.customStyleRefs.unshift(item);
        await putStoredUpload(item);
        state.activeSliceId = item.id;
        state.activePresetId = null;
        updateModalStatus();
        renderProfiles();
        renderPromptPresets();
        renderStage();
      });
    }

    const styleAudioEl = document.getElementById('styleAudioPlayer');
    const styleScrubTrack = document.getElementById('styleScrubTrack');
    if (styleAudioEl) {
      styleAudioEl.addEventListener('timeupdate', syncAllPlayheads);
      styleAudioEl.addEventListener('loadedmetadata', syncAllPlayheads);
      styleAudioEl.addEventListener('pause', syncAllPlayheads);
      styleAudioEl.addEventListener('play', startPlayheadRaf);
      styleAudioEl.addEventListener('ended', () => {
        syncAllPlayheads();
      });
    }
    attachScrubHandler(styleScrubTrack, (ratio) => {
      const item = state.activeStylePlaybackId
        ? state.customStyleRefs.find((x) => x.id === state.activeStylePlaybackId)
        : null;
      if (!styleAudioEl || !item) return;
      const total =
        Number.isFinite(styleAudioEl.duration) && styleAudioEl.duration > 0
          ? styleAudioEl.duration
          : item.duration_sec || 30;
      try {
        styleAudioEl.currentTime = ratio * total;
      } catch (_) {}
      syncAllPlayheads();
    });

    document.getElementById('trackSearchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderTrackList();
    });

    document.getElementById('windowStartRange').addEventListener('input', (e) => {
      state.windowStartSec = Number(e.target.value);
      renderSelectedTrack();
    });

    document.getElementById('durationSelect').addEventListener('change', () => {
      updateModalStatus();
      renderStage();
    });

    const audioEl = document.getElementById('refAudioPlayer');
    const playBtn = document.getElementById('previewPlayBtn');
    const refScrubStage = document.getElementById('waveformScrubStage');

    function ensureRefTrackLoaded(tr, initialSeekSec) {
      if (!audioEl || !tr) return;
      if (state.loadedRefTrackId === tr.id && audioEl.src) return;
      const primaryUrl = tr.isCustom ? tr.objectUrl : tr.stream_url || tr.preview_url || '';
      const fallbackUrl = !tr.isCustom && tr.stream_url && tr.preview_url ? tr.preview_url : '';
      state.loadedRefTrackId = tr.id;
      state.activeRefPlaybackId = tr.id;
      audioEl.dataset.fallbackUrl = fallbackUrl;
      audioEl.dataset.pendingSeek =
        typeof initialSeekSec === 'number' && initialSeekSec > 0 ? String(initialSeekSec) : '';
      audioEl.src = primaryUrl;
    }

    if (audioEl) {
      audioEl.addEventListener('loadedmetadata', () => {
        const pending = Number(audioEl.dataset.pendingSeek || 0);
        if (pending > 0 && Number.isFinite(audioEl.duration) && audioEl.duration > pending + 2) {
          try {
            audioEl.currentTime = pending;
          } catch (_) {}
        }
        audioEl.dataset.pendingSeek = '';
        syncAllPlayheads();
      });
      audioEl.addEventListener('error', () => {
        const fb = audioEl.dataset.fallbackUrl || '';
        if (fb && audioEl.src !== fb) {
          audioEl.dataset.fallbackUrl = '';
          audioEl.dataset.pendingSeek = '';
          audioEl.src = fb;
          if (state.activeRefPlaybackId === state.loadedRefTrackId) {
            audioEl.play().catch(() => {});
          }
        }
      });
      audioEl.addEventListener('timeupdate', syncAllPlayheads);
      audioEl.addEventListener('pause', syncAllPlayheads);
      audioEl.addEventListener('play', startPlayheadRaf);
      audioEl.addEventListener('ended', () => {
        syncAllPlayheads();
      });
    }

    playBtn.addEventListener('click', () => {
      const tr = findPickerTrack(state.selectedTrackId);
      if (!tr || !audioEl) return;
      if (state.loadedRefTrackId === tr.id && !audioEl.paused) {
        audioEl.pause();
        syncAllPlayheads();
        return;
      }
      pauseOtherPlayers('ref');
      state.activeRefPlaybackId = tr.id;
      ensureRefTrackLoaded(tr, state.windowStartSec);
      audioEl.play().catch(() => {});
      startPlayheadRaf();
    });

    attachScrubHandler(refScrubStage, (ratio) => {
      const tr = findPickerTrack(state.selectedTrackId);
      if (!tr || !audioEl) return;
      if (state.loadedRefTrackId !== tr.id || !audioEl.src) {
        pauseOtherPlayers('ref');
        ensureRefTrackLoaded(tr, 0);
      }
      const total =
        Number.isFinite(audioEl.duration) && audioEl.duration > 0
          ? audioEl.duration
          : tr.duration_sec || 30;
      const targetSec = ratio * total;
      if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
        try {
          audioEl.currentTime = targetSec;
        } catch (_) {}
      } else {
        audioEl.dataset.pendingSeek = String(targetSec);
      }
      state.activeRefPlaybackId = tr.id;
      syncAllPlayheads();
    });

    const blindBtn = document.getElementById('blindToggleBtn');
    blindBtn.addEventListener('click', () => {
      state.blindShuffle = !state.blindShuffle;
      blindBtn.setAttribute('aria-pressed', String(state.blindShuffle));
      blindBtn.classList.toggle('active', state.blindShuffle);
      if (state.blindShuffle) {
        state.laneOrder = [0, 1, 2, 3].sort(() => Math.random() - 0.5);
      } else {
        state.laneOrder = [0, 1, 2, 3];
      }
      renderStage();
    });

    document.getElementById('promptInput').addEventListener('input', () => {
      if (state.activePresetId) {
        state.activePresetId = null;
        renderPromptPresets();
      }
    });

    document.getElementById('generateAllBtn').addEventListener('click', () => {
      if (isModalReady() && !state.generating) {
        unlockLaneAudioGesture();
      }
      runModalGeneration();
    });
  }

  function initThemeControl() {
    const themeBtn = document.getElementById('theme-toggle-btn');
    const mediaQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const THEME_LABELS = {
      auto: 'Theme: Auto (system)',
      dark: 'Theme: Dark',
      light: 'Theme: Light',
    };
    let themeMode = 'auto';
    try {
      const stored = localStorage.getItem('studio_theme_mode') || localStorage.getItem('gm3_theme_mode');
      if (stored === 'auto' || stored === 'dark' || stored === 'light') {
        themeMode = stored;
      }
    } catch (_) {}

    function applyTheme(mode) {
      themeMode = mode;
      const isDark = mode === 'dark' || (mode === 'auto' && Boolean(mediaQuery && mediaQuery.matches));
      if (isDark) {
        document.documentElement.setAttribute('data-theme', 'dark');
      } else {
        document.documentElement.removeAttribute('data-theme');
      }
      document.documentElement.setAttribute('data-theme-mode', mode);
      if (themeBtn) {
        themeBtn.setAttribute('data-theme-mode', mode);
        const label = THEME_LABELS[mode] || THEME_LABELS.auto;
        themeBtn.setAttribute('aria-label', label);
        themeBtn.setAttribute('title', label);
      }
    }

    applyTheme(themeMode);

    if (mediaQuery) {
      const onSchemeChange = () => {
        if (themeMode === 'auto') {
          applyTheme('auto');
        }
      };
      if (mediaQuery.addEventListener) {
        mediaQuery.addEventListener('change', onSchemeChange);
      } else if (mediaQuery.addListener) {
        mediaQuery.addListener(onSchemeChange);
      }
    }

    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        const next = themeMode === 'auto' ? 'dark' : themeMode === 'dark' ? 'light' : 'auto';
        try {
          if (next === 'auto') {
            localStorage.removeItem('studio_theme_mode');
            localStorage.removeItem('gm3_theme_mode');
          } else {
            localStorage.setItem('studio_theme_mode', next);
            localStorage.setItem('gm3_theme_mode', next);
          }
        } catch (_) {}
        applyTheme(next);
      });
    }
  }

  initThemeControl();
  loadStoredModalConfig();

  Promise.all([
    fetch('./manifests/studio_manifest.json').then((r) => r.json()),
    loadStoredUploads(),
  ]).then(([manifest]) => {
    state.manifest = manifest;
    manifest.picker_albums.forEach((a) => {
      state.enabledAlbums.add(a.id);
    });
    if (state.customRefTracks.length > 0) {
      state.enabledAlbums.add('uploaded');
    }
    updateModalStatus();
    renderProfiles();
    renderPromptPresets();
    renderAlbumFilterMenu();
    renderTrackList();
    renderStage();
    wireControls();
    if (isModalReady()) {
      refreshPretrainStatus();
    }
  });
})();
