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

  function buildGenerateUrl(baseEndpoint) {
    const parsed = new URL(baseEndpoint);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/health') {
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

  function updateModalStatus() {
    const badge = document.getElementById('modalStatusBtn');
    const text = document.getElementById('modalStatusText');
    const clearBtn = document.getElementById('modalClearBtn');
    const genBtn = document.getElementById('generateAllBtn');
    if (!badge || !text) return;

    const ready = isModalReady();
    badge.classList.toggle('is-queued', state.generating);
    badge.classList.toggle('is-error', !state.generating && Boolean(state.modalErrorText));
    badge.classList.toggle('is-active', !state.generating && !state.modalErrorText && ready);

    if (state.generating) {
      text.textContent = 'Modal · Generating';
    } else if (state.modalErrorText) {
      text.textContent = state.modalAuthError ? 'Modal · Check key' : 'Modal · Error';
    } else if (ready) {
      text.textContent = 'Modal · Ready';
    } else {
      text.textContent = 'Modal · Setup';
    }

    if (clearBtn) {
      clearBtn.hidden = !ready;
    }
    if (genBtn) {
      genBtn.disabled = state.generating;
      genBtn.textContent = state.generating ? 'Generating…' : 'Generate';
    }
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

  function renderProfiles() {
    const list = document.getElementById('profileList');
    const items = state.manifest.lora_slices.concat([
      {
        id: 'none_base',
        name: 'Base models',
        track_count: 0,
        duration_label: '',
      },
    ]);

    list.innerHTML = items
      .map((sl) => {
        const active = sl.id === state.activeSliceId;
        let meta = '';
        if (sl.id !== 'none_base') {
          meta = sl.track_count === 1 ? sl.duration_label : sl.track_count + ' tracks';
        }
        return (
          '<button type="button" class="profile-option' +
          (active ? ' active' : '') +
          '" role="radio" aria-checked="' +
          active +
          '" data-slice="' +
          escapeHtml(sl.id) +
          '">' +
          '<span>' +
          escapeHtml(sl.name) +
          '</span>' +
          (meta ? '<span class="profile-meta num-readout">' + escapeHtml(meta) + '</span>' : '') +
          '</button>'
        );
      })
      .join('');

    list.querySelectorAll('.profile-option').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeSliceId = btn.dataset.slice;
        updateModalStatus();
        renderProfiles();
        renderStage();
      });
    });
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

  function renderAlbumChips() {
    const row = document.getElementById('albumFilterRow');
    row.innerHTML = state.manifest.picker_albums
      .map((alb) => {
        const active = state.enabledAlbums.has(alb.id);
        return (
          '<button type="button" class="chip-btn' +
          (active ? ' active' : '') +
          '" data-album="' +
          escapeHtml(alb.id) +
          '">' +
          escapeHtml(alb.album) +
          '</button>'
        );
      })
      .join('');

    row.querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.album;
        if (state.enabledAlbums.has(id) && state.enabledAlbums.size > 1) {
          state.enabledAlbums.delete(id);
        } else {
          state.enabledAlbums.add(id);
        }
        renderAlbumChips();
        renderTrackList();
      });
    });
  }

  function filteredTracks() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.manifest.picker_tracks.filter((t) => {
      if (!state.enabledAlbums.has(t.era)) return false;
      if (!q) return true;
      const hay = [t.title, t.album, t.key_label, t.cluster_label].concat(t.style_tags || []).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderTrackList() {
    const list = document.getElementById('trackList');
    const tracks = filteredTracks();
    if (!state.selectedTrackId || !tracks.some((x) => x.id === state.selectedTrackId)) {
      state.selectedTrackId = tracks.length > 0 ? tracks[0].id : null;
    }
    list.innerHTML = tracks
      .map((t) => {
        const active = t.id === state.selectedTrackId;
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

    list.querySelectorAll('.track-row').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedTrackId = btn.dataset.track;
        const tr = state.manifest.picker_tracks.find((x) => x.id === state.selectedTrackId);
        if (tr) {
          state.windowStartSec = Math.min(Math.round(tr.preview_start_sec || 30), Math.max(0, Math.floor(tr.duration_sec - 20)));
          document.getElementById('bpmInput').value = Math.round(tr.bpm || 110);
        }
        updateModalStatus();
        renderTrackList();
        renderSelectedTrack();
        renderStage();
      });
    });
    renderSelectedTrack();
  }

  function renderSelectedTrack() {
    const bar = document.getElementById('selectedRefBar');
    if (state.inputMode !== 'ref_track' || !state.selectedTrackId) {
      bar.hidden = true;
      return;
    }
    const tr = state.manifest.picker_tracks.find((x) => x.id === state.selectedTrackId);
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
    const selectedDur = Number(document.getElementById('durationSelect').value || 45);
    const isBase = state.activeSliceId === 'none_base';
    const letters = ['Track A', 'Track B', 'Track C', 'Track D'];

    grid.innerHTML = state.laneOrder
      .map((laneIdx, displayPos) => {
        const lane = state.manifest.lanes[laneIdx];
        const blind = state.blindShuffle;
        const title = blind ? letters[displayPos] : lane.title;
        const role = blind ? 'Blind audition' : isBase ? lane.base_role : lane.role;
        const rendered = state.laneResults[lane.lane_id];
        const hasAudio = Boolean(rendered && rendered.audio_url);
        const isPlaying = hasAudio && state.playingLaneId === lane.lane_id;
        const clipSec = rendered && rendered.duration_sec
          ? rendered.duration_sec
          : Math.min(selectedDur, lane.max_duration_sec || selectedDur);
        const timeLabel = state.generating ? 'Generating…' : fmtSec(clipSec);
        const iconSvg = isPlaying
          ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>'
          : '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5L8 5.5z"/></svg>';

        return (
          '<article class="lane-card">' +
          '<div class="lane-head">' +
          '<h3 class="lane-title">' +
          escapeHtml(title) +
          '</h3>' +
          '<p class="lane-role">' +
          escapeHtml(role) +
          '</p>' +
          '</div>' +
          '<div class="lane-player' +
          (state.generating || hasAudio ? ' is-queued' : '') +
          '">' +
          '<button type="button" class="play-circle-btn' +
          (hasAudio ? ' is-ready' : '') +
          '" data-lane-play="' +
          escapeHtml(lane.lane_id) +
          '"' +
          (hasAudio && !state.generating ? '' : ' disabled') +
          ' aria-label="' +
          (isPlaying ? 'Pause ' : 'Play ') +
          escapeHtml(title) +
          '">' +
          iconSvg +
          '</button>' +
          '<div class="lane-waveform" aria-hidden="true">' +
          buildWaveformBars(laneIdx) +
          '</div>' +
          '<span class="lane-time num-readout">' +
          escapeHtml(timeLabel) +
          '</span>' +
          '</div>' +
          '</article>'
        );
      })
      .join('');

    const laneAudioEl = document.getElementById('laneAudioPlayer');
    const refAudioEl = document.getElementById('refAudioPlayer');
    grid.querySelectorAll('[data-lane-play]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const laneId = btn.getAttribute('data-lane-play');
        const rendered = state.laneResults[laneId];
        if (!rendered || !rendered.audio_url || !laneAudioEl) return;

        if (refAudioEl && !refAudioEl.paused) {
          refAudioEl.pause();
          const pBtn = document.getElementById('previewPlayBtn');
          if (pBtn) pBtn.textContent = 'Preview';
        }

        if (state.playingLaneId === laneId && !laneAudioEl.paused) {
          laneAudioEl.pause();
          state.playingLaneId = null;
          renderStage();
          return;
        }

        state.playingLaneId = laneId;
        if (laneAudioEl.src !== rendered.audio_url) {
          laneAudioEl.src = rendered.audio_url;
        }
        laneAudioEl.play().catch(() => {
          state.playingLaneId = null;
          renderStage();
        });
        renderStage();
      });
    });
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
    state.playingLaneId = null;
    state.modalErrorText = '';
    state.modalAuthError = false;
    state.generating = true;
    updateModalStatus();
    renderStage();

    let refPayload = null;
    if (state.inputMode === 'ref_track' && state.selectedTrackId) {
      const tr = state.manifest.picker_tracks.find((x) => x.id === state.selectedTrackId);
      if (tr) {
        refPayload = {
          id: tr.id,
          title: tr.title,
          stream_url: tr.stream_url,
          window_start_sec: state.windowStartSec,
          window_sec: 20,
        };
      }
    }

    const payload = {
      slice_id: state.activeSliceId,
      input_mode: state.inputMode,
      prompt: document.getElementById('promptInput').value.trim(),
      bpm: Number(document.getElementById('bpmInput').value || 128),
      duration_sec: Number(document.getElementById('durationSelect').value || 45),
      reference_track: refPayload,
    };

    try {
      const res = await fetch(buildGenerateUrl(state.modalEndpoint), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + state.modalPasskey,
        },
        body: JSON.stringify(payload),
      });

      if (res.status === 401 || res.status === 403) {
        state.generating = false;
        state.modalAuthError = true;
        openModalPopover('Invalid passkey.', false);
        renderStage();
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
        state.generating = false;
        state.modalAuthError = false;
        openModalPopover(errDetail || 'Modal error (' + res.status + ').', false);
        renderStage();
        return;
      }

      const data = await res.json();
      const nextResults = {};
      if (data && Array.isArray(data.lanes)) {
        data.lanes.forEach((item) => {
          if (item && item.lane_id) {
            nextResults[item.lane_id] = item;
          }
        });
      }
      state.laneResults = nextResults;
      state.generating = false;
      updateModalStatus();
      renderStage();
    } catch (_) {
      state.generating = false;
      openModalPopover('Could not reach Modal endpoint.', false);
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
    const laneAudioEl = document.getElementById('laneAudioPlayer');

    if (laneAudioEl) {
      laneAudioEl.addEventListener('ended', () => {
        state.playingLaneId = null;
        renderStage();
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
      if (shouldRun) {
        runModalGeneration();
      }
    }

    modalSaveBtn.addEventListener('click', saveModalCredentials);
    [epInput, pkInput].forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveModalCredentials();
        }
      });
    });

    modalClearBtn.addEventListener('click', () => {
      state.modalEndpoint = '';
      state.modalPasskey = '';
      state.modalErrorText = '';
      state.modalAuthError = false;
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
      updateModalStatus();
      renderSelectedTrack();
      renderStage();
    }

    promptBtn.addEventListener('click', () => setMode('prompt_only'));
    refBtn.addEventListener('click', () => setMode('ref_track'));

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
    playBtn.addEventListener('click', () => {
      const tr = state.manifest.picker_tracks.find((x) => x.id === state.selectedTrackId);
      if (!tr) return;
      if (laneAudioEl && !laneAudioEl.paused) {
        laneAudioEl.pause();
        state.playingLaneId = null;
        renderStage();
      }
      const url = tr.preview_url || tr.stream_url;
      if (audioEl.src !== url) {
        audioEl.src = url;
      }
      if (audioEl.paused) {
        audioEl.play();
        playBtn.textContent = 'Pause';
      } else {
        audioEl.pause();
        playBtn.textContent = 'Preview';
      }
    });
    audioEl.addEventListener('ended', () => {
      playBtn.textContent = 'Preview';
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

  fetch('./manifests/studio_manifest.json')
    .then((r) => r.json())
    .then((manifest) => {
      state.manifest = manifest;
      manifest.picker_albums.forEach((a) => {
        if (a.default_enabled) state.enabledAlbums.add(a.id);
      });
      updateModalStatus();
      renderProfiles();
      renderPromptPresets();
      renderAlbumChips();
      renderTrackList();
      renderStage();
      wireControls();
    });
})();
