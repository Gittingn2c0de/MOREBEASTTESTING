/**
 * Right-side collapsible Thought Log & Prompt Inspector panel (~360 px wide).
 * Plain DOM matching the existing island slate-glass HUD styling.
 */

import { SUPPORTED_SPEECH_LANGUAGES } from '../voice/speechInput.js';

const BADGES = ['ALL', 'USER', 'WORLD', 'PERCEPT', 'MODEL', 'ACTION', 'RULE', 'NEURAL'];

export function createThoughtLogPanel(rootEl, {
  onSubmitUtterance = null,
  onProviderChange = null,
  onDirectorToggle = null,
  onMicDown = null,
  onMicUp = null,
  onMicClick = null,
  onLanguageChange = null,
  onContinuousChange = null,
  getInspectorState = null,
} = {}) {
  if (!rootEl) {
    return {
      addEntry: () => {},
      setProviderMode: () => {},
      setGeminiAvailable: () => {},
      setNeuralStatus: () => {},
      setSpeechState: () => {},
      setInterimText: () => {},
      showCloudNotice: () => {},
      setDirectorEnabled: () => {},
      setSpeechLanguage: () => {},
      setContinuousMode: () => {},
      updateInspector: () => {},
      getEntries: () => [],
      dispose: () => {},
    };
  }

  let collapsed = false;
  let activeTab = 'log'; // 'log' | 'inspector'
  let activeFilter = 'ALL';
  let autoScroll = true;
  let entries = [];
  let seq = 0;

  rootEl.innerHTML = '';

  // Toggle tab / reopen pill when collapsed
  const header = document.createElement('div');
  header.className = 'tl-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'tl-title-wrap';
  const titleEl = document.createElement('span');
  titleEl.className = 'tl-title';
  titleEl.textContent = 'Cortex';
  const neuralStatus = document.createElement('span');
  neuralStatus.className = 'tl-neural-status';
  neuralStatus.textContent = 'NEURAL: connecting...';
  neuralStatus.title = 'Live LIF brain worker status';
  titleWrap.append(titleEl, neuralStatus);

  const headerControls = document.createElement('div');
  headerControls.className = 'tl-header-controls';

  const providerSelect = document.createElement('select');
  providerSelect.className = 'tl-select';
  providerSelect.setAttribute('aria-label', 'Cortex provider');
  const optMock = document.createElement('option');
  optMock.value = 'mock';
  optMock.textContent = 'Mock';
  const optGemini = document.createElement('option');
  optGemini.value = 'gemini';
  optGemini.textContent = 'Gemini';
  providerSelect.append(optMock, optGemini);

  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'tl-mini-btn';
  collapseBtn.textContent = 'Hide';
  collapseBtn.setAttribute('aria-expanded', 'true');

  headerControls.append(providerSelect, collapseBtn);
  header.append(titleWrap, headerControls);
  rootEl.appendChild(header);

  // Body container (hidden when collapsed)
  const body = document.createElement('div');
  body.className = 'tl-body';
  rootEl.appendChild(body);

  // Tabs row
  const tabRow = document.createElement('div');
  tabRow.className = 'tl-tabs';
  const tabLogBtn = document.createElement('button');
  tabLogBtn.type = 'button';
  tabLogBtn.className = 'tl-tab tl-tab-active';
  tabLogBtn.textContent = 'Thought Log';

  const tabInspBtn = document.createElement('button');
  tabInspBtn.type = 'button';
  tabInspBtn.className = 'tl-tab';
  tabInspBtn.textContent = 'Prompt Inspector';
  tabRow.append(tabLogBtn, tabInspBtn);
  body.appendChild(tabRow);

  // Log view
  const logView = document.createElement('div');
  logView.className = 'tl-view';
  body.appendChild(logView);

  const filterRow = document.createElement('div');
  filterRow.className = 'tl-filters';
  const filterBtns = new Map();
  for (const badge of BADGES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `tl-chip${badge === 'ALL' ? ' tl-chip-active' : ''}`;
    b.textContent = badge;
    b.dataset.badge = badge;
    b.addEventListener('click', () => {
      activeFilter = badge;
      for (const [k, btn] of filterBtns) {
        btn.classList.toggle('tl-chip-active', k === activeFilter);
      }
      renderEntries();
    });
    filterBtns.set(badge, b);
    filterRow.appendChild(b);
  }
  logView.appendChild(filterRow);

  const toolbarRow = document.createElement('div');
  toolbarRow.className = 'tl-toolbar';
  const resumeBtn = document.createElement('button');
  resumeBtn.type = 'button';
  resumeBtn.className = 'tl-mini-btn';
  resumeBtn.textContent = 'Auto-scroll: ON';
  resumeBtn.addEventListener('click', () => {
    autoScroll = true;
    resumeBtn.textContent = 'Auto-scroll: ON';
    listEl.scrollTop = listEl.scrollHeight;
  });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'tl-mini-btn';
  clearBtn.textContent = 'Clear';
  clearBtn.addEventListener('click', () => {
    entries = [];
    renderEntries();
  });

  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'tl-mini-btn';
  exportBtn.textContent = 'Export JSON';
  exportBtn.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `thought-log-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 500);
  });

  toolbarRow.append(resumeBtn, clearBtn, exportBtn);
  logView.appendChild(toolbarRow);

  const listEl = document.createElement('div');
  listEl.className = 'tl-list';
  listEl.addEventListener('scroll', () => {
    const distBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight;
    if (distBottom > 18) {
      if (autoScroll) {
        autoScroll = false;
        resumeBtn.textContent = 'Jump to latest';
      }
    } else if (!autoScroll) {
      autoScroll = true;
      resumeBtn.textContent = 'Auto-scroll: ON';
    }
  });
  logView.appendChild(listEl);

  // Compact V1 Overseer bar (mic state, interim text, PTT/continuous, language, Director toggle)
  const overseerBar = document.createElement('div');
  overseerBar.className = 'tl-overseer-bar';

  const statusLine = document.createElement('div');
  statusLine.className = 'tl-overseer-status';
  const micStateBadge = document.createElement('span');
  micStateBadge.id = 'overseer-mic-state';
  micStateBadge.className = 'tl-mic-state';
  micStateBadge.dataset.state = 'idle';
  micStateBadge.textContent = 'idle';
  const interimSpan = document.createElement('span');
  interimSpan.id = 'overseer-interim';
  interimSpan.className = 'tl-interim-text';
  interimSpan.textContent = 'Hold Mic / V to speak, or type below';
  statusLine.append(micStateBadge, interimSpan);

  const cloudNoticeEl = document.createElement('div');
  cloudNoticeEl.id = 'overseer-cloud-notice';
  cloudNoticeEl.className = 'tl-cloud-notice';
  cloudNoticeEl.hidden = true;
  cloudNoticeEl.textContent = 'Browser speech recognition may send audio to a cloud service.';

  const ovControls = document.createElement('div');
  ovControls.className = 'tl-overseer-controls';

  const micBtn = document.createElement('button');
  micBtn.type = 'button';
  micBtn.id = 'overseer-mic-btn';
  micBtn.className = 'tl-mini-btn tl-mic-btn';
  micBtn.textContent = 'Mic (V)';
  micBtn.title = 'Hold to speak (or hold V key). Switch Cont. for hands-free toggle. Browser speech recognition may send audio to a cloud service.';

  const contLabel = document.createElement('label');
  contLabel.className = 'tl-check-label';
  contLabel.title = 'Continuous listening mode (default: hold Mic or V key for push-to-talk)';
  const contCb = document.createElement('input');
  contCb.type = 'checkbox';
  contCb.id = 'overseer-continuous-cb';
  const contTxt = document.createElement('span');
  contTxt.textContent = 'Cont.';
  contLabel.append(contCb, contTxt);

  const langSelect = document.createElement('select');
  langSelect.id = 'overseer-lang-select';
  langSelect.className = 'tl-select tl-lang-select';
  langSelect.setAttribute('aria-label', 'Speech language');
  langSelect.title = 'Speech recognition language (default: English US)';
  for (const lang of SUPPORTED_SPEECH_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    langSelect.appendChild(opt);
  }

  const directorBtn = document.createElement('button');
  directorBtn.type = 'button';
  directorBtn.id = 'overseer-director-toggle';
  directorBtn.className = 'tl-mini-btn tl-director-btn';
  directorBtn.setAttribute('aria-pressed', 'true');
  directorBtn.textContent = 'Director: ON';
  directorBtn.title = 'Director ON: routes utterances to world events + creature message. OFF: sends typed text straight to creature with no world changes.';

  ovControls.append(micBtn, contLabel, langSelect, directorBtn);
  overseerBar.append(statusLine, cloudNoticeEl, ovControls);
  logView.appendChild(overseerBar);

  let isContinuous = false;
  let directorEnabled = true;

  micBtn.addEventListener('pointerdown', (e) => {
    if (isContinuous) return;
    e.preventDefault();
    if (typeof onMicDown === 'function') onMicDown();
  });
  const endHold = () => {
    if (isContinuous) return;
    if (typeof onMicUp === 'function') onMicUp();
  };
  micBtn.addEventListener('pointerup', endHold);
  micBtn.addEventListener('pointercancel', endHold);
  micBtn.addEventListener('pointerleave', endHold);
  micBtn.addEventListener('click', () => {
    if (!isContinuous) return;
    if (typeof onMicClick === 'function') onMicClick();
  });

  contCb.addEventListener('change', () => {
    isContinuous = contCb.checked;
    if (typeof onContinuousChange === 'function') onContinuousChange(isContinuous);
  });

  langSelect.addEventListener('change', () => {
    if (typeof onLanguageChange === 'function') onLanguageChange(langSelect.value);
  });

  directorBtn.addEventListener('click', () => {
    directorEnabled = !directorEnabled;
    setDirectorEnabled(directorEnabled);
    if (typeof onDirectorToggle === 'function') onDirectorToggle(directorEnabled);
  });

  // Utterance input form at bottom (always present)
  const inputForm = document.createElement('form');
  inputForm.className = 'tl-input-row';
  const textInput = document.createElement('input');
  textInput.type = 'text';
  textInput.id = 'overseer-input';
  textInput.className = 'tl-input';
  textInput.placeholder = 'Speak or type (e.g. piano drops near you, go to the highest hill)...';
  textInput.title = 'Typed overseer fallback (Enter to submit). Works offline or without mic.';
  textInput.maxLength = 240;

  const sendBtn = document.createElement('button');
  sendBtn.type = 'submit';
  sendBtn.id = 'overseer-send';
  sendBtn.className = 'tl-send-btn';
  sendBtn.textContent = 'Send';

  inputForm.append(textInput, sendBtn);
  inputForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = textInput.value.trim();
    if (!val) return;
    textInput.value = '';
    if (typeof onSubmitUtterance === 'function') {
      onSubmitUtterance(val, { source: 'typed' });
    }
  });
  logView.appendChild(inputForm);

  // Prompt Inspector view
  const inspView = document.createElement('div');
  inspView.className = 'tl-view tl-inspector';
  inspView.hidden = true;
  body.appendChild(inspView);

  const inspSummary = document.createElement('div');
  inspSummary.className = 'tl-insp-summary';
  const inspReqLabel = document.createElement('div');
  inspReqLabel.className = 'tl-insp-heading';
  inspReqLabel.textContent = 'Last Request JSON';
  const inspReqPre = document.createElement('pre');
  inspReqPre.className = 'tl-pre';
  const inspResLabel = document.createElement('div');
  inspResLabel.className = 'tl-insp-heading';
  inspResLabel.textContent = 'Last Response JSON';
  const inspResPre = document.createElement('pre');
  inspResPre.className = 'tl-pre';
  inspView.append(inspSummary, inspReqLabel, inspReqPre, inspResLabel, inspResPre);

  function setActiveTab(tab) {
    activeTab = tab;
    tabLogBtn.classList.toggle('tl-tab-active', tab === 'log');
    tabInspBtn.classList.toggle('tl-tab-active', tab === 'inspector');
    logView.hidden = tab !== 'log';
    inspView.hidden = tab !== 'inspector';
    if (tab === 'inspector') updateInspector();
  }

  tabLogBtn.addEventListener('click', () => setActiveTab('log'));
  tabInspBtn.addEventListener('click', () => setActiveTab('inspector'));

  collapseBtn.addEventListener('click', () => {
    collapsed = !collapsed;
    body.hidden = collapsed;
    rootEl.classList.toggle('tl-collapsed', collapsed);
    collapseBtn.textContent = collapsed ? 'Log' : 'Hide';
    collapseBtn.setAttribute('aria-expanded', String(!collapsed));
  });

  providerSelect.addEventListener('change', () => {
    if (typeof onProviderChange === 'function') {
      onProviderChange(providerSelect.value);
    }
    updateInspector();
  });

  function renderEntryEl(entry) {
    const row = document.createElement('div');
    row.className = `tl-entry tl-badge-${entry.badge.toLowerCase()}`;
    if (entry.badge === 'MODEL') {
      row.title = 'model-generated narration of the plan, not a network readout';
    }

    const meta = document.createElement('div');
    meta.className = 'tl-entry-meta';

    const badge = document.createElement('span');
    badge.className = `tl-badge tl-b-${entry.badge.toLowerCase()}`;
    badge.textContent = entry.badge;
    if (entry.badge === 'MODEL') {
      badge.title = 'model-generated narration of the plan, not a network readout';
    }

    const time = document.createElement('span');
    time.className = 'tl-time';
    time.textContent = entry.tsShort;

    meta.append(badge, time);

    const msg = document.createElement('div');
    msg.className = 'tl-entry-text';
    msg.textContent = entry.text;

    row.append(meta, msg);
    return row;
  }

  function renderEntries() {
    listEl.innerHTML = '';
    const filtered = activeFilter === 'ALL' ? entries : entries.filter((e) => e.badge === activeFilter);
    const frag = document.createDocumentFragment();
    for (const e of filtered) {
      frag.appendChild(renderEntryEl(e));
    }
    listEl.appendChild(frag);
    if (autoScroll) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }

  function addEntry({ ts, badge = 'RULE', text = '', detail = null }) {
    seq++;
    const date = ts ? new Date(ts) : new Date();
    const tsShort = date.toTimeString().slice(0, 8);
    const item = {
      id: seq,
      ts: date.toISOString(),
      tsShort,
      badge: String(badge).toUpperCase(),
      text: String(text),
      detail,
    };
    entries.push(item);
    if (entries.length > 250) {
      entries.shift();
      renderEntries();
      return item;
    }
    if (activeFilter === 'ALL' || activeFilter === item.badge) {
      listEl.appendChild(renderEntryEl(item));
      if (autoScroll) {
        listEl.scrollTop = listEl.scrollHeight;
      }
    }
    return item;
  }

  let geminiAvailable = false;
  function setGeminiAvailable(avail) {
    geminiAvailable = Boolean(avail);
    optGemini.textContent = geminiAvailable ? 'Gemini (live)' : 'Gemini (no key -> fallback)';
  }

  function setProviderMode(mode) {
    providerSelect.value = mode === 'gemini' ? 'gemini' : 'mock';
  }

  function updateInspector() {
    if (typeof getInspectorState !== 'function') return;
    const st = getInspectorState();
    if (!st) return;
    const c = st.counters || {};
    const tok = st.usage
      ? `${st.usage.promptTokenCount ?? 0} in / ${st.usage.candidatesTokenCount ?? 0} out`
      : 'n/a';
    inspSummary.innerHTML = `
      <div><strong>Provider:</strong> ${st.provider} (server key: ${geminiAvailable ? 'configured' : 'not configured'})</div>
      <div><strong>Latency:</strong> ${st.latencyMs ?? 0} ms | <strong>Tokens:</strong> ${tok}</div>
      <div><strong>Calls:</strong> ${c.totalCalls ?? 0}/${c.sessionCap ?? 120} (accept: ${c.acceptedCount ?? 0}, refuse: ${c.refusedCount ?? 0}, fallback: ${c.fallbackCount ?? 0})</div>
      ${st.error ? `<div class="tl-insp-err">Last error: ${st.error}</div>` : ''}
      ${st.warnings?.length ? `<div class="tl-insp-warn">Warnings: ${st.warnings.join('; ')}</div>` : ''}
    `;
    inspReqPre.textContent = st.lastRequest ? JSON.stringify(st.lastRequest, null, 2) : '(none yet)';
    inspResPre.textContent = st.lastResponse ? JSON.stringify(st.lastResponse, null, 2) : '(none yet)';
  }

  function setNeuralStatus({ connected = false, source = 'synthetic', shuffled = false, mode = 'neural' } = {}) {
    if (!connected) {
      neuralStatus.textContent = 'NEURAL: offline';
      neuralStatus.dataset.state = 'offline';
      return;
    }
    const base = source === 'banc-reduced' ? 'BANC v888 reduced' : 'SYNTHETIC BRAIN';
    const shuf = shuffled ? ' · SHUFFLED' : '';
    const modeTag = mode !== 'neural' ? ` (${mode})` : '';
    neuralStatus.textContent = `${base}${shuf}${modeTag}`;
    neuralStatus.dataset.state = shuffled ? 'shuffled' : mode === 'neural' ? 'active' : 'standby';
  }

  let noticeTimer = 0;
  function setSpeechState(nextState, info = {}) {
    const st = ['idle', 'listening', 'processing', 'error'].includes(nextState) ? nextState : 'idle';
    micStateBadge.dataset.state = st;
    micStateBadge.textContent = st;
    micBtn.classList.toggle('tl-mic-active', st === 'listening');
    if (st === 'error' && info?.detail) {
      interimSpan.textContent = info.detail;
      interimSpan.classList.add('tl-interim-err');
    } else if (st === 'listening') {
      interimSpan.classList.remove('tl-interim-err');
      if (!interimSpan.dataset.hasLive) {
        interimSpan.textContent = 'Listening...';
      }
    } else if (st === 'processing') {
      interimSpan.classList.remove('tl-interim-err');
      interimSpan.textContent = 'Transcribing audio...';
    } else {
      interimSpan.classList.remove('tl-interim-err');
      delete interimSpan.dataset.hasLive;
      interimSpan.textContent = 'Hold Mic / V to speak, or type below';
    }
  }

  function setInterimText(txt) {
    const clean = String(txt || '').trim();
    if (clean) {
      interimSpan.dataset.hasLive = '1';
      interimSpan.classList.remove('tl-interim-err');
      interimSpan.textContent = clean;
    } else {
      delete interimSpan.dataset.hasLive;
      if (micStateBadge.dataset.state === 'listening') {
        interimSpan.textContent = 'Listening...';
      } else if (micStateBadge.dataset.state === 'idle') {
        interimSpan.textContent = 'Hold Mic / V to speak, or type below';
      }
    }
  }

  function showCloudNotice(msg) {
    if (msg) cloudNoticeEl.textContent = msg;
    cloudNoticeEl.hidden = false;
    window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => {
      cloudNoticeEl.hidden = true;
    }, 6500);
  }

  function setDirectorEnabled(flag) {
    directorEnabled = Boolean(flag);
    directorBtn.setAttribute('aria-pressed', String(directorEnabled));
    directorBtn.textContent = directorEnabled ? 'Director: ON' : 'Director: OFF';
  }

  function setSpeechLanguage(lang) {
    if (lang) langSelect.value = lang;
  }

  function setContinuousMode(flag) {
    isContinuous = Boolean(flag);
    contCb.checked = isContinuous;
  }

  return {
    addEntry,
    setProviderMode,
    setGeminiAvailable,
    setNeuralStatus,
    setSpeechState,
    setInterimText,
    showCloudNotice,
    setDirectorEnabled,
    setSpeechLanguage,
    setContinuousMode,
    setActiveTab,
    updateInspector,
    getEntries: () => entries.slice(),
    dispose: () => {
      window.clearTimeout(noticeTimer);
      rootEl.innerHTML = '';
    },
  };
}
