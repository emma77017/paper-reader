/* Paper Reader — app logic.
   Library (import / manage PDFs, IndexedDB) + Player (Web Speech TTS with
   seek slider, ±10 s, speed, ranked natural voices, sleep timer) + PDF viewer. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const synth = window.speechSynthesis;
  const WPM = 165; // spoken words per minute at rate 1 — used for the time estimates

  if (window.pdfjsLib && !window.pdfjsWorker) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  }

  /* ================= tiny utils ================= */
  function uid() {
    return (crypto.randomUUID ? crypto.randomUUID() : 'd' + Date.now() + Math.random().toString(36).slice(2));
  }
  function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    const h = Math.floor(m / 60);
    return h ? `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }
  function buzz() { if (navigator.vibrate) navigator.vibrate(8); }
  let toastTimer = null;
  function toast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms || 3500);
  }

  // Deterministic per-paper cover art: hash the title into a curated gradient.
  const COVER_HUES = [
    ['#5B6AE8', '#26308F'], ['#0E8A72', '#0A5E4E'], ['#8A5BE8', '#4A2AA6'],
    ['#C05B2E', '#8A3A16'], ['#C23A6B', '#7E1F42'], ['#2E7CC0', '#174E80'],
    ['#5E6B80', '#39424F'], ['#B08718', '#7A5A0E'],
  ];
  function coverArt(title) {
    let h = 0;
    for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) >>> 0;
    const [a, b] = COVER_HUES[h % COVER_HUES.length];
    const letter = (title.match(/[A-Za-z]/) || ['P'])[0].toUpperCase();
    return { css: `linear-gradient(150deg, ${a}, ${b})`, letter };
  }

  /* ================= sheets ================= */
  function openSheet(el) {
    document.querySelectorAll('.sheet.open').forEach((s) => s.classList.remove('open'));
    el.classList.add('open');
    $('scrim').classList.add('open');
  }
  function closeSheets() {
    document.querySelectorAll('.sheet.open').forEach((s) => s.classList.remove('open'));
    $('scrim').classList.remove('open');
  }

  /* ================= IndexedDB ================= */
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('paper-reader', 1);
        req.onupgradeneeded = () => { req.result.createObjectStore('docs', { keyPath: 'id' }); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  function tx(mode, fn) {
    return db().then((d) => new Promise((resolve, reject) => {
      const t = d.transaction('docs', mode);
      const store = t.objectStore('docs');
      const out = fn(store);
      t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : undefined);
      t.onerror = () => reject(t.error);
    }));
  }
  const dbPut = (doc) => tx('readwrite', (s) => s.put(doc));
  const dbDelete = (id) => tx('readwrite', (s) => s.delete(id));
  const dbGet = (id) => tx('readonly', (s) => s.get(id));
  const dbAll = () => tx('readonly', (s) => s.getAll());
  async function dbPatch(id, fields) {
    const doc = await dbGet(id);
    if (!doc) return;
    Object.assign(doc, fields);
    await dbPut(doc);
  }

  /* ================= settings ================= */
  const settings = (() => {
    try { return JSON.parse(localStorage.getItem('pr-settings')) || {}; } catch (e) { return {}; }
  })();
  function saveSettings() { try { localStorage.setItem('pr-settings', JSON.stringify(settings)); } catch (e) { /* full */ } }

  /* ================= voices ================= */
  let voices = [];
  function rankVoice(v) {
    let s = 0;
    if (/^en/i.test(v.lang)) s += 20;
    if (/premium|enhanced|natural|neural/i.test(v.name)) s += 12;
    if (/siri/i.test(v.name)) s += 10;
    if (/google/i.test(v.name) && /^en/i.test(v.lang)) s += 8;
    if (/ava|samantha|zoe|allison|joelle|evan|nathan|daniel|karen|moira|tessa|serena/i.test(v.name)) s += 5;
    if (v.localService) s += 2;
    if (/espeak|compact|albert|bad news|bells|boing|bubbles|cellos|jester|organ|superstar|trinoids|whisper|wobble|zarvox|fred|junior|kathy|ralph/i.test(v.name)) s -= 20;
    return s;
  }
  function refreshVoices() {
    voices = synth.getVoices().slice().sort((a, b) => rankVoice(b) - rankVoice(a));
  }
  refreshVoices();
  if (synth.onvoiceschanged !== undefined) synth.onvoiceschanged = refreshVoices;

  function currentVoice() {
    if (!voices.length) refreshVoices();
    if (settings.voiceURI) {
      const v = voices.find((v) => v.voiceURI === settings.voiceURI);
      if (v) return v;
    }
    return voices[0] || null;
  }
  // iOS only lets speech start from a user gesture; an empty utterance inside
  // the tap handler "unlocks" it for the async play that follows.
  let speechUnlocked = false;
  function unlockSpeech() {
    if (speechUnlocked) return;
    speechUnlocked = true;
    try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; synth.speak(u); } catch (e) { /* fine */ }
  }

  /* ================= state ================= */
  const state = {
    doc: null,          // current library record
    playlist: [],       // [{sec, si, text, base (sec at rate 1), cum}]
    idx: 0,
    playing: false,
    rate: settings.rate || 1,
    session: 0,
    chunkStart: 0,      // performance.now() when current chunk began
    lastSpeechEvent: 0,
    scrubbing: false,
    userScrolledAt: 0,
    saveTimer: null,
    menuDocId: null,
    sleep: { mode: 'off', until: 0, secId: null },
  };
  const RATES = [0.8, 1, 1.2, 1.5, 1.75, 2];
  let wakeLock = null;

  /* ================= library ================= */
  async function renderLibrary() {
    const docs = (await dbAll()).sort((a, b) => (b.openedAt || b.addedAt) - (a.openedAt || a.addedAt));
    const list = $('lib-list');
    const slot = $('continue-slot');
    list.innerHTML = '';
    slot.innerHTML = '';
    $('lib-empty').hidden = docs.length > 0;
    $('lib-label').hidden = true;

    // "Continue listening" hero — the most recent paper you're partway through
    const cont = docs.find((d) => (d.listenedPct || 0) > 0.5 && (d.listenedPct || 0) < 99);
    if (cont) {
      const art = coverArt(cont.title);
      const mins = Math.max(1, Math.round((cont.script.totalWords || 0) / WPM));
      const left = Math.max(1, Math.round(mins * (1 - (cont.listenedPct || 0) / 100)));
      const hero = document.createElement('div');
      hero.className = 'hero';
      hero.style.background = art.css;
      hero.innerHTML =
        `<div class="eyebrow">Continue listening</div>` +
        `<div class="hero-title"></div>` +
        `<div class="hero-foot">` +
        `<button class="hero-play" aria-label="Resume">` +
        `<svg width="24" height="24" viewBox="0 0 30 30" fill="currentColor"><path d="M10 6.5v17l14-8.5z"/></svg>` +
        `</button>` +
        `<div><div class="hero-meta">about ${left} min left · ${Math.round(cont.listenedPct)}%</div>` +
        `<div class="hero-bar"><i style="width:${Math.round(cont.listenedPct)}%"></i></div></div>` +
        `</div>`;
      hero.querySelector('.hero-title').textContent = cont.title;
      hero.addEventListener('click', () => { buzz(); unlockSpeech(); openDoc(cont.id, { autoplay: true }); });
      slot.appendChild(hero);
      $('lib-label').hidden = false;
    }

    for (const doc of docs) {
      const art = coverArt(doc.title);
      const words = doc.script.totalWords || 0;
      const mins = Math.max(1, Math.round(words / WPM));
      const pct = Math.min(100, Math.round(doc.listenedPct || 0));
      const li = document.createElement('li');
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML =
        `<div class="cover" style="background:${art.css}"><b>${art.letter}</b></div>` +
        '<div class="card-main">' +
        `<div class="card-title"></div>` +
        `<div class="card-meta">${doc.script.numPages} pages · about ${mins} min${pct ? ` · ${pct}% listened` : ''}</div>` +
        `<div class="card-bar"${pct ? '' : ' hidden'}><i style="width:${pct}%"></i></div>` +
        '</div>' +
        '<button class="card-more" aria-label="More options">' +
        '<svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor"><circle cx="9" cy="3.5" r="1.7"/><circle cx="9" cy="9" r="1.7"/><circle cx="9" cy="14.5" r="1.7"/></svg>' +
        '</button>';
      card.querySelector('.card-title').textContent = doc.title;
      card.addEventListener('click', () => { buzz(); unlockSpeech(); openDoc(doc.id); });
      card.querySelector('.card-more').addEventListener('click', (e) => {
        e.stopPropagation();
        openDocMenu(doc);
      });
      li.appendChild(card);
      list.appendChild(li);
    }
  }

  function openDocMenu(doc) {
    state.menuDocId = doc.id;
    $('doc-menu-title').textContent = doc.title;
    const mins = Math.max(1, Math.round((doc.script.totalWords || 0) / WPM));
    $('doc-menu-meta').textContent = `${doc.fileName || 'PDF'} · ${doc.script.numPages} pages · about ${mins} min`;
    openSheet($('sheet-doc'));
  }
  $('doc-rename').addEventListener('click', async () => {
    const doc = await dbGet(state.menuDocId);
    if (!doc) return;
    const name = prompt('Rename this paper', doc.title);
    closeSheets();
    if (!name || !name.trim()) return;
    await dbPatch(doc.id, { title: name.trim() });
    renderLibrary();
  });
  $('doc-delete').addEventListener('click', async () => {
    const doc = await dbGet(state.menuDocId);
    if (!doc) return;
    if (!confirm(`Delete "${doc.title}" from your library?`)) return;
    closeSheets();
    await dbDelete(doc.id);
    renderLibrary();
    toast('Deleted.');
  });

  /* ================= import ================= */
  async function importFiles(fileList) {
    const files = Array.from(fileList).filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    if (!files.length) { toast('That doesn’t look like a PDF.'); return; }
    for (const f of files) {
      const prog = document.createElement('div');
      prog.className = 'import-card';
      prog.innerHTML = `<div class="in-name"></div><div class="in-step">Opening…</div><div class="card-bar"><i style="width:4%"></i></div>`;
      prog.querySelector('.in-name').textContent = f.name;
      $('import-progress').appendChild(prog);
      const step = prog.querySelector('.in-step');
      const bar = prog.querySelector('.card-bar i');
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const keep = bytes.slice();     // pdf.js may take ownership of the buffer we hand it
        const pdf = await pdfjsLib.getDocument({ data: bytes, isEvalSupported: false }).promise;
        const script = await PaperExtract.analyzePdf(pdf, {
          onProgress: (p, n) => {
            step.textContent = `Reading layout — page ${p} of ${n}`;
            bar.style.width = `${Math.round(4 + (p / n) * 92)}%`;
          },
        });
        pdf.destroy();
        if (script.totalWords < 40) {
          toast(`"${f.name}" has almost no selectable text — it’s probably a scanned PDF, which can’t be read aloud.`, 5000);
        }
        const doc = {
          id: uid(),
          title: script.title || f.name.replace(/\.pdf$/i, ''),
          fileName: f.name,
          addedAt: Date.now(),
          openedAt: Date.now(),
          script,
          include: {},
          pos: null,
          listenedPct: 0,
          pdfBytes: keep.buffer,
        };
        await dbPut(doc);
        renderLibrary();
      } catch (err) {
        console.error(err);
        toast(`Couldn’t read "${f.name}" — ${/password/i.test(String(err)) ? 'it’s password-protected.' : 'it may not be a valid PDF.'}`, 5000);
      }
      prog.remove();
    }
  }

  /* ================= playlist & timing ================= */
  function sectionIncluded(doc, sec) {
    return doc.include && doc.include[sec.id] !== undefined ? doc.include[sec.id] : sec.included;
  }
  function buildPlaylist() {
    const doc = state.doc;
    state.playlist = [];
    let cum = 0;
    for (const sec of doc.script.sections) {
      if (!sectionIncluded(doc, sec)) continue;
      sec.sentences.forEach((text, si) => {
        const words = text.split(/\s+/).length;
        const base = Math.max(1.1, (words / WPM) * 60);
        state.playlist.push({ sec: sec.id, si, text, base, cum });
        cum += base;
      });
    }
    state.totalBase = cum;
  }
  function chunkAtBase(t) {
    const pl = state.playlist;
    let lo = 0, hi = pl.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (pl[mid].cum <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }
  function baseNow() {
    const it = state.playlist[state.idx];
    if (!it) return state.totalBase;
    let inChunk = 0;
    if (state.playing && state.chunkStart) {
      inChunk = Math.min(it.base, ((performance.now() - state.chunkStart) / 1000) * state.rate);
    }
    return it.cum + inChunk;
  }
  function sectionOf(chunk) {
    return chunk ? state.doc.script.sections.find((s) => s.id === chunk.sec) : null;
  }

  /* ================= speech engine ================= */
  function speakCurrent() {
    const my = ++state.session;
    synth.cancel();
    // small delay: cancel() + speak() in the same tick gets swallowed on iOS
    setTimeout(() => speakChunk(my), 60);
  }
  function speakChunk(my) {
    if (my !== state.session || !state.playing) return;
    if (state.idx >= state.playlist.length) { setPlaying(false); state.idx = 0; highlight(true); return; }
    const it = state.playlist[state.idx];
    const u = new SpeechSynthesisUtterance(it.text);
    const v = currentVoice();
    if (v) { u.voice = v; u.lang = v.lang; }
    u.rate = state.rate;
    state.chunkStart = performance.now();
    state.lastSpeechEvent = Date.now();
    u.onstart = () => { state.lastSpeechEvent = Date.now(); };
    u.onboundary = () => { state.lastSpeechEvent = Date.now(); };
    u.onend = () => {
      state.lastSpeechEvent = Date.now();
      if (my !== state.session || !state.playing) return;
      state.idx++;
      schedulePosSave();
      speakChunk(my);
    };
    u.onerror = (e) => {
      state.lastSpeechEvent = Date.now();
      if (my !== state.session || !state.playing) return;
      if (e.error === 'interrupted' || e.error === 'canceled') return;
      state.idx++;
      speakChunk(my);
    };
    synth.speak(u);
    highlight();
  }

  function setPlaying(on) {
    state.playing = on;
    $('ic-play').hidden = on;
    $('ic-pause').hidden = !on;
    $('btn-play').setAttribute('aria-label', on ? 'Pause' : 'Play');
    if (on) {
      state.lastSpeechEvent = Date.now();
      acquireWakeLock();
    } else {
      state.session++;
      synth.cancel();
      releaseWakeLock();
      savePos();
    }
  }
  function play() {
    if (!state.playlist.length) { toast('Nothing to read — every section is set to skip.'); return; }
    if (state.idx >= state.playlist.length) state.idx = 0;
    setPlaying(true);
    speakCurrent();
  }
  function pause() { setPlaying(false); highlight(); }

  function seekToChunk(i, keepPlaying) {
    state.idx = Math.max(0, Math.min(i, state.playlist.length - 1));
    state.chunkStart = 0;
    if (keepPlaying === undefined) keepPlaying = state.playing;
    if (keepPlaying) { state.playing = true; speakCurrent(); }
    else highlight(true);
    schedulePosSave();
  }
  function jumpSeconds(delta) {
    const target = Math.max(0, Math.min(state.totalBase - 0.5, baseNow() + delta * state.rate));
    let k = chunkAtBase(target);
    // a sentence longer than the jump would otherwise trap "forward 10s" in place
    if (delta > 0 && k <= state.idx) k = Math.min(state.idx + 1, state.playlist.length - 1);
    seekToChunk(k);
  }

  // Some engines (older iOS in particular) occasionally drop the `onend` event
  // and playback stalls. Nudge it forward when speech has clearly stopped.
  setInterval(() => {
    if (!state.playing) return;
    if (!synth.speaking && !synth.pending && Date.now() - state.lastSpeechEvent > 1500) {
      state.idx++;
      if (state.idx >= state.playlist.length) { setPlaying(false); state.idx = 0; highlight(true); return; }
      speakCurrent();
    }
  }, 900);

  async function acquireWakeLock() {
    try {
      if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    } catch (e) { /* battery saver etc. */ }
  }
  function releaseWakeLock() {
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.playing) acquireWakeLock();
    if (document.visibilityState === 'hidden') savePos();
  });

  /* ================= sleep timer ================= */
  const SLEEP_OPTIONS = [
    { key: 'off', label: 'Off' },
    { key: '15', label: 'In 15 minutes' },
    { key: '30', label: 'In 30 minutes' },
    { key: '60', label: 'In 1 hour' },
    { key: 'section', label: 'At the end of this section' },
  ];
  function setSleep(key) {
    if (key === 'off') state.sleep = { mode: 'off', until: 0, secId: null };
    else if (key === 'section') {
      const sec = sectionOf(state.playlist[state.idx]);
      state.sleep = { mode: 'section', until: 0, secId: sec ? sec.id : null };
    } else {
      state.sleep = { mode: 'timed', until: Date.now() + Number(key) * 60000, secId: null };
    }
    updateSleepLabel();
  }
  function updateSleepLabel() {
    const btn = $('btn-sleep');
    const lbl = $('sleep-label');
    if (state.sleep.mode === 'timed') {
      const left = Math.max(0, state.sleep.until - Date.now());
      lbl.textContent = `${Math.max(1, Math.ceil(left / 60000))}m`;
      btn.classList.add('on');
    } else if (state.sleep.mode === 'section') {
      lbl.textContent = 'section';
      btn.classList.add('on');
    } else {
      lbl.textContent = '';
      btn.classList.remove('on');
    }
  }
  function sleepTick() {
    if (state.sleep.mode === 'timed') {
      updateSleepLabel();
      if (Date.now() >= state.sleep.until && state.playing) {
        pause();
        setSleep('off');
        toast('Sleep timer — paused. Your place is saved.');
      }
    }
  }
  function sleepSectionCheck() {
    if (state.sleep.mode !== 'section' || !state.playing) return;
    const sec = sectionOf(state.playlist[state.idx]);
    if (sec && state.sleep.secId !== null && sec.id !== state.sleep.secId) {
      pause();
      setSleep('off');
      toast('End of section — paused. Your place is saved.');
    }
  }
  function openSleepSheet() {
    const wrap = $('sleep-options');
    wrap.innerHTML = '';
    const activeKey = state.sleep.mode === 'off' ? 'off' : state.sleep.mode === 'section' ? 'section'
      : String(Math.round((state.sleep.until - Date.now()) / 60000) <= 15 ? 15 : Math.round((state.sleep.until - Date.now()) / 60000) <= 30 ? 30 : 60);
    for (const opt of SLEEP_OPTIONS) {
      const b = document.createElement('button');
      b.className = 'opt-row';
      b.innerHTML = `<span></span><span class="v-check">${opt.key === activeKey ? '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10.5 8 15 16.5 5.5"/></svg>' : ''}</span>`;
      b.querySelector('span').textContent = opt.label;
      b.addEventListener('click', () => { setSleep(opt.key); closeSheets(); buzz(); });
      wrap.appendChild(b);
    }
    openSheet($('sheet-sleep'));
  }

  /* ================= position persistence ================= */
  function schedulePosSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(savePos, 2000);
  }
  function savePos() {
    if (!state.doc) return Promise.resolve();
    const it = state.playlist[state.idx];
    const pct = state.totalBase ? (baseNow() / state.totalBase) * 100 : 0;
    return dbPatch(state.doc.id, { pos: it ? { sec: it.sec, si: it.si } : null, listenedPct: pct }).catch(() => {});
  }

  /* ================= player UI ================= */
  function openDoc(id, opts) {
    dbGet(id).then((doc) => {
      if (!doc) return;
      state.doc = doc;
      state.rate = settings.rate || 1;
      dbPatch(id, { openedAt: Date.now() });
      buildPlaylist();
      state.idx = 0;
      if (doc.pos) {
        const i = state.playlist.findIndex((c) => c.sec === doc.pos.sec && c.si === doc.pos.si);
        if (i >= 0) state.idx = i;
      }
      $('p-title').textContent = doc.title;
      $('btn-rate').textContent = fmtRate(state.rate);
      setSleep('off');
      renderTranscript();
      updateSub();
      highlight(true);
      $('library').hidden = true;
      const player = $('player');
      player.hidden = false;
      player.classList.remove('anim'); void player.offsetWidth; player.classList.add('anim');
      window.scrollTo(0, 0);
      if (!settings.sawPlayerTips) {
        settings.sawPlayerTips = true;
        saveSettings();
        toast('Tip: tap any sentence to jump there. Skipped sections can be turned back on from the ☰ menu.', 6000);
      }
      if (opts && opts.autoplay) play();
    });
  }
  async function closePlayer() {
    pause();
    await savePos();
    state.doc = null;
    setSleep('off');
    $('player').hidden = true;
    const lib = $('library');
    lib.hidden = false;
    lib.classList.remove('anim'); void lib.offsetWidth; lib.classList.add('anim');
    renderLibrary();
  }
  function fmtRate(r) { return (r % 1 ? r.toFixed(2).replace(/0$/, '') : r) + '×'; }

  function updateSub() {
    const skipped = state.doc.script.sections.filter((s) => !sectionIncluded(state.doc, s));
    const mins = Math.max(1, Math.round(state.totalBase / 60 / state.rate));
    $('p-sub').textContent = `${mins} min at ${fmtRate(state.rate)}${skipped.length ? ` · ${skipped.length} section${skipped.length > 1 ? 's' : ''} skipped` : ''}`;
    $('t-total').textContent = fmtTime(state.totalBase / state.rate);
  }

  function renderTranscript() {
    const doc = state.doc;
    const wrap = $('transcript');
    wrap.innerHTML = '';
    for (const sec of doc.script.sections) {
      const on = sectionIncluded(doc, sec);
      const el = document.createElement('section');
      el.className = 'tsec' + (on ? '' : ' off');
      el.dataset.sec = sec.id;
      const h = document.createElement('h3');
      const label = document.createElement('span');
      label.className = 'h-label';
      label.textContent = sec.heading;
      h.appendChild(label);
      if (!on) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = `skipped · ${sec.reason || 'off'}`;
        h.appendChild(badge);
      }
      const tog = document.createElement('button');
      tog.className = 'h-toggle';
      tog.textContent = on ? 'Skip' : 'Read this';
      tog.addEventListener('click', () => toggleSection(sec.id));
      h.appendChild(tog);
      el.appendChild(h);

      const p = document.createElement('p');
      p.className = 'prose';
      sec.sentences.forEach((text, si) => {
        const span = document.createElement('span');
        span.className = 'sent';
        span.dataset.key = sec.id + ':' + si;
        span.textContent = text + ' ';
        span.addEventListener('click', () => {
          unlockSpeech();
          const i = state.playlist.findIndex((c) => c.sec === sec.id && c.si === si);
          if (i >= 0) seekToChunk(i, state.playing || undefined);
        });
        p.appendChild(span);
      });
      el.appendChild(p);
      wrap.appendChild(el);
    }
  }

  function toggleSection(secId) {
    const doc = state.doc;
    const sec = doc.script.sections.find((s) => s.id === secId);
    const cur = sectionIncluded(doc, sec);
    doc.include[secId] = !cur;
    dbPatch(doc.id, { include: doc.include });
    const anchor = state.playlist[state.idx];
    const wasPlaying = state.playing;
    if (wasPlaying) pause();
    buildPlaylist();
    let i = anchor ? state.playlist.findIndex((c) => c.sec === anchor.sec && c.si === anchor.si) : 0;
    if (i < 0) i = anchor ? state.playlist.findIndex((c) => c.sec > anchor.sec) : 0;
    state.idx = Math.max(0, i);
    renderTranscript();
    updateSub();
    highlight(true);
    if (wasPlaying) play();
  }

  let lastSpanKey = null;
  function highlight(scroll) {
    const it = state.playlist[state.idx];
    const key = it ? it.sec + ':' + it.si : null;
    if (lastSpanKey !== key) {
      document.querySelectorAll('.sent.current').forEach((el) => el.classList.remove('current'));
      lastSpanKey = key;
      sleepSectionCheck();
    }
    if (key) {
      const span = document.querySelector(`.sent[data-key="${key}"]`);
      if (span && !span.classList.contains('current')) {
        span.classList.add('current');
        const userBusy = Date.now() - state.userScrolledAt < 4000;
        if ((scroll || !userBusy) && !state.scrubbing) {
          span.scrollIntoView({ block: 'center', behavior: scroll ? 'auto' : 'smooth' });
        }
      }
    }
    updateDockSection();
    updateScrub();
  }
  function updateDockSection() {
    if (state.scrubbing) return;
    const sec = sectionOf(state.playlist[state.idx]);
    const el = $('dock-section');
    el.classList.remove('scrub-preview');
    el.textContent = sec ? sec.heading : '';
  }

  /* ================= scrubber ================= */
  function updateScrub() {
    if (state.scrubbing) return;
    const pos = baseNow();
    const pct = state.totalBase ? (pos / state.totalBase) * 100 : 0;
    const scrub = $('scrub');
    scrub.value = String(Math.round(pct * 10));
    scrub.style.setProperty('--pct', pct + '%');
    $('t-cur').textContent = fmtTime(pos / state.rate);
  }
  setInterval(() => {
    if (state.playing && !state.scrubbing) updateScrub();
    sleepTick();
  }, 1000);

  function scrubTargetBase() {
    return (Number($('scrub').value) / 1000) * state.totalBase;
  }
  $('scrub').addEventListener('input', () => {
    state.scrubbing = true;
    const t = scrubTargetBase();
    const i = chunkAtBase(t);
    const sec = sectionOf(state.playlist[i]);
    const el = $('dock-section');
    el.classList.add('scrub-preview');
    el.textContent = '';
    el.appendChild(document.createTextNode((sec ? sec.heading : '') + '  '));
    const time = document.createElement('span');
    time.textContent = fmtTime(t / state.rate);
    el.appendChild(time);
    $('scrub').style.setProperty('--pct', (Number($('scrub').value) / 10) + '%');
    $('t-cur').textContent = fmtTime(t / state.rate);
  });
  ['change', 'pointerup', 'touchend'].forEach((ev) =>
    $('scrub').addEventListener(ev, () => {
      if (!state.scrubbing) return;
      const t = scrubTargetBase();
      state.scrubbing = false;
      seekToChunk(chunkAtBase(t));
      updateDockSection();
    })
  );

  /* ================= chapters sheet ================= */
  function openChaptersSheet() {
    const doc = state.doc;
    const list = $('chapter-list');
    list.innerHTML = '';
    const curSec = sectionOf(state.playlist[state.idx]);
    for (const sec of doc.script.sections) {
      const on = sectionIncluded(doc, sec);
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'ch-row' + (on ? '' : ' off') + (curSec && curSec.id === sec.id ? ' now' : '');
      const jump = document.createElement('button');
      jump.className = 'ch-jump';
      const mins = Math.max(1, Math.round(sec.words / WPM));
      jump.innerHTML = `<span class="ch-name"></span><span class="ch-meta">${on ? `${mins} min` : `skipped · ${sec.reason || 'off'}`}</span>`;
      jump.querySelector('.ch-name').textContent = sec.heading;
      jump.addEventListener('click', () => {
        unlockSpeech();
        if (!on) { toast('This section is set to skip — flip the switch to read it.'); return; }
        const i = state.playlist.findIndex((c) => c.sec === sec.id);
        if (i >= 0) { seekToChunk(i); closeSheets(); buzz(); }
      });
      const sw = document.createElement('button');
      sw.className = 'switch' + (on ? ' on' : '');
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', String(on));
      sw.setAttribute('aria-label', `Read ${sec.heading}`);
      sw.addEventListener('click', () => {
        toggleSection(sec.id);
        buzz();
        openChaptersSheet(); // re-render with fresh state, sheet stays open
      });
      row.appendChild(jump);
      row.appendChild(sw);
      li.appendChild(row);
      list.appendChild(li);
    }
    openSheet($('sheet-chapters'));
  }

  /* ================= voice sheet ================= */
  function openVoiceSheet() {
    refreshVoices();
    const list = $('voice-list');
    list.innerHTML = '';
    const cur = currentVoice();
    const en = voices.filter((v) => /^en/i.test(v.lang));
    const rest = voices.filter((v) => !/^en/i.test(v.lang));
    const shown = en.concat(rest.slice(0, 25));
    if (!shown.length) {
      list.innerHTML = '<li style="padding:14px 2px;color:var(--muted);font-size:14px">No voices found. On iPhone, voices appear after you open this page in Safari.</li>';
    }
    shown.forEach((v, rank) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      const isCur = cur && v.voiceURI === cur.voiceURI;
      btn.innerHTML =
        `<span class="v-check">${isCur ? '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10.5 8 15 16.5 5.5"/></svg>' : ''}</span>` +
        `<span class="v-name"></span>` +
        (rank === 0 ? '<span class="v-tag">Most natural</span>' : '');
      btn.querySelector('.v-name').textContent = v.name.replace(/\s*\(.*?\)\s*$/, '') + '  ·  ' + v.lang;
      btn.addEventListener('click', () => {
        settings.voiceURI = v.voiceURI;
        saveSettings();
        closeSheets();
        buzz();
        const wasPlaying = state.playing;
        if (wasPlaying) { pause(); play(); }
        else {
          const u = new SpeechSynthesisUtterance('This is how I sound.');
          u.voice = v; u.rate = state.rate;
          synth.cancel(); synth.speak(u);
        }
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
    openSheet($('sheet-voice'));
  }

  /* ================= PDF page viewer ================= */
  let viewerPdf = null;
  async function openPdfViewer() {
    const doc = state.doc;
    if (!doc || !doc.pdfBytes) return;
    $('pdf-title').textContent = doc.fileName || 'PDF';
    $('sheet-pdf').hidden = false;
    const holder = $('pdf-pages');
    holder.innerHTML = '';
    try {
      viewerPdf = await pdfjsLib.getDocument({ data: doc.pdfBytes.slice(0), isEvalSupported: false }).promise;
      const first = await viewerPdf.getPage(1);
      const vp1 = first.getViewport({ scale: 1 });
      const ratio = vp1.height / vp1.width;
      const frames = [];
      for (let p = 1; p <= viewerPdf.numPages; p++) {
        const frame = document.createElement('div');
        frame.className = 'pg';
        frame.dataset.page = String(p);
        frame.style.aspectRatio = `1 / ${ratio.toFixed(4)}`;
        holder.appendChild(frame);
        frames.push(frame);
      }
      const io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const frame = entry.target;
          io.unobserve(frame);
          renderPdfPage(Number(frame.dataset.page), frame);
        }
      }, { root: holder, rootMargin: '600px 0px' });
      frames.forEach((f) => io.observe(f));
    } catch (e) {
      toast('Couldn’t render the PDF pages.');
    }
  }
  async function renderPdfPage(p, frame) {
    if (!viewerPdf) return;
    try {
      const page = await viewerPdf.getPage(p);
      const width = Math.min(frame.clientWidth || 360, 680);
      const scale = (width / page.getViewport({ scale: 1 }).width) * Math.min(window.devicePixelRatio || 1, 2);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = vp.width; canvas.height = vp.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      frame.style.aspectRatio = '';
      frame.replaceChildren(canvas);
    } catch (e) { /* keep placeholder */ }
  }
  function closePdfViewer() {
    $('sheet-pdf').hidden = true;
    $('pdf-pages').innerHTML = '';
    if (viewerPdf) { viewerPdf.destroy(); viewerPdf = null; }
  }

  /* ================= install hint ================= */
  function maybeShowInstallHint() {
    if (settings.installHintDismissed) return;
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    if (standalone) return;
    if (location.hostname.endsWith('claude.ai')) return; // hosted page, not installable from here
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const isAndroid = /android/i.test(navigator.userAgent);
    if (!isIOS && !isAndroid) return;
    $('install-hint-text').innerHTML = isIOS
      ? 'Make it an app: tap <strong>Share</strong> <svg width="13" height="13" viewBox="0 0 16 16" style="display:inline;vertical-align:-1px" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5v9M4.8 4.2 8 1l3.2 3.2"/><path d="M3 7.5v6h10v-6"/></svg> then <strong>Add to Home Screen</strong> — it gets its own icon and opens full-screen.'
      : 'Make it an app: open the browser menu and tap <strong>Add to Home screen</strong> — it gets its own icon and opens full-screen.';
    $('install-hint').hidden = false;
  }
  $('install-dismiss').addEventListener('click', () => {
    settings.installHintDismissed = true;
    saveSettings();
    $('install-hint').hidden = true;
  });

  /* ================= wire up ================= */
  $('btn-import').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });

  document.addEventListener('dragover', (e) => { e.preventDefault(); if (!$('library').hidden) $('drop-zone').hidden = false; });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop-zone').hidden = true; });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    $('drop-zone').hidden = true;
    if (e.dataTransfer && e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
  });

  $('btn-back').addEventListener('click', closePlayer);
  $('btn-play').addEventListener('click', () => { buzz(); unlockSpeech(); state.playing ? pause() : play(); });
  $('btn-rw').addEventListener('click', () => { buzz(); jumpSeconds(-10); });
  $('btn-ff').addEventListener('click', () => { buzz(); jumpSeconds(10); });
  $('btn-rate').addEventListener('click', () => {
    buzz();
    const i = RATES.indexOf(state.rate);
    state.rate = RATES[(i + 1) % RATES.length];
    settings.rate = state.rate;
    saveSettings();
    $('btn-rate').textContent = fmtRate(state.rate);
    updateSub();
    updateScrub();
    if (state.playing) speakCurrent(); // restart current sentence at the new speed
  });
  $('btn-voice').addEventListener('click', openVoiceSheet);
  $('btn-chapters').addEventListener('click', openChaptersSheet);
  $('btn-sleep').addEventListener('click', openSleepSheet);
  $('scrim').addEventListener('click', closeSheets);
  $('btn-pdf').addEventListener('click', openPdfViewer);
  $('btn-pdf-close').addEventListener('click', closePdfViewer);

  $('transcript').addEventListener('scroll', () => { state.userScrolledAt = Date.now(); }, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeSheets(); return; }
    if ($('player').hidden || e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); state.playing ? pause() : play(); }
    if (e.code === 'ArrowLeft') jumpSeconds(-10);
    if (e.code === 'ArrowRight') jumpSeconds(10);
  });

  window.addEventListener('pagehide', () => { synth.cancel(); savePos(); });

  // Service worker — only meaningful when served over http(s), not inside the artifact
  if ('serviceWorker' in navigator && location.protocol !== 'file:' && !location.hostname.endsWith('claude.ai')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  window.__pr = { state }; // debug/testing hook

  maybeShowInstallHint();
  renderLibrary();
})();
