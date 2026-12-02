(function () {
  const LS_ENDPOINT_KEY = 'studio_modal_endpoint';
  const LS_PASSKEY_KEY = 'studio_modal_passkey';
  const LS_HF_TOKEN_KEY = 'studio_hf_token';
  const LS_ACTIVE_JOB_KEY = 'studio_active_job_id';
  const LS_ENABLED_LANES_KEY = 'studio_enabled_lanes_v1';
  const LS_EVAL_CURATION_KEY = 'studio_eval_curation_v1';
  const LS_ACTIVE_EVAL_KEY = 'studio_active_eval_id';
  const LS_ACTIVE_VIEW_KEY = 'studio_active_view_v1';

  const DEFAULT_ENABLED_LANES = [
    'lane_1_acestep_lora',
    'lane_3_zero_shot_dual',
    'lane_4_musicgen_style',
  ];

  const state = {
    manifest: null,
    activeView: 'audition', // 'audition' | 'eval'
    activeSliceId: 'psychedailies',
    activePresetId: 'psychedailies_breaks',
    modalEndpoint: '',
    modalPasskey: '',
    modalHfToken: '',
    modalErrorText: '',
    modalAuthError: false,
    pendingGenerateAfterSave: false,
    pendingEvalAfterSave: false,
    enabledLanes: new Set(DEFAULT_ENABLED_LANES),
    generating: false,
    generateStartedAt: 0,
    generateLaneStartedAt: 0,
    generateServerRemainingSec: null,
    generateServerSyncAt: 0,
    generateTimerId: 0,
    generateRunToken: 0,
    generateJobId: null,
    generateJobStage: '',
    generateActiveLaneId: null,
    generateLanesCompleted: 0,
    generateLanesTotal: 3,
    generateAutoPlayed: false,
    currentRunCreatedAt: '',
    currentRunSliceId: '',
    stageNoteText: '',
    recentRuns: [],
    recentMenuOpen: false,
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
    pretrainSyncAt: 0,
    pretrainCountdownTimerId: 0,
    pretrainPollTimerId: null,
    pretrainSubmitting: false,
    // Eval suite state
    evalId: null,
    evalRunning: false,
    evalStatus: 'idle',
    evalStage: '',
    evalRows: [],
    evalCompletedRows: 0,
    evalTotalRows: 21,
    evalAvgClipSec: 7.5,
    evalServerRemainingSec: 0,
    evalPollSyncAt: 0,
    evalActiveRenderRowId: null,
    evalActiveRowStartedAt: 0,
    evalTimerId: 0,
    evalRunToken: 0,
    evalRecentRuns: [],
    evalRecentMenuOpen: false,
    evalFilterView: 'active', // 'active' | 'starred' | 'all'
    evalFilterSweep: 'all',
    evalFilterStyle: 'all',
    evalFilterRef: 'all',
    evalCuration: { starred: {}, dismissed: {} },
    evalAudioCache: {},
    playingEvalRowId: null,
    activeEvalRowId: null,
    focusedEvalRowId: null,
  };

  function getTotalStyleProfilesCount() {
    if (state.manifest && Array.isArray(state.manifest.lora_slices) && state.manifest.lora_slices.length > 0) {
      return state.manifest.lora_slices.length;
    }
    return 6;
  }

  function loadStoredModalConfig() {
    try {
      state.modalEndpoint = (localStorage.getItem(LS_ENDPOINT_KEY) || '').trim();
      state.modalPasskey = (localStorage.getItem(LS_PASSKEY_KEY) || '').trim();
      state.modalHfToken = (localStorage.getItem(LS_HF_TOKEN_KEY) || '').trim();
    } catch (_) {
      state.modalEndpoint = '';
      state.modalPasskey = '';
      state.modalHfToken = '';
    }
    try {
      const savedLanesRaw = localStorage.getItem(LS_ENABLED_LANES_KEY);
      if (savedLanesRaw) {
        const parsed = JSON.parse(savedLanesRaw);
        if (Array.isArray(parsed)) {
          state.enabledLanes = new Set(parsed.filter((x) => typeof x === 'string' && x));
        }
      } else if (state.modalHfToken) {
        state.enabledLanes.add('lane_2_stable_audio_lora');
      }
    } catch (_) {}
    try {
      const savedCurationRaw = localStorage.getItem(LS_EVAL_CURATION_KEY);
      if (savedCurationRaw) {
        const parsed = JSON.parse(savedCurationRaw);
        if (parsed && typeof parsed === 'object') {
          state.evalCuration = {
            starred: parsed.starred && typeof parsed.starred === 'object' ? parsed.starred : {},
            dismissed: parsed.dismissed && typeof parsed.dismissed === 'object' ? parsed.dismissed : {},
          };
        }
      }
    } catch (_) {}
    try {
      const savedView = localStorage.getItem(LS_ACTIVE_VIEW_KEY);
      if (savedView === 'audition' || savedView === 'eval') {
        state.activeView = savedView;
      }
      const urlParams = new URLSearchParams(window.location.search || '');
      const urlView = urlParams.get('view');
      if (urlView === 'audition' || urlView === 'eval') {
        state.activeView = urlView;
      }
    } catch (_) {}
  }

  function persistEnabledLanes() {
    try {
      localStorage.setItem(LS_ENABLED_LANES_KEY, JSON.stringify(Array.from(state.enabledLanes)));
    } catch (_) {}
  }

  function persistEvalCuration() {
    try {
      localStorage.setItem(LS_EVAL_CURATION_KEY, JSON.stringify(state.evalCuration));
    } catch (_) {}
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

  const KNOWN_ROUTE_PATHS = new Set([
    '/generate',
    '/generate/async',
    '/generate/status',
    '/generate/recent',
    '/generate/file',
    '/eval/run',
    '/eval/status',
    '/eval/recent',
    '/eval/file',
    '/eval/zip',
    '/health',
    '/pretrain',
    '/pretrain/status',
  ]);

  function buildEndpointRouteUrl(baseEndpoint, routePath) {
    const parsed = new URL(baseEndpoint);
    let cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (KNOWN_ROUTE_PATHS.has(cleanPath)) {
      cleanPath = '';
    }
    parsed.pathname = (cleanPath ? cleanPath : '') + routePath;
    parsed.search = '';
    return parsed.toString();
  }

  function buildGenerateUrl(baseEndpoint) {
    const parsed = new URL(baseEndpoint);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || KNOWN_ROUTE_PATHS.has(cleanPath)) {
      parsed.pathname = '/generate';
    } else {
      parsed.pathname = cleanPath;
    }
    parsed.search = '';
    return parsed.toString();
  }

  function buildGenerateStatusUrl(baseEndpoint, jobId) {
    const url = new URL(buildEndpointRouteUrl(baseEndpoint, '/generate/status'));
    url.searchParams.set('job_id', jobId);
    return url.toString();
  }

  function buildEvalStatusUrl(baseEndpoint, evalId) {
    const url = new URL(buildEndpointRouteUrl(baseEndpoint, '/eval/status'));
    url.searchParams.set('eval_id', evalId);
    return url.toString();
  }

  function buildEvalFileUrl(baseEndpoint, evalId, fileName) {
    const url = new URL(buildEndpointRouteUrl(baseEndpoint, '/eval/file'));
    url.searchParams.set('eval_id', evalId);
    url.searchParams.set('file', fileName);
    return url.toString();
  }

  function fmtSec(sec) {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m + ':' + String(rem).padStart(2, '0');
  }

  function formatCountdownSec(remSec) {
    const n = Number(remSec);
    if (!Number.isFinite(n) || n <= 1) return 'Finishing…';
    const whole = Math.ceil(n);
    if (whole < 60) return '~' + whole + 's left';
    const m = Math.floor(whole / 60);
    const s = whole % 60;
    return s > 0 ? '~' + m + 'm ' + s + 's left' : '~' + m + 'm left';
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const SHORT_LANE_NAMES = {
    lane_1_acestep_lora: 'ACE-Step',
    lane_2_stable_audio_lora: 'Stable Audio',
    lane_3_zero_shot_dual: 'HeartMuLa 3B',
    lane_4_musicgen_style: 'MusicGen',
  };

  const LANE_DOWNLOAD_SLUGS = {
    lane_1_acestep_lora: '01_ace_step',
    lane_2_stable_audio_lora: '02_stable_audio',
    lane_3_zero_shot_dual: '03_heartmula',
    lane_4_musicgen_style: '04_musicgen_style',
  };

  function getEnabledLaneIdsOrdered() {
    const defs =
      state.manifest && Array.isArray(state.manifest.lanes)
        ? state.manifest.lanes.map((l) => l.lane_id)
        : ['lane_1_acestep_lora', 'lane_2_stable_audio_lora', 'lane_3_zero_shot_dual', 'lane_4_musicgen_style'];
    return defs.filter((lid) => state.enabledLanes.has(lid));
  }

  function estimateClientLaneSec(laneId, durSec) {
    const dur = Math.max(10, Number(durSec || 45));
    if (laneId === 'lane_1_acestep_lora') return Math.round(6 + Math.min(dur, 600) * 0.16);
    if (laneId === 'lane_2_stable_audio_lora') return 12;
    if (laneId === 'lane_3_zero_shot_dual') return Math.round(14 + Math.min(dur, 45) * 0.45);
    if (laneId === 'lane_4_musicgen_style') return Math.round(3.5 + Math.min(dur, 30) * 0.28);
    return 10;
  }

  function getGenerateElapsedSec() {
    return state.generateStartedAt
      ? Math.max(0, Math.floor((Date.now() - state.generateStartedAt) / 1000))
      : 0;
  }

  function getActiveLaneRemainingSec(laneId) {
    const durEl = document.getElementById('durationSelect');
    const durSec = durEl ? Number(durEl.value || 30) : 30;
    const stage = String(state.generateJobStage || '');
    const dlBonus = /download/i.test(stage) ? 18 : 0;
    const est = estimateClientLaneSec(laneId, durSec) + dlBonus;
    const started = state.generateLaneStartedAt || state.generateStartedAt || Date.now();
    const elapsed = Math.max(0, (Date.now() - started) / 1000);
    return Math.max(0, est - elapsed);
  }

  function getGenerateRemainingSec() {
    if (!state.generating) return 0;
    if (
      typeof state.generateServerRemainingSec === 'number' &&
      state.generateServerSyncAt > 0 &&
      state.generateServerRemainingSec > 0
    ) {
      const sinceSync = Math.max(0, (Date.now() - state.generateServerSyncAt) / 1000);
      return Math.max(0, state.generateServerRemainingSec - sinceSync);
    }
    const durEl = document.getElementById('durationSelect');
    const durSec = durEl ? Number(durEl.value || 30) : 30;
    const enabled = getEnabledLaneIdsOrdered();
    const stage = String(state.generateJobStage || '');
    const jobElapsed = getGenerateElapsedSec();
    const wakeRem = /waking/i.test(stage) && state.generateLanesCompleted === 0 ? Math.max(0, 8 - jobElapsed) : 0;

    let rem = wakeRem;
    enabled.forEach((lid) => {
      if (state.laneResults[lid]) return;
      if (state.generateActiveLaneId === lid) {
        rem += getActiveLaneRemainingSec(lid);
      } else {
        rem += estimateClientLaneSec(lid, durSec);
      }
    });
    return Math.max(0, rem);
  }

  function getEvalRemainingSec() {
    if (!state.evalRunning) return 0;
    if (state.evalPollSyncAt > 0 && state.evalServerRemainingSec > 0) {
      const sinceSync = Math.max(0, (Date.now() - state.evalPollSyncAt) / 1000);
      return Math.max(0, state.evalServerRemainingSec - sinceSync);
    }
    const remRows = Math.max(0, (state.evalTotalRows || 21) - (state.evalCompletedRows || 0));
    return Math.max(0, remRows * (state.evalAvgClipSec || 7.5));
  }

  function getEvalRowRemainingSec() {
    const started = state.evalActiveRowStartedAt || Date.now();
    const elapsed = Math.max(0, (Date.now() - started) / 1000);
    return Math.max(0, (state.evalAvgClipSec || 7.5) - elapsed);
  }

  function getPretrainRemainingSec() {
    const st = state.pretrainStatus;
    if (!st || (st.state !== 'queued' && st.state !== 'running')) return 0;
    const baseRem = typeof st.estimated_remaining_sec === 'number' ? st.estimated_remaining_sec : 115;
    const sinceSync = state.pretrainSyncAt > 0 ? Math.max(0, (Date.now() - state.pretrainSyncAt) / 1000) : 0;
    return Math.max(0, baseRem - sinceSync);
  }

  function formatPendingLaneTimeLabel(laneId) {
    if (!state.enabledLanes.has(laneId)) {
      return 'Skipped';
    }
    const stage = String(state.generateJobStage || '');
    if (!state.generateActiveLaneId || /waking/i.test(stage)) {
      return 'Queued';
    }
    if (state.generateActiveLaneId === laneId) {
      return formatCountdownSec(getActiveLaneRemainingSec(laneId));
    }
    return 'Queued';
  }

  function formatGeneratingCountdownLabel() {
    const remStr = formatCountdownSec(getGenerateRemainingSec());
    const done = state.generateLanesCompleted || 0;
    const total = Math.max(1, state.generateLanesTotal || getEnabledLaneIdsOrdered().length || 3);
    let stage = String(state.generateJobStage || '').trim();
    if (stage) {
      if (state.blindShuffle) {
        stage = stage
          .replace(
            /ACE-Step(?: 1\.5)?|Stable Audio(?: Open)?|AudioLDM2|HeartMuLa(?:-oss-3B|\s*3B)?|MusicGen(?:\s*Melody|\s*\(Zero-shot\)|-Style)*/gi,
            'model'
          )
          .replace(/\s{2,}/g, ' ');
      }
      const cleanStage = stage.replace(/[.…]+$/, '').replace(/\s*·\s*/g, ' ');
      return cleanStage + ' · ' + remStr;
    }
    if (done > 0) {
      return done + '/' + total + ' ready · ' + remStr;
    }
    return 'Generating · ' + remStr;
  }

  function syncPretrainCountdownTicker() {
    const st = state.pretrainStatus;
    const running = Boolean(st && (st.state === 'queued' || st.state === 'running'));
    if (running && !state.pretrainCountdownTimerId) {
      state.pretrainCountdownTimerId = setInterval(() => {
        const cur = state.pretrainStatus;
        if (!cur || (cur.state !== 'queued' && cur.state !== 'running')) {
          clearInterval(state.pretrainCountdownTimerId);
          state.pretrainCountdownTimerId = 0;
          return;
        }
        updateModalStatus();
      }, 1000);
    } else if (!running && state.pretrainCountdownTimerId) {
      clearInterval(state.pretrainCountdownTimerId);
      state.pretrainCountdownTimerId = 0;
    }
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
    const saoCount = st && Array.isArray(st.sao_lora_completed) ? st.sao_lora_completed.length : 0;
    const totalCount = st && st.profiles_total ? st.profiles_total : getTotalStyleProfilesCount();
    countEl.textContent = doneCount + ' / ' + totalCount + ' ready';

    const running = Boolean(st && (st.state === 'queued' || st.state === 'running'));
    if (st && st.detail) {
      detailEl.textContent = st.detail;
    } else {
      detailEl.textContent = doneCount + ' / ' + totalCount + ' style profiles ready.';
    }

    btnEl.disabled = running || state.pretrainSubmitting;
    if (state.pretrainSubmitting) {
      btnEl.textContent = 'Starting…';
    } else if (running) {
      btnEl.textContent = 'Pre-training · ' + formatCountdownSec(getPretrainRemainingSec());
    } else if (doneCount >= totalCount && state.modalHfToken && saoCount < totalCount) {
      btnEl.textContent = 'Train Stable Audio LoRAs (' + (totalCount - saoCount) + ')';
    } else if (doneCount >= totalCount) {
      btnEl.textContent = 'Re-run pre-train';
    } else if (doneCount > 0) {
      btnEl.textContent = 'Train missing (' + (totalCount - doneCount) + ')';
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
    const totalCount = st && st.profiles_total ? st.profiles_total : getTotalStyleProfilesCount();

    const popEl = document.getElementById('modalPopover');
    const popoverOpen = Boolean(popEl && !popEl.hidden);
    const showError =
      !state.generating &&
      !state.evalRunning &&
      Boolean(state.modalErrorText) &&
      (!pretraining || state.modalAuthError || popoverOpen);

    badge.classList.toggle('is-queued', state.generating || state.evalRunning || (pretraining && !showError));
    badge.classList.toggle('is-error', showError);
    badge.classList.toggle('is-active', !state.generating && !state.evalRunning && !pretraining && !showError && ready);

    if (state.generating) {
      const remStr = formatCountdownSec(getGenerateRemainingSec());
      const totalLanes = Math.max(1, state.generateLanesTotal || getEnabledLaneIdsOrdered().length || 3);
      if (state.generateLanesCompleted > 0) {
        text.textContent = 'Modal · ' + state.generateLanesCompleted + '/' + totalLanes + ' (' + remStr + ')';
      } else {
        text.textContent = 'Modal · ' + remStr;
      }
    } else if (state.evalRunning) {
      const evalRemStr = formatCountdownSec(getEvalRemainingSec());
      text.textContent =
        'Modal · Eval ' + (state.evalCompletedRows || 0) + '/' + (state.evalTotalRows || 21) + ' (' + evalRemStr + ')';
    } else if (showError) {
      text.textContent = state.modalAuthError ? 'Modal · Check key' : 'Modal · Error';
    } else if (pretraining) {
      const ptRemStr = formatCountdownSec(getPretrainRemainingSec());
      const saoCount = st && Array.isArray(st.sao_lora_completed) ? st.sao_lora_completed.length : 0;
      const progStr =
        doneCount >= totalCount && saoCount < totalCount
          ? 'SAO LoRA ' + saoCount + '/' + totalCount
          : 'Pre-train ' + doneCount + '/' + totalCount;
      text.textContent = 'Modal · ' + progStr + ' (' + ptRemStr + ')';
    } else if (ready) {
      text.textContent = doneCount >= totalCount ? 'Modal · ' + doneCount + '/' + totalCount + ' trained' : 'Modal · Ready';
    } else {
      text.textContent = 'Modal · Setup';
    }

    if (clearBtn) {
      clearBtn.hidden = !ready;
    }
    if (genBtn) {
      const enabledCount = getEnabledLaneIdsOrdered().length;
      genBtn.disabled = state.generating || enabledCount === 0;
      genBtn.textContent = state.generating
        ? formatGeneratingCountdownLabel()
        : enabledCount === 0
          ? 'Tick a model'
          : 'Generate';
    }
    syncPretrainCountdownTicker();
    updatePretrainPanel();
  }

  function openModalPopover(errorMessage, triggerGenerateOnSave, triggerEvalOnSave) {
    const pop = document.getElementById('modalPopover');
    const btn = document.getElementById('modalStatusBtn');
    const epInput = document.getElementById('modalEndpointInput');
    const pkInput = document.getElementById('modalPasskeyInput');
    const hfInput = document.getElementById('modalHfTokenInput');
    const errEl = document.getElementById('modalError');
    if (!pop || !btn) return;

    state.pendingGenerateAfterSave = Boolean(triggerGenerateOnSave);
    state.pendingEvalAfterSave = Boolean(triggerEvalOnSave);
    epInput.value = state.modalEndpoint;
    pkInput.value = state.modalPasskey;
    if (hfInput) {
      hfInput.value = state.modalHfToken;
    }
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
    state.pendingEvalAfterSave = false;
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
  const DOWNLOAD_ICON_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
  const STAR_OUTLINE_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const STAR_FILLED_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';

  const CRC32_TABLE = (function () {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function crc32Bytes(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildStoreZipBlob(entries) {
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    entries.forEach((entry) => {
      const nameBytes = enc.encode(entry.name);
      const dataBytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
      const crc = crc32Bytes(dataBytes);
      const size = dataBytes.length;

      const lh = new ArrayBuffer(30 + nameBytes.length);
      const lv = new DataView(lh);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      new Uint8Array(lh, 30).set(nameBytes);

      const ch = new ArrayBuffer(46 + nameBytes.length);
      const cv = new DataView(ch);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      new Uint8Array(ch, 46).set(nameBytes);

      localParts.push(new Uint8Array(lh), dataBytes);
      centralParts.push(new Uint8Array(ch));
      offset += 30 + nameBytes.length + size;
    });

    let cdSize = 0;
    centralParts.forEach((p) => {
      cdSize += p.length;
    });
    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob(localParts.concat(centralParts, [new Uint8Array(eocd)]), { type: 'application/zip' });
  }

  function compactRunTimestamp(isoOrEmpty) {
    const digits = String(isoOrEmpty || '').replace(/[^0-9]/g, '');
    if (digits.length >= 14) {
      return digits.slice(0, 8) + '_' + digits.slice(8, 14);
    }
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return (
      d.getFullYear() +
      pad(d.getMonth() + 1) +
      pad(d.getDate()) +
      '_' +
      pad(d.getHours()) +
      pad(d.getMinutes()) +
      pad(d.getSeconds())
    );
  }

  function cleanFileSlug(raw, fallback) {
    const s = String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return s || fallback || 'studio';
  }

  function dataUriToBytesAndExt(audioUrl) {
    if (typeof audioUrl !== 'string' || !audioUrl.startsWith('data:')) return null;
    const comma = audioUrl.indexOf(',');
    if (comma === -1) return null;
    const header = audioUrl.slice(5, comma).toLowerCase();
    const b64 = audioUrl.slice(comma + 1);
    let bin;
    try {
      bin = atob(b64);
    } catch (_) {
      return null;
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const isWav = header.includes('wav');
    return {
      bytes: bytes,
      ext: isWav ? '.wav' : '.mp3',
      mime: isWav ? 'audio/wav' : 'audio/mpeg',
    };
  }

  function triggerBlobDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 2000);
  }

  function downloadSingleLane(laneId, displayPos) {
    const rendered = state.laneResults[laneId];
    if (!rendered || !rendered.audio_url) return;
    const decoded = dataUriToBytesAndExt(rendered.audio_url);
    if (!decoded) return;
    const sliceSlug = cleanFileSlug(state.currentRunSliceId || state.activeSliceId, 'studio');
    const ts = compactRunTimestamp(state.currentRunCreatedAt);
    const modelSlug = state.blindShuffle
      ? 'track_' + String.fromCharCode(97 + (displayPos || 0))
      : LANE_DOWNLOAD_SLUGS[laneId] || cleanFileSlug(laneId, 'lane');
    const fname = sliceSlug + '_' + modelSlug + '_' + ts + decoded.ext;
    triggerBlobDownload(new Blob([decoded.bytes], { type: decoded.mime }), fname);
  }

  function downloadAllLanesZip() {
    if (!state.manifest || !Array.isArray(state.manifest.lanes)) return;
    const sliceSlug = cleanFileSlug(state.currentRunSliceId || state.activeSliceId, 'studio');
    const ts = compactRunTimestamp(state.currentRunCreatedAt);
    const entries = [];

    state.laneOrder.forEach((laneIdx, displayPos) => {
      const laneDef = state.manifest.lanes[laneIdx];
      if (!laneDef) return;
      const rendered = state.laneResults[laneDef.lane_id];
      if (!rendered || !rendered.audio_url) return;
      const decoded = dataUriToBytesAndExt(rendered.audio_url);
      if (!decoded) return;
      const modelSlug = state.blindShuffle
        ? '0' + (displayPos + 1) + '_track_' + String.fromCharCode(97 + displayPos)
        : LANE_DOWNLOAD_SLUGS[laneDef.lane_id] || cleanFileSlug(laneDef.lane_id, 'lane');
      entries.push({
        name: sliceSlug + '_' + modelSlug + decoded.ext,
        bytes: decoded.bytes,
      });
    });

    if (!entries.length) return;
    const metaInfo = {
      slice_id: state.currentRunSliceId || state.activeSliceId,
      job_id: state.generateJobId || null,
      created_at: state.currentRunCreatedAt || new Date().toISOString(),
      bpm: Number((document.getElementById('bpmInput') || {}).value || 128),
      prompt: String((document.getElementById('promptInput') || {}).value || '').trim(),
      blind_shuffle: state.blindShuffle,
      files: entries.map((e) => e.name),
    };
    entries.push({
      name: 'audition_info.json',
      bytes: new TextEncoder().encode(JSON.stringify(metaInfo, null, 2) + '\n'),
    });

    const zipBlob = buildStoreZipBlob(entries);
    triggerBlobDownload(zipBlob, sliceSlug + '_audition_' + ts + '.zip');
  }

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
    const evalEl = document.getElementById('evalAudioPlayer');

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
    if (exceptKind !== 'eval' && evalEl && !evalEl.paused) {
      evalEl.pause();
      state.playingEvalRowId = null;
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

  function extractWavPcmPeaks(bytes, count) {
    const nBars = count || 56;
    if (!bytes || bytes.length < 44) return null;
    if (
      bytes[0] !== 0x52 ||
      bytes[1] !== 0x49 ||
      bytes[2] !== 0x46 ||
      bytes[3] !== 0x46 ||
      bytes[8] !== 0x57 ||
      bytes[9] !== 0x41 ||
      bytes[10] !== 0x56 ||
      bytes[11] !== 0x45
    ) {
      return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    let channels = 1;
    let sampleRate = 22050;
    let bitsPerSample = 16;
    let dataStart = 0;
    let dataBytes = 0;

    while (offset + 8 <= bytes.length) {
      const id = String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3]
      );
      const sz = view.getUint32(offset + 4, true);
      if (id === 'fmt ' && offset + 24 <= bytes.length) {
        channels = Math.max(1, view.getUint16(offset + 10, true));
        sampleRate = Math.max(1, view.getUint32(offset + 12, true));
        bitsPerSample = view.getUint16(offset + 22, true);
      } else if (id === 'data') {
        dataStart = offset + 8;
        dataBytes = Math.min(sz, bytes.length - dataStart);
        break;
      }
      offset += 8 + sz + (sz % 2);
    }

    if (!dataStart || dataBytes < 4 || bitsPerSample !== 16) return null;
    const frameBytes = channels * 2;
    const totalFrames = Math.floor(dataBytes / frameBytes);
    if (totalFrames < 1) return null;

    const blockFrames = Math.max(1, Math.floor(totalFrames / nBars));
    const raw = [];
    let maxRms = 0.001;
    for (let b = 0; b < nBars; b++) {
      const fStart = b * blockFrames;
      const fEnd = Math.min(totalFrames, fStart + blockFrames);
      const stride = Math.max(1, Math.floor((fEnd - fStart) / 256));
      let sumSq = 0;
      let n = 0;
      for (let f = fStart; f < fEnd; f += stride) {
        const pos = dataStart + f * frameBytes;
        if (pos + frameBytes > bytes.length) break;
        let sample = view.getInt16(pos, true) / 32768;
        if (channels > 1 && pos + 4 <= bytes.length) {
          sample = 0.5 * (sample + view.getInt16(pos + 2, true) / 32768);
        }
        sumSq += sample * sample;
        n++;
      }
      const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
      raw.push(rms);
      if (rms > maxRms) maxRms = rms;
    }
    return {
      peaks: raw.map((v) => Math.max(12, Math.min(100, Math.round((v / maxRms) * 96)))),
      durationSec: totalFrames / sampleRate,
    };
  }

  function decodeGeneratedAudioPeaksAndDuration(item) {
    if (!item || !item.audio_url) return Promise.resolve();
    const decodedBytes = dataUriToBytesAndExt(item.audio_url);
    if (decodedBytes && decodedBytes.ext === '.wav') {
      const wavAnalysis = extractWavPcmPeaks(decodedBytes.bytes, 56);
      if (wavAnalysis) {
        item.peaks = wavAnalysis.peaks;
        if (wavAnalysis.durationSec > 0) {
          item.actual_duration_sec = wavAnalysis.durationSec;
        }
        return Promise.resolve();
      }
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx || !decodedBytes) {
      return probeExactAudioDurationSec(item.audio_url).then((sec) => {
        if (sec > 0) item.actual_duration_sec = sec;
      });
    }

    let ctx = null;
    try {
      ctx = new AudioCtx();
    } catch (_) {
      ctx = null;
    }
    if (!ctx) {
      return probeExactAudioDurationSec(item.audio_url).then((sec) => {
        if (sec > 0) item.actual_duration_sec = sec;
      });
    }

    const arrayCopy = decodedBytes.bytes.buffer.slice(
      decodedBytes.bytes.byteOffset,
      decodedBytes.bytes.byteOffset + decodedBytes.bytes.byteLength
    );
    return ctx
      .decodeAudioData(arrayCopy)
      .then((audioBuf) => {
        item.peaks = computePeaksFromBuffer(audioBuf, 56);
        if (Number.isFinite(audioBuf.duration) && audioBuf.duration > 0) {
          item.actual_duration_sec = audioBuf.duration;
        }
      })
      .catch(() =>
        probeExactAudioDurationSec(item.audio_url).then((sec) => {
          if (sec > 0) item.actual_duration_sec = sec;
        })
      )
      .finally(() => {
        if (ctx && typeof ctx.close === 'function') {
          ctx.close().catch(() => {});
        }
      });
  }

  function buildLaneWaveformMarkup(rendered) {
    if (!rendered || !rendered.audio_url || !Array.isArray(rendered.peaks) || !rendered.peaks.length) {
      return '<span class="lane-flat-line"></span>';
    }
    return rendered.peaks
      .map((p) => {
        const h = clamp(Math.round(Number(p) || 12), 10, 100);
        return '<span class="lane-wf-bar" style="height:' + h + '%"></span>';
      })
      .join('');
  }

  function getReadyLanesCount() {
    return Object.keys(state.laneResults).filter(
      (k) => state.laneResults[k] && state.laneResults[k].audio_url
    ).length;
  }

  function resolveSliceDisplayName(sliceId) {
    if (!sliceId || sliceId === 'none_base') return 'Base models';
    const custom = state.customStyleRefs.find((x) => x.id === sliceId);
    if (custom) return custom.title;
    const sl =
      state.manifest &&
      Array.isArray(state.manifest.lora_slices) &&
      state.manifest.lora_slices.find((s) => s.id === sliceId);
    return sl ? sl.name : sliceId.replace(/_/g, ' ');
  }

  function formatShortRunTime(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function updateStageToolbar() {
    const dlAllBtn = document.getElementById('downloadAllBtn');
    const noteEl = document.getElementById('stageStatusNote');
    const recentAnchor = document.getElementById('recentDropdownAnchor');
    const recentLabel = document.getElementById('recentRunsLabel');
    const readyCount = getReadyLanesCount();

    if (dlAllBtn) {
      dlAllBtn.disabled = readyCount === 0;
    }
    if (noteEl) {
      if (state.stageNoteText && !state.generating) {
        noteEl.textContent = state.stageNoteText;
        noteEl.hidden = false;
      } else {
        noteEl.textContent = '';
        noteEl.hidden = true;
      }
    }
    if (recentAnchor) {
      const hasRuns = isModalReady() && Array.isArray(state.recentRuns) && state.recentRuns.length > 0;
      recentAnchor.hidden = !hasRuns;
      if (recentLabel && hasRuns) {
        recentLabel.textContent = 'Recent (' + state.recentRuns.length + ')';
      }
    }
  }

  function closeRecentMenu() {
    const menu = document.getElementById('recentRunsMenu');
    const btn = document.getElementById('recentRunsBtn');
    state.recentMenuOpen = false;
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function renderRecentRunsMenu() {
    const menu = document.getElementById('recentRunsMenu');
    if (!menu) return;
    if (!Array.isArray(state.recentRuns) || state.recentRuns.length === 0) {
      menu.innerHTML = '';
      updateStageToolbar();
      return;
    }
    menu.innerHTML = state.recentRuns
      .map((run) => {
        const isCurrent = Boolean(state.generateJobId && run.job_id === state.generateJobId);
        const sliceTitle = resolveSliceDisplayName(run.slice_id);
        const timeStr = formatShortRunTime(run.created_at || run.updated_at);
        const isLive = run.status === 'queued' || run.status === 'running';
        const totalForRun = Number(run.lanes_total || 4);
        const statusBit = isLive
          ? 'Live ' + (run.lanes_completed || 0) + '/' + totalForRun
          : (run.lanes_completed || 0) + '/' + totalForRun;
        const metaStr = (timeStr ? timeStr + ' · ' : '') + statusBit;
        const promptPreview = run.prompt || (run.bpm ? run.bpm + ' BPM' : 'Instrumental audition');
        return (
          '<button type="button" role="menuitem" class="recent-run-item' +
          (isCurrent ? ' is-current' : '') +
          '" data-recent-job="' +
          escapeHtml(run.job_id) +
          '">' +
          '<span class="recent-run-top">' +
          '<span class="recent-run-slice">' +
          escapeHtml(sliceTitle) +
          '</span>' +
          '<span class="recent-run-meta num-readout">' +
          escapeHtml(metaStr) +
          '</span>' +
          '</span>' +
          '<span class="recent-run-prompt">' +
          escapeHtml(promptPreview) +
          '</span>' +
          '</button>'
        );
      })
      .join('');

    menu.querySelectorAll('[data-recent-job]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const jid = btn.getAttribute('data-recent-job');
        closeRecentMenu();
        if (jid) {
          loadModalRunByJobId(jid, { resumeIfRunning: true, userSelected: true });
        }
      });
    });
    updateStageToolbar();
  }

  function openRecentMenu() {
    const menu = document.getElementById('recentRunsMenu');
    const btn = document.getElementById('recentRunsBtn');
    if (!menu || !btn || !state.recentRuns.length) return;
    renderRecentRunsMenu();
    state.recentMenuOpen = true;
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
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
        const isEnabled = state.enabledLanes.has(lane.lane_id);
        const title = blind ? letters[displayPos] : lane.title;
        const rendered = state.laneResults[lane.lane_id];
        const hasAudio = Boolean(rendered && rendered.audio_url);
        const warningNotice = !blind && rendered && !hasAudio && rendered.notice ? rendered.notice : '';
        const role = blind ? '' : warningNotice || (isBase ? lane.base_role : lane.role);
        const isPlaying = Boolean(
          hasAudio && state.playingLaneId === lane.lane_id && laneAudioEl && !laneAudioEl.paused
        );
        const actualSec = hasAudio
          ? Number(rendered.actual_duration_sec || parseWavDataUriDurationSec(rendered.audio_url) || 0)
          : 0;
        const timeLabel = hasAudio
          ? actualSec > 0
            ? fmtSec(actualSec)
            : '…'
          : rendered && rendered.needs_hf_token
            ? 'Needs HF_TOKEN'
            : rendered && rendered.status === 'error'
              ? 'Error'
              : state.generating
              ? formatPendingLaneTimeLabel(lane.lane_id)
              : isEnabled
                ? '—'
                : 'Skipped';
        const isThisLaneActive = Boolean(
          state.generating &&
            isEnabled &&
            !hasAudio &&
            state.generateActiveLaneId === lane.lane_id &&
            !/waking/i.test(String(state.generateJobStage || ''))
        );
        const iconSvg = isPlaying ? PAUSE_ICON_SVG : PLAY_ICON_SVG;

        return (
          '<article class="lane-card' +
          (!isEnabled && !hasAudio ? ' is-disabled-lane' : '') +
          '">' +
          '<div class="lane-head">' +
          '<div class="lane-head-top">' +
          '<h3 class="lane-title">' +
          escapeHtml(title) +
          '</h3>' +
          (blind
            ? ''
            : '<label class="lane-enable-toggle" title="Include ' +
              escapeHtml(lane.title) +
              ' in Generate">' +
              '<input type="checkbox" data-lane-enable="' +
              escapeHtml(lane.lane_id) +
              '" aria-label="Enable ' +
              escapeHtml(lane.title) +
              '"' +
              (isEnabled ? ' checked' : '') +
              (state.generating ? ' disabled' : '') +
              '>' +
              '</label>') +
          '</div>' +
          (role
            ? '<p class="lane-role' +
              (warningNotice ? ' is-warning-note' : '') +
              '">' +
              escapeHtml(role) +
              '</p>'
            : '') +
          '</div>' +
          '<div class="lane-player' +
          (hasAudio ? ' is-ready' : '') +
          (isThisLaneActive ? ' is-active-lane' : '') +
          '">' +
          '<button type="button" class="play-circle-btn' +
          (hasAudio ? ' is-ready' : '') +
          '" data-lane-play="' +
          escapeHtml(lane.lane_id) +
          '" data-lane-label="' +
          escapeHtml(title) +
          '"' +
          (hasAudio ? '' : ' disabled') +
          ' aria-label="' +
          (isPlaying ? 'Pause ' : 'Play ') +
          escapeHtml(title) +
          '" title="' +
          (isPlaying ? 'Pause' : 'Play') +
          '">' +
          iconSvg +
          '</button>' +
          '<button type="button" class="icon-circle-btn lane-download-btn" data-lane-download="' +
          escapeHtml(lane.lane_id) +
          '" data-lane-pos="' +
          String(displayPos) +
          '"' +
          (hasAudio ? '' : ' disabled') +
          ' aria-label="Download ' +
          escapeHtml(title) +
          ' audio" title="Download ' +
          escapeHtml(title) +
          '">' +
          DOWNLOAD_ICON_SVG +
          '</button>' +
          '<div class="lane-waveform' +
          (hasAudio ? ' is-scrubbable' : '') +
          '" data-lane-scrub="' +
          escapeHtml(lane.lane_id) +
          '"' +
          (hasAudio
            ? ' role="slider" tabindex="0" aria-label="' +
              escapeHtml(title) +
              ' playhead" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"'
            : ' aria-hidden="true"') +
          '>' +
          buildLaneWaveformMarkup(rendered) +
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

    grid.querySelectorAll('[data-lane-enable]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const lid = cb.getAttribute('data-lane-enable');
        if (!lid) return;
        if (cb.checked) {
          state.enabledLanes.add(lid);
        } else {
          state.enabledLanes.delete(lid);
        }
        persistEnabledLanes();
        updateModalStatus();
        renderStage();
      });
    });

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

    grid.querySelectorAll('[data-lane-download]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const laneId = btn.getAttribute('data-lane-download');
        const pos = Number(btn.getAttribute('data-lane-pos') || 0);
        if (laneId) {
          downloadSingleLane(laneId, pos);
        }
      });
    });

    grid.querySelectorAll('[data-lane-scrub]').forEach((scrubEl) => {
      const laneId = scrubEl.getAttribute('data-lane-scrub');
      const rendered = state.laneResults[laneId];
      if (!rendered || !rendered.audio_url) return;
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

    updateStageToolbar();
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
      const hasLaneAudio = Boolean(state.laneResults[laneId] && state.laneResults[laneId].audio_url);
      const isActiveLane = Boolean(laneEl && state.activeLaneId === laneId && laneEl.src && hasLaneAudio);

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

    // 4. Eval Suite Spreadsheet Row Playhead & Icons
    const evalEl = document.getElementById('evalAudioPlayer');
    document.querySelectorAll('[data-eval-play]').forEach((btn) => {
      const rowId = btn.getAttribute('data-eval-play');
      const rowLabel = btn.getAttribute('data-eval-label') || 'eval clip';
      const isPlaying = Boolean(evalEl && !evalEl.paused && state.playingEvalRowId === rowId);
      btn.innerHTML = isPlaying ? PAUSE_ICON_SVG : PLAY_ICON_SVG;
      btn.setAttribute('aria-label', (isPlaying ? 'Pause ' : 'Play ') + rowLabel);
      btn.setAttribute('title', isPlaying ? 'Pause' : 'Play');

      const trEl = btn.closest('.eval-row');
      if (trEl) {
        trEl.classList.toggle('is-playing-row', isPlaying);
      }

      const cursor = document.querySelector('[data-eval-cursor="' + rowId + '"]');
      const scrubWrap = document.querySelector('[data-eval-scrub="' + rowId + '"]');
      const timeSpan = document.querySelector('[data-eval-time="' + rowId + '"]');
      const isActiveRow = Boolean(evalEl && state.activeEvalRowId === rowId && evalEl.src);

      if (isActiveRow) {
        const fallbackSec = Number(timeSpan ? timeSpan.getAttribute('data-default-sec') : 30) || 30;
        const totalDur = Number.isFinite(evalEl.duration) && evalEl.duration > 0 ? evalEl.duration : fallbackSec;
        const curSec = evalEl.currentTime || 0;
        const eRatio = totalDur > 0 ? clamp(curSec / totalDur, 0, 1) : 0;
        const showHead = !evalEl.paused || curSec > 0;

        if (cursor) {
          cursor.hidden = !showHead;
          cursor.style.left = (eRatio * 100).toFixed(2) + '%';
        }
        if (scrubWrap) {
          scrubWrap.setAttribute('aria-valuenow', String(Math.round(eRatio * 100)));
          const eBars = scrubWrap.querySelectorAll('.lane-wf-bar');
          const playedIdx = showHead ? Math.floor(eRatio * eBars.length) : -1;
          eBars.forEach((b, idx) => {
            b.classList.toggle('is-played', idx <= playedIdx);
          });
        }
        if (timeSpan && showHead) {
          timeSpan.textContent = fmtSec(curSec) + ' / ' + fmtSec(totalDur);
        }
      } else {
        if (cursor) cursor.hidden = true;
        if (scrubWrap) {
          scrubWrap.querySelectorAll('.lane-wf-bar.is-played').forEach((b) => b.classList.remove('is-played'));
        }
        if (timeSpan && timeSpan.getAttribute('data-ready-label')) {
          timeSpan.textContent = timeSpan.getAttribute('data-ready-label');
        }
      }
    });
  }

  function isAnyAudioPlaying() {
    const refEl = document.getElementById('refAudioPlayer');
    const styleEl = document.getElementById('styleAudioPlayer');
    const laneEl = document.getElementById('laneAudioPlayer');
    const evalEl = document.getElementById('evalAudioPlayer');
    return Boolean(
      (refEl && !refEl.paused) ||
        (styleEl && !styleEl.paused) ||
        (laneEl && !laneEl.paused) ||
        (evalEl && !evalEl.paused)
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
  const GENERATE_POLL_INTERVAL_MS = 2500;
  const GENERATE_POLL_REQ_TIMEOUT_MS = 20000;
  const MAX_GENERATE_POLL_RETRIES = 4;

  function getPollIntervalMs() {
    const override = Number(window.__STUDIO_POLL_INTERVAL_MS);
    return Number.isFinite(override) && override >= 40 ? override : GENERATE_POLL_INTERVAL_MS;
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function persistActiveJobId(jobId) {
    try {
      if (jobId) {
        localStorage.setItem(LS_ACTIVE_JOB_KEY, jobId);
      } else {
        localStorage.removeItem(LS_ACTIVE_JOB_KEY);
      }
    } catch (_) {}
  }

  function getStoredActiveJobId() {
    try {
      return (localStorage.getItem(LS_ACTIVE_JOB_KEY) || '').trim();
    } catch (_) {
      return '';
    }
  }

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
    let keepPolling = Boolean(
      state.pretrainStatus && (state.pretrainStatus.state === 'queued' || state.pretrainStatus.state === 'running')
    );
    let nextDelayMs = 5000;
    try {
      const res = await fetch(buildEndpointRouteUrl(state.modalEndpoint, '/pretrain/status'), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + state.modalPasskey },
      });
      if (res.status === 404) {
        keepPolling = false;
        state.pretrainStatus = {
          state: 'idle',
          profiles_completed: [],
          profiles_total: getTotalStyleProfilesCount(),
          detail: 'Redeploy Modal worker to enable pre-training.',
        };
        updateModalStatus();
        return;
      }
      if (!res.ok) {
        nextDelayMs = 7000;
        return;
      }
      const data = await res.json();
      if (data && data.pretrain) {
        state.pretrainStatus = data.pretrain;
        state.pretrainSyncAt = Date.now();
        keepPolling = data.pretrain.state === 'queued' || data.pretrain.state === 'running';
        const pop = document.getElementById('modalPopover');
        if (state.modalErrorText && !state.modalAuthError && (!pop || pop.hidden)) {
          state.modalErrorText = '';
        }
        updateModalStatus();
      }
    } catch (_) {
      nextDelayMs = 7000;
    } finally {
      clearPretrainPoll();
      if (keepPolling && isModalReady()) {
        state.pretrainPollTimerId = setTimeout(refreshPretrainStatus, nextDelayMs);
      }
    }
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
    const saoCount = st && Array.isArray(st.sao_lora_completed) ? st.sao_lora_completed.length : 0;
    const totalCount = st && st.profiles_total ? st.profiles_total : getTotalStyleProfilesCount();
    const incrementalSaoOnly = doneCount >= totalCount && Boolean(state.modalHfToken) && saoCount < totalCount;
    const force = doneCount >= totalCount && !incrementalSaoOnly;
    const reqBody = { force: force };
    if (state.modalHfToken) {
      reqBody.hf_token = state.modalHfToken;
    }

    try {
      const res = await fetch(buildEndpointRouteUrl(state.modalEndpoint, '/pretrain'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + state.modalPasskey,
        },
        body: JSON.stringify(reqBody),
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
        state.pretrainSyncAt = Date.now();
      }
      updateModalStatus();
      clearPretrainPoll();
      state.pretrainPollTimerId = setTimeout(
        refreshPretrainStatus,
        Math.min(3500, getPollIntervalMs() * 2)
      );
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

  function updatePendingLaneLabelsInPlace() {
    document.querySelectorAll('[data-lane-time]').forEach((el) => {
      const laneId = el.getAttribute('data-lane-time');
      const rendered = laneId ? state.laneResults[laneId] : null;
      if (rendered && rendered.audio_url) return;
      if (rendered && rendered.needs_hf_token) {
        el.textContent = 'Needs HF_TOKEN';
        return;
      }
      const isEnabled = laneId ? state.enabledLanes.has(laneId) : true;
      const playerWrap = el.closest('.lane-player');
      const isThisActive = Boolean(
        state.generating &&
          isEnabled &&
          state.generateActiveLaneId === laneId &&
          !/waking/i.test(String(state.generateJobStage || ''))
      );
      if (playerWrap) {
        playerWrap.classList.toggle('is-active-lane', isThisActive);
      }
      el.textContent = state.generating ? formatPendingLaneTimeLabel(laneId) : isEnabled ? '—' : 'Skipped';
    });
  }

  function startGeneratingTimer(customStartEpochMs) {
    stopGeneratingTimer();
    const now = Date.now();
    state.generateStartedAt = customStartEpochMs || now;
    state.generateLaneStartedAt = now;
    state.generateTimerId = setInterval(() => {
      if (!state.generating) {
        stopGeneratingTimer();
        return;
      }
      updateModalStatus();
      updatePendingLaneLabelsInPlace();
    }, 500);
  }

  function stopGeneratingTimer() {
    if (state.generateTimerId) {
      clearInterval(state.generateTimerId);
      state.generateTimerId = 0;
    }
  }

  function ingestProgressLanes(lanesArr, profilesReadyArr, laneAudioEl, allowAutoPlay) {
    if (Array.isArray(profilesReadyArr)) {
      const prevCompleted =
        state.pretrainStatus && Array.isArray(state.pretrainStatus.profiles_completed)
          ? state.pretrainStatus.profiles_completed
          : [];
      const merged = profilesReadyArr.length >= prevCompleted.length ? profilesReadyArr : prevCompleted;
      state.pretrainStatus = Object.assign({}, state.pretrainStatus || {}, {
        profiles_completed: merged,
        profiles_total: getTotalStyleProfilesCount(),
      });
    }

    let addedAnyNewLane = false;
    if (Array.isArray(lanesArr)) {
      lanesArr.forEach((item) => {
        if (!item || !item.lane_id) return;
        const hasAudio = Boolean(item.audio_url);
        const hasNotice = Boolean(!hasAudio && (item.needs_hf_token || item.notice));
        if (!hasAudio && !hasNotice) return;

        const existing = state.laneResults[item.lane_id];
        if (hasAudio && existing && existing.audio_url === item.audio_url) return;
        if (hasNotice && existing && existing.needs_hf_token && existing.notice === item.notice) return;

        const copy = Object.assign({}, item);
        if (hasAudio) {
          const wavSec = parseWavDataUriDurationSec(copy.audio_url);
          copy.actual_duration_sec =
            wavSec > 0
              ? wavSec
              : typeof copy.duration_sec === 'number' && copy.duration_sec > 0
                ? copy.duration_sec
                : 0;
          state.laneResults[copy.lane_id] = copy;
          addedAnyNewLane = true;

          decodeGeneratedAudioPeaksAndDuration(copy).then(() => {
            if (state.laneResults[copy.lane_id] === copy) {
              renderStage();
            }
          });
        } else {
          copy.actual_duration_sec = 0;
          state.laneResults[copy.lane_id] = copy;
          addedAnyNewLane = true;
        }
      });
    }

    state.generateLanesCompleted = Object.keys(state.laneResults).length;
    if (addedAnyNewLane) {
      renderStage();
      if (allowAutoPlay && !state.generateAutoPlayed && laneAudioEl) {
        const firstOrderedDef =
          state.manifest && state.manifest.lanes && state.manifest.lanes[state.laneOrder[0]];
        const candidate =
          (firstOrderedDef &&
          state.laneResults[firstOrderedDef.lane_id] &&
          state.laneResults[firstOrderedDef.lane_id].audio_url
            ? state.laneResults[firstOrderedDef.lane_id]
            : null) ||
          (Array.isArray(lanesArr)
            ? lanesArr
                .map((x) => (x && x.lane_id ? state.laneResults[x.lane_id] : null))
                .find((x) => x && x.audio_url)
            : null);

        if (candidate && candidate.audio_url) {
          state.generateAutoPlayed = true;
          state.activeLaneId = candidate.lane_id;
          state.playingLaneId = candidate.lane_id;
          laneAudioEl.muted = false;
          laneAudioEl.src = candidate.audio_url;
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
    return addedAnyNewLane;
  }

  async function fetchGenerateStatusOnce(jobId) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const tId = ctrl ? setTimeout(() => ctrl.abort(), GENERATE_POLL_REQ_TIMEOUT_MS) : 0;
    try {
      return await fetch(buildGenerateStatusUrl(state.modalEndpoint, jobId), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + state.modalPasskey },
        signal: ctrl ? ctrl.signal : undefined,
      });
    } finally {
      if (tId) clearTimeout(tId);
    }
  }

  function applyServerJobTiming(job) {
    const nextActive = job.active_lane_id || null;
    if (nextActive !== state.generateActiveLaneId) {
      state.generateActiveLaneId = nextActive;
      state.generateLaneStartedAt = Date.now();
    }
    if (typeof job.lanes_total === 'number' && job.lanes_total > 0) {
      state.generateLanesTotal = job.lanes_total;
    }
    if (typeof job.estimated_remaining_sec === 'number') {
      state.generateServerRemainingSec = job.estimated_remaining_sec;
      state.generateServerSyncAt = Date.now();
    }
  }

  async function pollGenerateJobUntilDone(jobId, runToken, laneAudioEl, allowAutoPlay) {
    let consecutiveFailures = 0;
    const deadlineMs = Date.now() + GENERATE_TIMEOUT_MS * 2;

    while (Date.now() < deadlineMs) {
      if (runToken !== state.generateRunToken || !isModalReady()) return;
      await sleepMs(getPollIntervalMs());
      if (runToken !== state.generateRunToken || !isModalReady()) return;

      let res = null;
      try {
        res = await fetchGenerateStatusOnce(jobId);
      } catch (_) {
        res = null;
      }
      if (runToken !== state.generateRunToken) return;

      if (!res) {
        consecutiveFailures += 1;
        if (consecutiveFailures <= MAX_GENERATE_POLL_RETRIES) continue;
        state.modalAuthError = false;
        openModalPopover('Lost connection while polling Modal job status. Tap Generate to retry.', false);
        return;
      }

      if (res.status === 401 || res.status === 403) {
        state.modalAuthError = true;
        openModalPopover('Invalid passkey.', false);
        return;
      }

      if (!res.ok) {
        consecutiveFailures += 1;
        if (consecutiveFailures <= MAX_GENERATE_POLL_RETRIES) continue;
        state.modalAuthError = false;
        openModalPopover(
          res.status === 404
            ? 'Generation job expired on Modal — tap Generate to start a new run.'
            : 'Modal status error (' + res.status + '). Tap Generate to retry.',
          false
        );
        return;
      }

      const job = await res.json().catch(() => null);
      if (!job || typeof job !== 'object') {
        consecutiveFailures += 1;
        if (consecutiveFailures <= MAX_GENERATE_POLL_RETRIES) continue;
        openModalPopover('Invalid status response from Modal.', false);
        return;
      }

      consecutiveFailures = 0;
      state.generateJobStage = job.stage || state.generateJobStage;
      applyServerJobTiming(job);
      if (job.created_at) state.currentRunCreatedAt = job.created_at;
      if (job.slice_id) state.currentRunSliceId = job.slice_id;

      if (Array.isArray(job.lanes) && job.lanes.length > 0) {
        ingestProgressLanes(job.lanes, job.profiles_ready, laneAudioEl, allowAutoPlay);
      }
      updateModalStatus();
      updatePendingLaneLabelsInPlace();

      if (job.status === 'ready') {
        return;
      }
      if (job.status === 'error' || job.ok === false) {
        state.modalAuthError = false;
        openModalPopover(job.error || 'Modal generation failed.', false);
        return;
      }
    }

    state.modalAuthError = false;
    openModalPopover('GPU still warming / downloading models on first run — retry in 60s.', false);
  }

  async function refreshRecentRuns(opts) {
    const options = opts || {};
    if (!isModalReady()) {
      state.recentRuns = [];
      closeRecentMenu();
      updateStageToolbar();
      return;
    }
    try {
      const res = await fetch(buildEndpointRouteUrl(state.modalEndpoint, '/generate/recent'), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + state.modalPasskey },
      });
      if (res.status === 404 || !res.ok) {
        if (res.status === 404) {
          state.recentRuns = [];
          updateStageToolbar();
        }
        return;
      }
      const data = await res.json().catch(() => null);
      if (!data || !Array.isArray(data.runs)) return;
      state.recentRuns = data.runs;
      renderRecentRunsMenu();

      if (options.autoRestoreIfEmpty && !state.generating && getReadyLanesCount() === 0) {
        const storedId = getStoredActiveJobId();
        const activeId =
          data.active_job_id ||
          (storedId &&
            data.runs.some((r) => r.job_id === storedId && (r.status === 'queued' || r.status === 'running'))
            ? storedId
            : '');
        if (activeId) {
          await loadModalRunByJobId(activeId, { resumeIfRunning: true, autoRestored: true });
          return;
        }
        const readyId =
          (storedId && data.runs.some((r) => r.job_id === storedId && r.status === 'ready')
            ? storedId
            : '') || data.latest_ready_job_id;
        if (readyId) {
          await loadModalRunByJobId(readyId, { resumeIfRunning: false, autoRestored: true });
        }
      }
    } catch (_) {}
  }

  async function loadModalRunByJobId(jobId, opts) {
    const options = opts || {};
    if (!isModalReady() || !jobId) return;
    const laneAudioEl = document.getElementById('laneAudioPlayer');
    try {
      const res = await fetchGenerateStatusOnce(jobId);
      if (!res.ok) return;
      const job = await res.json().catch(() => null);
      if (!job || typeof job !== 'object') return;

      const runToken = ++state.generateRunToken;
      if (laneAudioEl && !laneAudioEl.paused) {
        laneAudioEl.pause();
      }
      state.playingLaneId = null;
      state.activeLaneId = null;
      state.laneResults = {};
      state.generateJobId = jobId;
      state.currentRunCreatedAt = job.created_at || '';
      state.currentRunSliceId = job.slice_id || state.activeSliceId;
      persistActiveJobId(jobId);

      if (Array.isArray(job.lanes) && job.lanes.length > 0) {
        ingestProgressLanes(job.lanes, job.profiles_ready, laneAudioEl, false);
      }

      const isLive = job.status === 'queued' || job.status === 'running';
      if (isLive && options.resumeIfRunning !== false) {
        const createdMs = job.created_at ? Date.parse(job.created_at) : NaN;
        const startEpoch = Number.isFinite(createdMs) ? createdMs : Date.now();
        state.generating = true;
        state.generateAutoPlayed = false;
        state.generateJobStage = job.stage || 'Rendering on L4 GPU…';
        applyServerJobTiming(job);
        state.stageNoteText = '';
        startGeneratingTimer(startEpoch);
        updateModalStatus();
        renderStage();
        try {
          await pollGenerateJobUntilDone(jobId, runToken, laneAudioEl, false);
        } finally {
          if (runToken === state.generateRunToken) {
            stopGeneratingTimer();
            state.generating = false;
            state.generateActiveLaneId = null;
            state.generateServerRemainingSec = null;
            updateModalStatus();
            renderStage();
            refreshRecentRuns({ autoRestoreIfEmpty: false });
          }
        }
        return;
      }

      const shortTime = formatShortRunTime(job.created_at || job.updated_at);
      const sliceLabel = resolveSliceDisplayName(job.slice_id);
      state.stageNoteText =
        (options.autoRestored ? 'Restored · ' : 'Loaded · ') +
        sliceLabel +
        (shortTime ? ' (' + shortTime + ')' : '');
      renderRecentRunsMenu();
      renderStage();
    } catch (_) {}
  }

  async function runModalGeneration() {
    if (!isModalReady()) {
      openModalPopover('', true, false);
      return;
    }
    const enabledLanes = getEnabledLaneIdsOrdered();
    if (state.generating || enabledLanes.length === 0) return;

    const runToken = ++state.generateRunToken;
    const laneAudioEl = document.getElementById('laneAudioPlayer');
    if (laneAudioEl && !laneAudioEl.paused) {
      laneAudioEl.pause();
    }
    pauseOtherPlayers('none');
    closeRecentMenu();
    state.playingLaneId = null;
    state.activeLaneId = null;
    state.laneResults = {};
    state.generateJobId = null;
    state.generateJobStage = 'Waking L4 GPU…';
    state.generateActiveLaneId = enabledLanes[0];
    state.generateLanesCompleted = 0;
    state.generateLanesTotal = enabledLanes.length;
    state.generateServerRemainingSec = null;
    state.generateServerSyncAt = 0;
    state.generateAutoPlayed = false;
    state.currentRunCreatedAt = new Date().toISOString();
    state.currentRunSliceId = state.activeSliceId;
    state.stageNoteText = '';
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
      async_job: true,
      slice_id: state.activeSliceId,
      input_mode: state.inputMode,
      prompt: document.getElementById('promptInput').value.trim(),
      bpm: Number(document.getElementById('bpmInput').value || 128),
      duration_sec: Number(document.getElementById('durationSelect').value || 30),
      enabled_lanes: enabledLanes,
      reference_track: refPayload,
    };
    if (state.modalHfToken) {
      payload.hf_token = state.modalHfToken;
    }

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
    let timeoutId = abortCtrl
      ? setTimeout(() => {
          abortCtrl.abort();
        }, GENERATE_TIMEOUT_MS)
      : 0;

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

      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = 0;
      }
      if (runToken !== state.generateRunToken) return;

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
      if (runToken !== state.generateRunToken) return;

      if (data && data.job_id) {
        state.generateJobId = data.job_id;
        persistActiveJobId(data.job_id);
      }
      if (data && data.created_at) {
        state.currentRunCreatedAt = data.created_at;
      }

      if (data && data.job_id && (data.status === 'queued' || data.status === 'running')) {
        state.generateJobStage = data.stage || 'Waking L4 GPU…';
        applyServerJobTiming(data);
        if (Array.isArray(data.lanes) && data.lanes.length > 0) {
          ingestProgressLanes(data.lanes, data.profiles_ready, laneAudioEl, true);
        }
        updateModalStatus();
        updatePendingLaneLabelsInPlace();
        await pollGenerateJobUntilDone(data.job_id, runToken, laneAudioEl, true);
        return;
      }

      // Synchronous backward-compatible response (`{ lanes: [...] }`)
      if (data && Array.isArray(data.lanes)) {
        ingestProgressLanes(data.lanes, data.profiles_ready, laneAudioEl, true);
      }
    } catch (err) {
      if (runToken !== state.generateRunToken) return;
      const elapsedSec = getGenerateElapsedSec();
      const timedOut = Boolean(err && err.name === 'AbortError');
      state.modalAuthError = false;
      if (timedOut || elapsedSec >= 90) {
        openModalPopover(
          'GPU still warming / downloading models on first run — retry in 60s.',
          false
        );
      } else {
        openModalPopover('Could not reach Modal endpoint.', false);
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (runToken === state.generateRunToken) {
        stopGeneratingTimer();
        state.generating = false;
        state.generateActiveLaneId = null;
        state.generateServerRemainingSec = null;
        updateModalStatus();
        renderStage();
        refreshRecentRuns({ autoRestoreIfEmpty: false });
      }
    }
  }

  /* =========================================================================
   * ACE-Step 30s 3-Sweep Batch Eval Suite & Spreadsheet View
   * ========================================================================= */
  const EVAL_STYLE_ORDER_CLIENT = [
    'flowing_wave_27',
    'lucid_crystal_temple',
    'spirit_guides',
    'le_garage_hermetique',
    'psychedailies',
    'latest_core_mix',
    'none_base',
  ];

  const EVAL_SWEEPS_CLIENT = [
    { id: 'flowing_wave_prompt', label: 'Flowing Wave', short_slug: 'fw_prompt' },
    { id: 'flowing_wave_ref', label: 'Flowing Wave + Ref', short_slug: 'fw_ref' },
    { id: 'matched_style_prompt', label: 'Matched prompt', short_slug: 'matched' },
  ];

  function formatSweepCellLabel(row) {
    if (row.sweep_id === 'flowing_wave_prompt') return 'Flowing Wave';
    if (row.sweep_id === 'flowing_wave_ref') return 'Flowing Wave + Ref';
    if (row.sweep_id === 'matched_style_prompt') return 'Matched prompt';
    return String(row.sweep_label || '').replace(/\s*·\s*/g, ' ');
  }

  function buildClientEvalPlan(manifest) {
    if (!manifest) return [];
    const slicesById = {};
    (manifest.lora_slices || []).forEach((s) => {
      slicesById[s.id] = s;
    });
    const presets = manifest.prompt_presets || [];
    const fwPreset =
      presets.find((p) => p.id === 'flowing_wave_arc' || p.slice_id === 'flowing_wave_27') || {
        prompt:
          'Warm ecstatic dance pulse, rolling sub-bass groove, organic hand percussion, evolving analog pad lift and lush hall tail',
        bpm: 118,
      };
    const matchedBySlice = {};
    presets.forEach((p) => {
      if (p.slice_id && !matchedBySlice[p.slice_id]) {
        matchedBySlice[p.slice_id] = p;
      }
    });

    const rows = [];
    let idx = 0;
    EVAL_SWEEPS_CLIENT.forEach((sw) => {
      EVAL_STYLE_ORDER_CLIENT.forEach((sid) => {
        if (sid !== 'none_base' && !slicesById[sid]) return;
        idx += 1;
        const styleLabel = sid === 'none_base' ? 'Base models' : slicesById[sid].name;
        const useRef = sw.id === 'flowing_wave_ref';
        const pr = sw.id === 'matched_style_prompt' && matchedBySlice[sid] ? matchedBySlice[sid] : fwPreset;
        rows.push({
          row_index: idx,
          row_id: 'r' + String(idx).padStart(2, '0') + '_' + sw.short_slug + '_' + sid,
          sweep_id: sw.id,
          sweep_label: sw.label,
          sweep_short: sw.short_slug,
          slice_id: sid,
          style_label: styleLabel,
          engine: 'ACE-Step 1.5',
          input_mode: useRef ? 'ref_track' : 'prompt_only',
          ref_track_id: useRef ? 'flowing_wave_27' : '',
          ref_label: useRef ? 'Flowing Wave 27' : 'None',
          prompt: pr.prompt,
          bpm: pr.bpm || 118,
          target_duration_sec: 30,
          status: 'pending',
          duration_sec: 0,
          render_sec: 0,
          pretrained_lora: false,
          file_name: '',
          peaks: [],
        });
      });
    });
    return rows;
  }

  function populateEvalStyleFilter() {
    const sel = document.getElementById('evalStyleFilterSelect');
    if (!sel || !state.manifest) return;
    const prev = sel.value || 'all';
    const slicesById = {};
    (state.manifest.lora_slices || []).forEach((s) => {
      slicesById[s.id] = s.name;
    });
    const opts = ['<option value="all">All styles</option>'];
    EVAL_STYLE_ORDER_CLIENT.forEach((sid) => {
      const label = sid === 'none_base' ? 'Base models' : slicesById[sid];
      if (!label) return;
      opts.push('<option value="' + escapeHtml(sid) + '">' + escapeHtml(label) + '</option>');
    });
    sel.innerHTML = opts.join('');
    if (Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }

  function evalCurationKey(rowOrId) {
    const rid = typeof rowOrId === 'string' ? rowOrId : rowOrId.row_id;
    return (state.evalId || 'plan') + ':' + rid;
  }

  function isEvalRowStarred(rowOrId) {
    return Boolean(state.evalCuration.starred[evalCurationKey(rowOrId)]);
  }

  function isEvalRowDismissed(rowOrId) {
    return Boolean(state.evalCuration.dismissed[evalCurationKey(rowOrId)]);
  }

  function toggleEvalRowStar(rowId) {
    const key = evalCurationKey(rowId);
    if (state.evalCuration.starred[key]) {
      delete state.evalCuration.starred[key];
    } else {
      state.evalCuration.starred[key] = true;
      delete state.evalCuration.dismissed[key];
    }
    persistEvalCuration();
    renderEvalTable();
  }

  function toggleEvalRowDismiss(rowId) {
    const key = evalCurationKey(rowId);
    const wasPlayingThis = state.playingEvalRowId === rowId;
    const visibleBefore = getFilteredEvalRows();
    const prevIdx = visibleBefore.findIndex((r) => r.row_id === rowId);

    if (state.evalCuration.dismissed[key]) {
      delete state.evalCuration.dismissed[key];
    } else {
      state.evalCuration.dismissed[key] = true;
      delete state.evalCuration.starred[key];
    }
    persistEvalCuration();

    const visibleAfter = getFilteredEvalRows();
    if (state.evalFilterView === 'active' && state.evalCuration.dismissed[key]) {
      const nextCandidate =
        visibleAfter[Math.min(Math.max(0, prevIdx), Math.max(0, visibleAfter.length - 1))] || null;
      state.focusedEvalRowId = nextCandidate ? nextCandidate.row_id : null;
      if (wasPlayingThis) {
        const evalEl = document.getElementById('evalAudioPlayer');
        if (evalEl && !evalEl.paused) evalEl.pause();
        state.playingEvalRowId = null;
        if (nextCandidate && nextCandidate.status === 'ready') {
          renderEvalTable();
          togglePlayEvalRow(nextCandidate.row_id);
          return;
        }
      }
    }
    renderEvalTable();
  }

  function getFilteredEvalRows() {
    return state.evalRows.filter((row) => {
      if (state.evalFilterView === 'active' && isEvalRowDismissed(row)) return false;
      if (state.evalFilterView === 'starred' && !isEvalRowStarred(row)) return false;
      if (state.evalFilterSweep !== 'all' && row.sweep_id !== state.evalFilterSweep) return false;
      if (state.evalFilterStyle !== 'all' && row.slice_id !== state.evalFilterStyle) return false;
      if (state.evalFilterRef === 'none' && row.ref_track_id) return false;
      if (
        state.evalFilterRef !== 'all' &&
        state.evalFilterRef !== 'none' &&
        row.ref_track_id !== state.evalFilterRef
      ) {
        return false;
      }
      return true;
    });
  }

  function buildEvalMiniWaveformMarkup(row) {
    if (row.status !== 'ready' || !Array.isArray(row.peaks) || row.peaks.length === 0) {
      return '<span class="lane-flat-line"></span>';
    }
    return row.peaks
      .slice(0, 48)
      .map((p) => {
        const h = clamp(Math.round(Number(p) || 16), 12, 100);
        return '<span class="lane-wf-bar" style="height:' + h + '%"></span>';
      })
      .join('');
  }

  function updateEvalToolbarAndCountdownInPlace() {
    const noteEl = document.getElementById('evalStatusNote');
    const runBtn = document.getElementById('runEvalSuiteBtn');
    const dlBtn = document.getElementById('evalDownloadZipBtn');
    const dlLabel = document.getElementById('evalDownloadZipLabel');
    const recentAnchor = document.getElementById('evalRecentAnchor');
    const recentLabel = document.getElementById('evalRecentLabel');

    const total = state.evalRows.length || 21;
    const readyCount = state.evalRows.filter((r) => r.status === 'ready').length;
    const filtered = getFilteredEvalRows();
    const filteredReadyCount = filtered.filter((r) => r.status === 'ready').length;
    const starredCount = state.evalRows.filter((r) => isEvalRowStarred(r)).length;
    const activeCount = state.evalRows.filter((r) => !isEvalRowDismissed(r)).length;

    const btnActive = document.getElementById('evalFilterActiveBtn');
    const btnStarred = document.getElementById('evalFilterStarredBtn');
    const btnAll = document.getElementById('evalFilterAllBtn');
    if (btnActive) {
      btnActive.textContent = 'Active (' + activeCount + ')';
      btnActive.classList.toggle('active', state.evalFilterView === 'active');
    }
    if (btnStarred) {
      btnStarred.textContent = 'Starred (' + starredCount + ')';
      btnStarred.classList.toggle('active', state.evalFilterView === 'starred');
    }
    if (btnAll) {
      btnAll.textContent = 'All (' + total + ')';
      btnAll.classList.toggle('active', state.evalFilterView === 'all');
    }

    if (noteEl) {
      if (state.evalRunning) {
        const remStr = formatCountdownSec(getEvalRemainingSec());
        noteEl.textContent = readyCount + ' / ' + total + ' · ' + remStr;
      } else if (readyCount > 0) {
        noteEl.textContent = readyCount + ' / ' + total + ' ready';
      } else {
        noteEl.textContent = total + ' clips · 30s ACE-Step';
      }
    }

    if (runBtn) {
      runBtn.disabled = state.evalRunning;
      if (state.evalRunning) {
        const remStr = formatCountdownSec(getEvalRemainingSec());
        runBtn.textContent = 'Running ' + readyCount + '/' + total + ' · ' + remStr;
      } else {
        runBtn.textContent = readyCount > 0 ? 'Re-run 30s eval' : 'Run 30s eval';
      }
    }

    if (dlBtn && dlLabel) {
      dlBtn.disabled = filteredReadyCount === 0 || !state.evalId;
      if (state.evalFilterView === 'starred' && filteredReadyCount > 0) {
        dlLabel.textContent = 'Download starred (' + filteredReadyCount + ')';
      } else if (filteredReadyCount > 0 && filteredReadyCount < readyCount) {
        dlLabel.textContent = 'Download filtered (' + filteredReadyCount + ')';
      } else if (readyCount > 0) {
        dlLabel.textContent = 'Download all (' + readyCount + ')';
      } else {
        dlLabel.textContent = 'Download (.zip)';
      }
    }

    if (recentAnchor) {
      const hasEvals = isModalReady() && Array.isArray(state.evalRecentRuns) && state.evalRecentRuns.length > 0;
      recentAnchor.hidden = !hasEvals;
      if (recentLabel && hasEvals) {
        recentLabel.textContent = 'Recent evals (' + state.evalRecentRuns.length + ')';
      }
    }

    if (state.evalRunning && state.evalActiveRenderRowId) {
      const rowTimeEl = document.querySelector('[data-eval-time="' + state.evalActiveRenderRowId + '"]');
      if (rowTimeEl && !rowTimeEl.getAttribute('data-ready-label')) {
        rowTimeEl.textContent = formatCountdownSec(getEvalRowRemainingSec());
      }
    }
  }

  function renderEvalTable() {
    const tbody = document.getElementById('evalTableBody');
    if (!tbody) return;
    if (state.evalRows.length === 0 && state.manifest) {
      state.evalRows = buildClientEvalPlan(state.manifest);
    }
    const visibleRows = getFilteredEvalRows();
    const evalEl = document.getElementById('evalAudioPlayer');

    if (visibleRows.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="6" class="eval-empty-cell">No clips match the active filter.</td></tr>';
      updateEvalToolbarAndCountdownInPlace();
      return;
    }

    tbody.innerHTML = visibleRows
      .map((row) => {
        const isReady = row.status === 'ready' && Boolean(row.file_name);
        const isRunningRow = Boolean(
          state.evalRunning &&
            (row.status === 'running' || state.evalActiveRenderRowId === row.row_id) &&
            !isReady
        );
        const isPlaying = Boolean(
          isReady && state.playingEvalRowId === row.row_id && evalEl && !evalEl.paused
        );
        const isFocused = state.focusedEvalRowId === row.row_id;
        const starred = isEvalRowStarred(row);
        const dismissed = isEvalRowDismissed(row);
        const durSec = Number(row.duration_sec || row.target_duration_sec || 30);
        const readyDurLabel = fmtSec(durSec);
        const timeText = isReady
          ? readyDurLabel
          : isRunningRow
            ? formatCountdownSec(getEvalRowRemainingSec())
            : state.evalRunning
              ? 'Queued'
              : '0:30';
        const rowHumanLabel = formatSweepCellLabel(row) + ' ' + row.style_label;
        const hasRef = Boolean(row.ref_track_id);

        return (
          '<tr class="eval-row' +
          (isPlaying ? ' is-playing-row' : '') +
          (isRunningRow ? ' is-running-row' : '') +
          (isFocused ? ' is-focused-row' : '') +
          (dismissed ? ' is-dismissed-row' : '') +
          '" data-eval-row="' +
          escapeHtml(row.row_id) +
          '">' +
          '<td class="td-play">' +
          '<div class="eval-play-cell">' +
          '<button type="button" class="play-circle-btn eval-play-btn' +
          (isReady ? ' is-ready' : '') +
          '" data-eval-play="' +
          escapeHtml(row.row_id) +
          '" data-eval-label="' +
          escapeHtml(rowHumanLabel) +
          '"' +
          (isReady ? '' : ' disabled') +
          ' aria-label="' +
          (isPlaying ? 'Pause ' : 'Play ') +
          escapeHtml(rowHumanLabel) +
          '" title="' +
          (isPlaying ? 'Pause' : 'Play') +
          '">' +
          (isPlaying ? PAUSE_ICON_SVG : PLAY_ICON_SVG) +
          '</button>' +
          '<div class="eval-mini-waveform' +
          (isReady ? ' is-ready is-scrubbable' : '') +
          '" data-eval-scrub="' +
          escapeHtml(row.row_id) +
          '"' +
          (isReady
            ? ' role="slider" tabindex="0" aria-label="' +
              escapeHtml(rowHumanLabel) +
              ' playhead" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"'
            : ' aria-hidden="true"') +
          '>' +
          buildEvalMiniWaveformMarkup(row) +
          '<span class="playhead-cursor" data-eval-cursor="' +
          escapeHtml(row.row_id) +
          '" hidden aria-hidden="true"></span>' +
          '</div>' +
          '<span class="eval-row-time num-readout" data-eval-time="' +
          escapeHtml(row.row_id) +
          '" data-default-sec="' +
          escapeHtml(String(durSec)) +
          '"' +
          (isReady ? ' data-ready-label="' + escapeHtml(readyDurLabel) + '"' : '') +
          '>' +
          escapeHtml(timeText) +
          '</span>' +
          '</div>' +
          '</td>' +
          '<td class="td-sweep eval-cell-sweep" title="' +
          escapeHtml(formatSweepCellLabel(row)) +
          '">' +
          escapeHtml(formatSweepCellLabel(row)) +
          '</td>' +
          '<td class="td-style eval-cell-style" title="' +
          escapeHtml(row.style_label) +
          '">' +
          escapeHtml(row.style_label) +
          '</td>' +
          '<td class="td-ref eval-cell-ref' +
          (hasRef ? ' has-ref' : '') +
          '">' +
          escapeHtml(hasRef ? row.ref_label : '—') +
          '</td>' +
          '<td class="td-prompt eval-cell-prompt" title="' +
          escapeHtml(row.prompt + ' (' + row.bpm + ' BPM)') +
          '">' +
          escapeHtml(row.prompt) +
          '</td>' +
          '<td class="td-actions">' +
          '<div class="eval-actions-cell">' +
          '<button type="button" class="eval-icon-btn' +
          (starred ? ' is-starred' : '') +
          '" data-eval-star="' +
          escapeHtml(row.row_id) +
          '" aria-pressed="' +
          String(starred) +
          '" aria-label="' +
          (starred ? 'Unstar ' : 'Star ') +
          escapeHtml(rowHumanLabel) +
          '" title="' +
          (starred ? 'Starred' : 'Keep / star') +
          '">' +
          (starred ? STAR_FILLED_SVG : STAR_OUTLINE_SVG) +
          '</button>' +
          '<button type="button" class="eval-icon-btn' +
          (dismissed ? ' is-dismissed' : '') +
          '" data-eval-dismiss="' +
          escapeHtml(row.row_id) +
          '" aria-pressed="' +
          String(dismissed) +
          '" aria-label="' +
          (dismissed ? 'Restore ' : 'Filter out ') +
          escapeHtml(rowHumanLabel) +
          '" title="' +
          (dismissed ? 'Restore row' : 'Dismiss row') +
          '">' +
          CLOSE_ICON_SVG +
          '</button>' +
          '<button type="button" class="eval-icon-btn" data-eval-download="' +
          escapeHtml(row.row_id) +
          '"' +
          (isReady ? '' : ' disabled') +
          ' aria-label="Download ' +
          escapeHtml(rowHumanLabel) +
          '" title="Download clip">' +
          DOWNLOAD_ICON_SVG +
          '</button>' +
          '</div>' +
          '</td>' +
          '</tr>'
        );
      })
      .join('');

    tbody.querySelectorAll('[data-eval-play]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rid = btn.getAttribute('data-eval-play');
        if (rid) {
          state.focusedEvalRowId = rid;
          togglePlayEvalRow(rid);
        }
      });
    });

    tbody.querySelectorAll('[data-eval-star]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rid = btn.getAttribute('data-eval-star');
        if (rid) toggleEvalRowStar(rid);
      });
    });

    tbody.querySelectorAll('[data-eval-dismiss]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rid = btn.getAttribute('data-eval-dismiss');
        if (rid) toggleEvalRowDismiss(rid);
      });
    });

    tbody.querySelectorAll('[data-eval-download]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rid = btn.getAttribute('data-eval-download');
        if (rid) downloadSingleEvalRow(rid);
      });
    });

    tbody.querySelectorAll('[data-eval-scrub]').forEach((scrubEl) => {
      const rid = scrubEl.getAttribute('data-eval-scrub');
      const row = state.evalRows.find((r) => r.row_id === rid);
      if (!row || row.status !== 'ready' || !row.file_name) return;
      attachScrubHandler(scrubEl, async (ratio) => {
        const evalEl = document.getElementById('evalAudioPlayer');
        if (!evalEl) return;
        const entry = await ensureEvalRowAudio(state.evalId, row);
        if (!entry || !entry.blobUrl) return;
        if (state.activeEvalRowId !== rid || evalEl.src !== entry.blobUrl) {
          pauseOtherPlayers('eval');
          evalEl.src = entry.blobUrl;
          state.activeEvalRowId = rid;
        }
        const total =
          Number.isFinite(evalEl.duration) && evalEl.duration > 0
            ? evalEl.duration
            : Number(row.duration_sec || 30);
        try {
          evalEl.currentTime = ratio * total;
        } catch (_) {}
        syncAllPlayheads();
      });
    });

    updateEvalToolbarAndCountdownInPlace();
    syncAllPlayheads();
  }

  async function ensureEvalRowAudio(evalId, row) {
    if (!evalId || !row || !row.file_name || !isModalReady()) return null;
    const key = evalId + ':' + row.file_name;
    const cached = state.evalAudioCache[key];
    if (cached && cached.blobUrl && cached.bytes) return cached;
    if (cached && cached.promise) return cached.promise;

    const p = fetch(buildEvalFileUrl(state.modalEndpoint, evalId, row.file_name), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + state.modalPasskey },
    })
      .then(async (res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const ext = row.file_name.endsWith('.wav') ? 'wav' : 'mp3';
        const mime = ext === 'wav' ? 'audio/wav' : 'audio/mpeg';
        const blob = new Blob([bytes], { type: mime });
        const blobUrl = URL.createObjectURL(blob);
        const entry = { bytes: bytes, blobUrl: blobUrl, ext: ext };
        state.evalAudioCache[key] = entry;
        return entry;
      })
      .catch(() => {
        delete state.evalAudioCache[key];
        return null;
      });

    state.evalAudioCache[key] = { promise: p };
    return p;
  }

  function prefetchReadyEvalRows(limitCount) {
    if (!state.evalId || !isModalReady()) return;
    const maxN = limitCount || 3;
    let queued = 0;
    const visible = getFilteredEvalRows();
    for (let i = 0; i < visible.length && queued < maxN; i++) {
      const row = visible[i];
      if (row.status !== 'ready' || !row.file_name) continue;
      const key = state.evalId + ':' + row.file_name;
      if (!state.evalAudioCache[key]) {
        queued += 1;
        ensureEvalRowAudio(state.evalId, row);
      }
    }
  }

  async function togglePlayEvalRow(rowId) {
    const row = state.evalRows.find((r) => r.row_id === rowId);
    const evalEl = document.getElementById('evalAudioPlayer');
    if (!row || row.status !== 'ready' || !row.file_name || !evalEl) return;

    if (state.playingEvalRowId === rowId && !evalEl.paused) {
      evalEl.pause();
      state.playingEvalRowId = null;
      syncAllPlayheads();
      return;
    }

    pauseOtherPlayers('eval');
    state.focusedEvalRowId = rowId;
    state.activeEvalRowId = rowId;
    const entry = await ensureEvalRowAudio(state.evalId, row);
    if (!entry || !entry.blobUrl) return;

    state.playingEvalRowId = rowId;
    if (evalEl.src !== entry.blobUrl) {
      evalEl.src = entry.blobUrl;
    }
    evalEl
      .play()
      .then(() => {
        startPlayheadRaf();
      })
      .catch(() => {
        state.playingEvalRowId = null;
        syncAllPlayheads();
      });
    renderEvalTable();
  }

  async function downloadSingleEvalRow(rowId) {
    const row = state.evalRows.find((r) => r.row_id === rowId);
    if (!row || row.status !== 'ready' || !row.file_name || !state.evalId) return;
    const entry = await ensureEvalRowAudio(state.evalId, row);
    if (!entry || !entry.bytes) return;
    const mime = entry.ext === 'wav' ? 'audio/wav' : 'audio/mpeg';
    const fileName =
      String(row.row_index).padStart(2, '0') +
      '_' +
      cleanFileSlug(row.sweep_short || row.sweep_id, 'sweep') +
      '_' +
      cleanFileSlug(row.slice_id, 'style') +
      '.' +
      entry.ext;
    triggerBlobDownload(new Blob([entry.bytes], { type: mime }), fileName);
  }

  async function downloadEvalZip() {
    if (!state.evalId) return;
    const readyVisible = getFilteredEvalRows().filter((r) => r.status === 'ready' && r.file_name);
    if (readyVisible.length === 0) return;

    const dlBtn = document.getElementById('evalDownloadZipBtn');
    const dlLabel = document.getElementById('evalDownloadZipLabel');
    if (dlBtn) dlBtn.disabled = true;
    if (dlLabel) dlLabel.textContent = 'Packing ZIP…';

    try {
      const entries = [];
      for (let i = 0; i < readyVisible.length; i++) {
        const row = readyVisible[i];
        const fetched = await ensureEvalRowAudio(state.evalId, row);
        if (!fetched || !fetched.bytes) continue;
        const fname =
          String(row.row_index).padStart(2, '0') +
          '_' +
          cleanFileSlug(row.sweep_short || row.sweep_id, 'sweep') +
          '_' +
          cleanFileSlug(row.slice_id, 'style') +
          '.' +
          fetched.ext;
        entries.push({ name: fname, bytes: fetched.bytes });
      }
      if (entries.length === 0) return;
      const summary = {
        eval_id: state.evalId,
        filter_view: state.evalFilterView,
        exported_clips: entries.length,
        rows: readyVisible.map((r) => ({
          row_index: r.row_index,
          sweep: r.sweep_label,
          style: r.style_label,
          reference: r.ref_label,
          prompt: r.prompt,
          bpm: r.bpm,
          starred: isEvalRowStarred(r),
        })),
      };
      entries.push({
        name: 'eval_summary.json',
        bytes: new TextEncoder().encode(JSON.stringify(summary, null, 2) + '\n'),
      });
      const zipBlob = buildStoreZipBlob(entries);
      triggerBlobDownload(zipBlob, 'style_studio_eval_' + state.evalId + '.zip');
    } finally {
      updateEvalToolbarAndCountdownInPlace();
    }
  }

  function persistActiveEvalId(evalId) {
    try {
      if (evalId) {
        localStorage.setItem(LS_ACTIVE_EVAL_KEY, evalId);
      } else {
        localStorage.removeItem(LS_ACTIVE_EVAL_KEY);
      }
    } catch (_) {}
  }

  function getStoredActiveEvalId() {
    try {
      return (localStorage.getItem(LS_ACTIVE_EVAL_KEY) || '').trim();
    } catch (_) {
      return '';
    }
  }

  function startEvalTimer() {
    stopEvalTimer();
    state.evalTimerId = setInterval(() => {
      if (!state.evalRunning) {
        stopEvalTimer();
        return;
      }
      updateModalStatus();
      updateEvalToolbarAndCountdownInPlace();
    }, 500);
  }

  function stopEvalTimer() {
    if (state.evalTimerId) {
      clearInterval(state.evalTimerId);
      state.evalTimerId = 0;
    }
  }

  function ingestEvalPayload(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.eval_id) {
      state.evalId = ev.eval_id;
      persistActiveEvalId(ev.eval_id);
    }
    state.evalStatus = ev.status || state.evalStatus;
    state.evalStage = ev.stage || state.evalStage;
    if (Array.isArray(ev.rows) && ev.rows.length > 0) {
      state.evalRows = ev.rows;
    }
    state.evalCompletedRows =
      typeof ev.completed_rows === 'number'
        ? ev.completed_rows
        : state.evalRows.filter((r) => r.status === 'ready').length;
    state.evalTotalRows = typeof ev.total_rows === 'number' ? ev.total_rows : state.evalRows.length || 21;
    if (typeof ev.avg_clip_sec === 'number' && ev.avg_clip_sec > 0) {
      state.evalAvgClipSec = ev.avg_clip_sec;
    }
    if (typeof ev.estimated_remaining_sec === 'number') {
      state.evalServerRemainingSec = ev.estimated_remaining_sec;
      state.evalPollSyncAt = Date.now();
    }
    const nextActiveRow = ev.active_row_id || null;
    if (nextActiveRow !== state.evalActiveRenderRowId) {
      state.evalActiveRenderRowId = nextActiveRow;
      state.evalActiveRowStartedAt = Date.now();
    }
    if (Array.isArray(ev.profiles_ready)) {
      state.pretrainStatus = Object.assign({}, state.pretrainStatus || {}, {
        profiles_completed: ev.profiles_ready,
        profiles_total: getTotalStyleProfilesCount(),
      });
    }
    prefetchReadyEvalRows(3);
  }

  async function fetchEvalStatusOnce(evalId) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const tId = ctrl ? setTimeout(() => ctrl.abort(), GENERATE_POLL_REQ_TIMEOUT_MS) : 0;
    try {
      return await fetch(buildEvalStatusUrl(state.modalEndpoint, evalId), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + state.modalPasskey },
        signal: ctrl ? ctrl.signal : undefined,
      });
    } finally {
      if (tId) clearTimeout(tId);
    }
  }

  async function pollEvalUntilDone(evalId, evalToken) {
    let failures = 0;
    const deadlineMs = Date.now() + 35 * 60 * 1000;

    while (Date.now() < deadlineMs) {
      if (evalToken !== state.evalRunToken || !isModalReady()) return;
      await sleepMs(getPollIntervalMs());
      if (evalToken !== state.evalRunToken || !isModalReady()) return;

      let res = null;
      try {
        res = await fetchEvalStatusOnce(evalId);
      } catch (_) {
        res = null;
      }
      if (evalToken !== state.evalRunToken) return;

      if (!res || !res.ok) {
        if (res && (res.status === 401 || res.status === 403)) {
          state.modalAuthError = true;
          openModalPopover('Invalid passkey.', false, false);
          return;
        }
        failures += 1;
        if (failures <= MAX_GENERATE_POLL_RETRIES) continue;
        openModalPopover('Lost connection while polling eval suite.', false, false);
        return;
      }

      const ev = await res.json().catch(() => null);
      if (!ev || typeof ev !== 'object') continue;
      failures = 0;
      ingestEvalPayload(ev);
      updateModalStatus();
      renderEvalTable();

      if (ev.status === 'ready') {
        return;
      }
      if (ev.status === 'error' || ev.ok === false) {
        openModalPopover(ev.error || 'Eval suite failed.', false, false);
        return;
      }
    }
  }

  function closeEvalRecentMenu() {
    const menu = document.getElementById('evalRecentMenu');
    const btn = document.getElementById('evalRecentBtn');
    state.evalRecentMenuOpen = false;
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function renderEvalRecentMenu() {
    const menu = document.getElementById('evalRecentMenu');
    if (!menu) return;
    if (!Array.isArray(state.evalRecentRuns) || state.evalRecentRuns.length === 0) {
      menu.innerHTML = '';
      updateEvalToolbarAndCountdownInPlace();
      return;
    }
    menu.innerHTML = state.evalRecentRuns
      .map((run) => {
        const isCurrent = Boolean(state.evalId && run.eval_id === state.evalId);
        const timeStr = formatShortRunTime(run.created_at || run.updated_at) || 'Eval';
        const isLive = run.status === 'queued' || run.status === 'running';
        const countBit =
          (isLive ? 'Live ' : '') + (run.completed_rows || 0) + '/' + (run.total_rows || 21);
        return (
          '<button type="button" role="menuitem" class="recent-run-item' +
          (isCurrent ? ' is-current' : '') +
          '" data-recent-eval="' +
          escapeHtml(run.eval_id) +
          '">' +
          '<span class="recent-run-top">' +
          '<span class="recent-run-slice">ACE-Step 30s (' +
          escapeHtml(timeStr) +
          ')</span>' +
          '<span class="recent-run-meta num-readout">' +
          escapeHtml(countBit) +
          '</span>' +
          '</span>' +
          '<span class="recent-run-prompt">Flowing Wave + Ref + Matched styles</span>' +
          '</button>'
        );
      })
      .join('');

    menu.querySelectorAll('[data-recent-eval]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const eid = btn.getAttribute('data-recent-eval');
        closeEvalRecentMenu();
        if (eid) {
          loadEvalById(eid, { resumeIfRunning: true });
        }
      });
    });
    updateEvalToolbarAndCountdownInPlace();
  }

  function openEvalRecentMenu() {
    const menu = document.getElementById('evalRecentMenu');
    const btn = document.getElementById('evalRecentBtn');
    if (!menu || !btn || !state.evalRecentRuns.length) return;
    renderEvalRecentMenu();
    state.evalRecentMenuOpen = true;
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
  }

  async function loadEvalById(evalId, opts) {
    const options = opts || {};
    if (!isModalReady() || !evalId) return;
    try {
      const res = await fetchEvalStatusOnce(evalId);
      if (!res.ok) return;
      const ev = await res.json().catch(() => null);
      if (!ev || typeof ev !== 'object') return;

      const evalToken = ++state.evalRunToken;
      const evalEl = document.getElementById('evalAudioPlayer');
      if (evalEl && !evalEl.paused) evalEl.pause();
      state.playingEvalRowId = null;
      state.activeEvalRowId = null;
      ingestEvalPayload(ev);

      const isLive = ev.status === 'queued' || ev.status === 'running';
      if (isLive && options.resumeIfRunning !== false) {
        state.evalRunning = true;
        startEvalTimer();
        updateModalStatus();
        renderEvalTable();
        try {
          await pollEvalUntilDone(evalId, evalToken);
        } finally {
          if (evalToken === state.evalRunToken) {
            stopEvalTimer();
            state.evalRunning = false;
            state.evalActiveRenderRowId = null;
            updateModalStatus();
            renderEvalTable();
            refreshRecentEvals({ autoRestoreIfEmpty: false });
          }
        }
        return;
      }

      renderEvalRecentMenu();
      renderEvalTable();
    } catch (_) {}
  }

  async function refreshRecentEvals(opts) {
    const options = opts || {};
    if (!isModalReady()) {
      state.evalRecentRuns = [];
      closeEvalRecentMenu();
      updateEvalToolbarAndCountdownInPlace();
      return;
    }
    try {
      const res = await fetch(buildEndpointRouteUrl(state.modalEndpoint, '/eval/recent'), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + state.modalPasskey },
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data || !Array.isArray(data.runs)) return;
      state.evalRecentRuns = data.runs;
      renderEvalRecentMenu();

      const hasReadyEvalRows = state.evalRows.some((r) => r.status === 'ready');
      if (options.autoRestoreIfEmpty && !state.evalRunning && !hasReadyEvalRows) {
        const storedId = getStoredActiveEvalId();
        const activeId =
          data.active_eval_id ||
          (storedId &&
          data.runs.some((r) => r.eval_id === storedId && (r.status === 'queued' || r.status === 'running'))
            ? storedId
            : '');
        if (activeId) {
          await loadEvalById(activeId, { resumeIfRunning: true });
          return;
        }
        const readyId =
          (storedId && data.runs.some((r) => r.eval_id === storedId && r.status === 'ready')
            ? storedId
            : '') || data.latest_ready_eval_id;
        if (readyId) {
          await loadEvalById(readyId, { resumeIfRunning: false });
        }
      }
    } catch (_) {}
  }

  async function runModalEvalSuite() {
    if (!isModalReady()) {
      openModalPopover('', false, true);
      return;
    }
    if (state.evalRunning) return;

    const evalToken = ++state.evalRunToken;
    pauseOtherPlayers('none');
    closeEvalRecentMenu();
    state.playingEvalRowId = null;
    state.activeEvalRowId = null;
    state.evalRows = buildClientEvalPlan(state.manifest);
    state.evalCompletedRows = 0;
    state.evalTotalRows = state.evalRows.length || 21;
    state.evalAvgClipSec = 7.5;
    state.evalServerRemainingSec = (state.evalTotalRows || 21) * 7.5 + 9;
    state.evalPollSyncAt = Date.now();
    state.evalActiveRenderRowId = state.evalRows[0] ? state.evalRows[0].row_id : null;
    state.evalActiveRowStartedAt = Date.now();
    state.evalRunning = true;
    startEvalTimer();
    updateModalStatus();
    renderEvalTable();

    try {
      const res = await fetch(buildEndpointRouteUrl(state.modalEndpoint, '/eval/run'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + state.modalPasskey,
        },
        body: JSON.stringify({
          duration_sec: 30,
          sweeps: ['flowing_wave_prompt', 'flowing_wave_ref', 'matched_style_prompt'],
          force: true,
        }),
      });
      if (evalToken !== state.evalRunToken) return;

      if (res.status === 401 || res.status === 403) {
        state.modalAuthError = true;
        openModalPopover('Invalid passkey.', false, false);
        return;
      }
      if (res.status === 404) {
        openModalPopover('Update Modal worker: git pull && .venv/bin/modal deploy backends/modal_worker.py', false, false);
        return;
      }
      const ev = await res.json().catch(() => null);
      if (!res.ok || !ev || ev.ok === false) {
        openModalPopover((ev && (ev.error || ev.detail)) || 'Could not start eval suite.', false, false);
        return;
      }
      ingestEvalPayload(ev);
      updateModalStatus();
      renderEvalTable();

      if (ev.eval_id && (ev.status === 'queued' || ev.status === 'running')) {
        await pollEvalUntilDone(ev.eval_id, evalToken);
      }
    } catch (_) {
      if (evalToken !== state.evalRunToken) return;
      openModalPopover('Could not reach Modal endpoint.', false, false);
    } finally {
      if (evalToken === state.evalRunToken) {
        stopEvalTimer();
        state.evalRunning = false;
        state.evalActiveRenderRowId = null;
        updateModalStatus();
        renderEvalTable();
        refreshRecentEvals({ autoRestoreIfEmpty: false });
      }
    }
  }

  function setWorkspaceView(view) {
    const next = view === 'eval' ? 'eval' : 'audition';
    state.activeView = next;
    try {
      localStorage.setItem(LS_ACTIVE_VIEW_KEY, next);
    } catch (_) {}

    const audBtn = document.getElementById('viewAuditionBtn');
    const evalBtn = document.getElementById('viewEvalBtn');
    const audPane = document.getElementById('auditionWorkspace');
    const evalPane = document.getElementById('evalSuiteView');

    const isEval = next === 'eval';
    if (audBtn) {
      audBtn.classList.toggle('active', !isEval);
      audBtn.setAttribute('aria-selected', String(!isEval));
    }
    if (evalBtn) {
      evalBtn.classList.toggle('active', isEval);
      evalBtn.setAttribute('aria-selected', String(isEval));
    }
    if (audPane) audPane.hidden = isEval;
    if (evalPane) evalPane.hidden = !isEval;

    if (isEval) {
      renderEvalTable();
    } else {
      renderStage();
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
    const hfInput = document.getElementById('modalHfTokenInput');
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

    const evalAudioEl = document.getElementById('evalAudioPlayer');
    if (evalAudioEl) {
      evalAudioEl.addEventListener('timeupdate', syncAllPlayheads);
      evalAudioEl.addEventListener('loadedmetadata', syncAllPlayheads);
      evalAudioEl.addEventListener('pause', syncAllPlayheads);
      evalAudioEl.addEventListener('play', startPlayheadRaf);
      evalAudioEl.addEventListener('ended', () => {
        state.playingEvalRowId = null;
        syncAllPlayheads();
      });
    }

    modalStatusBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (modalPopover.hidden) {
        openModalPopover('', false, false);
      } else {
        closeModalPopover();
      }
    });

    function saveModalCredentials() {
      const check = validateModalUrl(epInput.value);
      const passkey = pkInput.value.trim();
      const hfToken = hfInput ? hfInput.value.trim() : '';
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
      if (hfToken && !/^hf_[A-Za-z0-9_-]{6,256}$/.test(hfToken)) {
        errEl.textContent = 'HF token must start with hf_ (or leave blank).';
        errEl.hidden = false;
        if (hfInput) hfInput.focus();
        return;
      }

      const prevHfToken = state.modalHfToken;
      state.modalEndpoint = check.normalized;
      state.modalPasskey = passkey;
      state.modalHfToken = hfToken;
      state.modalErrorText = '';
      state.modalAuthError = false;
      try {
        localStorage.setItem(LS_ENDPOINT_KEY, state.modalEndpoint);
        localStorage.setItem(LS_PASSKEY_KEY, state.modalPasskey);
        if (state.modalHfToken) {
          localStorage.setItem(LS_HF_TOKEN_KEY, state.modalHfToken);
        } else {
          localStorage.removeItem(LS_HF_TOKEN_KEY);
        }
      } catch (_) {}

      if (!prevHfToken && state.modalHfToken) {
        state.enabledLanes.add('lane_2_stable_audio_lora');
        persistEnabledLanes();
        if (
          state.laneResults.lane_2_stable_audio_lora &&
          state.laneResults.lane_2_stable_audio_lora.needs_hf_token
        ) {
          delete state.laneResults.lane_2_stable_audio_lora;
        }
        renderStage();
      }

      const shouldRunGen = state.pendingGenerateAfterSave;
      const shouldRunEval = state.pendingEvalAfterSave;
      closeModalPopover();
      updateModalStatus();
      refreshPretrainStatus();
      if (shouldRunGen) {
        runModalGeneration();
        refreshRecentEvals({ autoRestoreIfEmpty: true });
      } else if (shouldRunEval) {
        runModalEvalSuite();
        refreshRecentRuns({ autoRestoreIfEmpty: true });
      } else {
        refreshRecentRuns({ autoRestoreIfEmpty: true });
        refreshRecentEvals({ autoRestoreIfEmpty: true });
      }
    }

    modalSaveBtn.addEventListener('click', saveModalCredentials);
    const pretrainBtn = document.getElementById('pretrainTriggerBtn');
    if (pretrainBtn) {
      pretrainBtn.addEventListener('click', triggerModalPretrain);
    }
    [epInput, pkInput, hfInput].filter(Boolean).forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveModalCredentials();
        }
      });
    });

    modalClearBtn.addEventListener('click', () => {
      clearPretrainPoll();
      stopGeneratingTimer();
      stopEvalTimer();
      state.generateRunToken += 1;
      state.evalRunToken += 1;
      state.generating = false;
      state.evalRunning = false;
      state.generateJobId = null;
      state.generateActiveLaneId = null;
      state.evalActiveRenderRowId = null;
      state.recentRuns = [];
      state.evalRecentRuns = [];
      state.stageNoteText = '';
      state.modalEndpoint = '';
      state.modalPasskey = '';
      state.modalHfToken = '';
      state.modalErrorText = '';
      state.modalAuthError = false;
      state.pretrainStatus = null;
      persistActiveJobId('');
      persistActiveEvalId('');
      try {
        localStorage.removeItem(LS_ENDPOINT_KEY);
        localStorage.removeItem(LS_PASSKEY_KEY);
        localStorage.removeItem(LS_HF_TOKEN_KEY);
      } catch (_) {}
      closeRecentMenu();
      closeEvalRecentMenu();
      closeModalPopover();
      updateModalStatus();
      renderStage();
      renderEvalTable();
    });

    const generateBtn = document.getElementById('generateAllBtn');
    const runEvalBtn = document.getElementById('runEvalSuiteBtn');
    document.addEventListener('click', (e) => {
      if (
        !modalPopover.hidden &&
        !modalPopover.contains(e.target) &&
        !modalStatusBtn.contains(e.target) &&
        !(generateBtn && generateBtn.contains(e.target)) &&
        !(runEvalBtn && runEvalBtn.contains(e.target))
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

    const dlAllBtn = document.getElementById('downloadAllBtn');
    if (dlAllBtn) {
      dlAllBtn.addEventListener('click', () => {
        downloadAllLanesZip();
      });
    }

    const recentAnchor = document.getElementById('recentDropdownAnchor');
    const recentBtn = document.getElementById('recentRunsBtn');
    if (recentBtn) {
      recentBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.recentMenuOpen) {
          closeRecentMenu();
        } else {
          openRecentMenu();
        }
      });
    }

    document.addEventListener('click', (e) => {
      if (state.recentMenuOpen && recentAnchor && !recentAnchor.contains(e.target)) {
        closeRecentMenu();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.recentMenuOpen) {
        closeRecentMenu();
        if (recentBtn) recentBtn.focus();
      }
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

    // Top view switcher & Eval Suite controls
    const viewAuditionBtn = document.getElementById('viewAuditionBtn');
    const viewEvalBtn = document.getElementById('viewEvalBtn');
    if (viewAuditionBtn) {
      viewAuditionBtn.addEventListener('click', () => setWorkspaceView('audition'));
    }
    if (viewEvalBtn) {
      viewEvalBtn.addEventListener('click', () => setWorkspaceView('eval'));
    }

    if (runEvalBtn) {
      runEvalBtn.addEventListener('click', () => {
        runModalEvalSuite();
      });
    }

    const evalDlZipBtn = document.getElementById('evalDownloadZipBtn');
    if (evalDlZipBtn) {
      evalDlZipBtn.addEventListener('click', () => {
        downloadEvalZip();
      });
    }

    ['evalFilterActiveBtn', 'evalFilterStarredBtn', 'evalFilterAllBtn'].forEach((id) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-eval-view') || 'active';
        state.evalFilterView = v;
        renderEvalTable();
      });
    });

    const sweepSel = document.getElementById('evalSweepFilterSelect');
    if (sweepSel) {
      sweepSel.addEventListener('change', () => {
        state.evalFilterSweep = sweepSel.value || 'all';
        renderEvalTable();
      });
    }
    const styleSel = document.getElementById('evalStyleFilterSelect');
    if (styleSel) {
      styleSel.addEventListener('change', () => {
        state.evalFilterStyle = styleSel.value || 'all';
        renderEvalTable();
      });
    }
    const refSel = document.getElementById('evalRefFilterSelect');
    if (refSel) {
      refSel.addEventListener('change', () => {
        state.evalFilterRef = refSel.value || 'all';
        renderEvalTable();
      });
    }

    const evalRecentAnchor = document.getElementById('evalRecentAnchor');
    const evalRecentBtn = document.getElementById('evalRecentBtn');
    if (evalRecentBtn) {
      evalRecentBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.evalRecentMenuOpen) {
          closeEvalRecentMenu();
        } else {
          openEvalRecentMenu();
        }
      });
    }
    document.addEventListener('click', (e) => {
      if (state.evalRecentMenuOpen && evalRecentAnchor && !evalRecentAnchor.contains(e.target)) {
        closeEvalRecentMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.evalRecentMenuOpen) {
        closeEvalRecentMenu();
        if (evalRecentBtn) evalRecentBtn.focus();
      }
    });

    // Rapid-audition keyboard navigation in Eval Suite (ArrowDown / ArrowUp / Space)
    document.addEventListener('keydown', (e) => {
      if (state.activeView !== 'eval') return;
      if (!modalPopover.hidden) return;
      const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      const visible = getFilteredEvalRows();
      if (visible.length === 0) return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const curId = state.focusedEvalRowId || state.playingEvalRowId || state.activeEvalRowId;
        let idx = visible.findIndex((r) => r.row_id === curId);
        if (idx === -1) {
          idx = e.key === 'ArrowDown' ? 0 : visible.length - 1;
        } else {
          idx = e.key === 'ArrowDown' ? Math.min(visible.length - 1, idx + 1) : Math.max(0, idx - 1);
        }
        const nextRow = visible[idx];
        if (!nextRow) return;
        state.focusedEvalRowId = nextRow.row_id;
        const evalEl = document.getElementById('evalAudioPlayer');
        const wasPlaying = Boolean(evalEl && !evalEl.paused);
        renderEvalTable();
        const domRow = document.querySelector('[data-eval-row="' + nextRow.row_id + '"]');
        if (domRow && domRow.scrollIntoView) {
          domRow.scrollIntoView({ block: 'nearest' });
        }
        if (wasPlaying && nextRow.status === 'ready') {
          togglePlayEvalRow(nextRow.row_id);
        }
      } else if (e.key === ' ' && (!tag || tag === 'BODY' || tag === 'DIV' || tag === 'TR' || tag === 'TD')) {
        const targetId =
          state.focusedEvalRowId ||
          state.playingEvalRowId ||
          state.activeEvalRowId ||
          (visible.find((r) => r.status === 'ready') || {}).row_id;
        if (targetId) {
          e.preventDefault();
          togglePlayEvalRow(targetId);
        }
      }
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
    state.evalRows = buildClientEvalPlan(manifest);
    manifest.picker_albums.forEach((a) => {
      state.enabledAlbums.add(a.id);
    });
    if (state.customRefTracks.length > 0) {
      state.enabledAlbums.add('uploaded');
    }
    populateEvalStyleFilter();
    updateModalStatus();
    renderProfiles();
    renderPromptPresets();
    renderAlbumFilterMenu();
    renderTrackList();
    renderStage();
    renderEvalTable();
    wireControls();
    setWorkspaceView(state.activeView);
    if (isModalReady()) {
      refreshPretrainStatus();
      refreshRecentRuns({ autoRestoreIfEmpty: true });
      refreshRecentEvals({ autoRestoreIfEmpty: true });
    }
  });
})();
