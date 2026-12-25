// Automatic subtitles: Turkish speech → timed Turkish lines → English and,
// if chosen, other languages. Runs on the visitor's device (Whisper or seda for
// the speech; Chrome's translator, Firefox's offline model, small opus-mt models
// or NLLB for the translation) or, with the visitor's own API key, through
// OpenAI, Groq or Qwen.
import { RATE, splitAtQuiet, speechPieces, encodeWav, tidySegments, toSrt, decodeAudio } from './audio-utils.js';
import { sedaTranscribe, isPhone } from './seda-pool.js';
import { LANGUAGES, getLanguage, languageName } from './languages.js';

const $ = (id) => document.getElementById(id);
const API_KEY = 'trlearn.api';
const LANGS_KEY = 'trlearn.autolangs';
const ENGINE_KEY = 'trlearn.mtengine';
const FORMAT_KEY = 'trlearn.autoformat';

const PROVIDERS = {
  openai: {
    name: 'OpenAI', base: 'https://api.openai.com/v1', asr: 'whisper-1', chat: 'gpt-4o-mini', kind: 'whisper',
  },
  groq: {
    name: 'Groq', base: 'https://api.groq.com/openai/v1', asr: 'whisper-large-v3', chat: 'llama-3.3-70b-versatile', kind: 'whisper',
  },
  qwen: {
    name: 'Qwen (Alibaba Model Studio)', base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    asr: 'qwen3-asr-flash', chat: 'qwen-plus', kind: 'qwen',
  },
};

function readSettings() {
  try { return JSON.parse(localStorage.getItem(API_KEY)) || {}; } catch { return {}; }
}
function writeSettings(s) {
  try { localStorage.setItem(API_KEY, JSON.stringify(s)); } catch { /* storage blocked: settings last for this visit */ }
}

class Cancelled extends Error {}

export function setupAutoSubs(ctx) {
  let job = null; // { cancel(), cues }
  let result = null;
  const settings = readSettings();

  // ── settings UI ──
  const provider = $('api-provider'), key = $('api-key'), chat = $('api-chat-model'), remember = $('api-remember');
  provider.value = PROVIDERS[settings.provider] ? settings.provider : 'openai';
  const models = settings.models || {};
  const syncProvider = () => {
    chat.value = models[provider.value] || PROVIDERS[provider.value].chat;
    key.value = (settings.keys || {})[provider.value] || '';
    remember.checked = Boolean(key.value);
  };
  syncProvider();
  provider.addEventListener('change', syncProvider);
  $('api-forget').addEventListener('click', () => {
    settings.keys = {};
    writeSettings(settings);
    key.value = '';
    remember.checked = false;
    ctx.toast('Saved API keys removed from this browser.');
  });
  document.querySelectorAll('input[name="auto-mode"]').forEach((r) => r.addEventListener('change', () => {
    const api = mode() === 'api';
    $('auto-api').hidden = !api;
    $('auto-device').hidden = api;
  }));
  const mode = () => document.querySelector('input[name="auto-mode"]:checked').value;

  // ── languages ──
  const chromeAvail = new Map(); // code -> true when Chrome's built-in translator can do Turkish → code
  const langBox = $('auto-langs');
  const savedLangs = (() => { try { return JSON.parse(localStorage.getItem(LANGS_KEY)) || []; } catch { return []; } })();
  for (const l of LANGUAGES) {
    const label = document.createElement('label');
    label.className = 'check lang';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = l.code;
    input.checked = savedLangs.includes(l.code);
    const name = document.createElement('span');
    name.textContent = `${l.name} · ${l.native}`;
    name.lang = l.code;
    const hint = document.createElement('small');
    hint.className = 'lang-hint';
    label.append(input, name, hint);
    langBox.append(label);
  }
  // Chrome/Edge: default to the built-in translator. Other browsers have none, so the
  // option is removed and "Automatic" (small models) is the default. Nothing is translated
  // until the visitor ticks a language.
  const hasChromeTranslator = 'Translator' in self;
  if (!hasChromeTranslator) $('mt-engine').querySelector('option[value="chrome"]')?.remove();
  const defaultEngine = hasChromeTranslator ? 'chrome' : 'auto';
  let savedEngine = null;
  try { savedEngine = localStorage.getItem(ENGINE_KEY); } catch { /* default */ }
  $('mt-engine').value = [...$('mt-engine').options].some((o) => o.value === savedEngine) ? savedEngine : defaultEngine;
  // "chrome" behaves like "auto" (built-in first, a small model only if Chrome lacks the pair).
  const engineChoice = () => ($('mt-engine').value === 'chrome' ? 'auto' : $('mt-engine').value);
  const canTranslate = (l) => mode() === 'api' || (engineChoice() === 'nllb') || Boolean(l.opus) || (engineChoice() === 'auto' && chromeAvail.get(l.code));
  function refreshLangs() {
    const api = mode() === 'api', engine = engineChoice();
    $('nllb-note').hidden = api || engine !== 'nllb';
    langBox.querySelectorAll('label').forEach((label, k) => {
      const l = LANGUAGES[k];
      const input = label.querySelector('input');
      const chrome = !api && engine === 'auto' && chromeAvail.get(l.code);
      input.disabled = !canTranslate(l);
      label.querySelector('.lang-hint').textContent = api ? '' : chrome ? 'built into this browser'
        : engine === 'nllb' ? 'NLLB' : l.opus ? 'small model' : 'needs NLLB or an API key';
      label.classList.toggle('off', input.disabled);
    });
  }
  async function probeChrome() {
    if (!('Translator' in self) || probeChrome.done) return;
    probeChrome.done = true;
    await Promise.all(LANGUAGES.map(async (l) => {
      try {
        const a = await withTimeout(self.Translator.availability({ sourceLanguage: 'tr', targetLanguage: l.code }), 5000);
        if (a && a !== 'unavailable') chromeAvail.set(l.code, true);
      } catch { /* this pair is not supported */ }
    }));
    refreshLangs();
  }
  const chosenLangs = () => [...langBox.querySelectorAll('input:checked:not(:disabled)')].map((i) => i.value);
  langBox.addEventListener('change', () => {
    try { localStorage.setItem(LANGS_KEY, JSON.stringify([...langBox.querySelectorAll('input:checked')].map((i) => i.value))); } catch { /* storage blocked */ }
  });
  $('mt-engine').addEventListener('change', () => {
    try { localStorage.setItem(ENGINE_KEY, $('mt-engine').value); } catch { /* storage blocked */ }
    refreshLangs();
  });
  document.querySelectorAll('input[name="auto-mode"]').forEach((r) => r.addEventListener('change', refreshLangs));
  refreshLangs();

  // Punctuation for the seda models (Whisper writes its own).
  try { $('asr-format').checked = localStorage.getItem(FORMAT_KEY) !== '0'; } catch { /* default on */ }
  $('asr-format').addEventListener('change', () => {
    try { localStorage.setItem(FORMAT_KEY, $('asr-format').checked ? '1' : '0'); } catch { /* storage blocked */ }
  });
  const syncFormatRow = () => { $('format-row').hidden = !$('asr-model').value.startsWith('seda'); };
  $('asr-model').addEventListener('change', syncFormatRow);
  syncFormatRow();

  const hasGpu = 'gpu' in navigator;
  if (!hasGpu) {
    const turbo = document.querySelector('#asr-model option[value="turbo"]');
    if (turbo) { turbo.disabled = true; turbo.textContent += ' — not available in this browser'; }
  }
  $('device-info').textContent = hasGpu
    ? 'Your browser supports WebGPU, so the speech model can run on your graphics card.'
    : 'Your browser has no WebGPU, so the speech model runs on the processor. Expect several minutes per minute of video with the larger models.';

  // ── dialog ──
  function blockedReason() {
    const src = ctx.getSource();
    if (!src) return 'Open a video first (a file from your device or a direct link to a media file).';
    if (src.kind === 'youtube') return 'YouTube does not let other websites read the sound of its videos, so subtitles cannot be created automatically for YouTube links. Add .srt files instead, or open the video as a file you have the rights to use.';
    return '';
  }
  function refreshDialog() {
    const reason = blockedReason();
    $('auto-blocked').hidden = !reason;
    $('auto-blocked').textContent = reason;
    $('auto-start').disabled = Boolean(reason) || Boolean(job);
  }
  $('btn-auto').addEventListener('click', () => {
    refreshDialog();
    refreshLangs();
    probeChrome();
    ctx.openModal('auto-dialog');
  });
  document.addEventListener('lesson-media', () => {
    if (job) { job.left = true; job.cancel(); } // its lines belong to the previous video
    result = null;
    $('auto-done').hidden = true;
    refreshDialog();
  });

  function setProgress(fraction, text) {
    $('auto-progress').hidden = false;
    $('auto-bar').style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
    if (text) $('auto-status').textContent = text;
  }

  function finish(error) {
    job = null;
    $('auto-live').hidden = true;
    $('auto-cancel').hidden = true;
    $('auto-start').hidden = false;
    refreshDialog();
    if (error) {
      $('auto-progress').hidden = true;
      if (!(error instanceof Cancelled)) $('auto-error').textContent = error.message || String(error);
    }
  }

  $('auto-start').addEventListener('click', async () => {
    if (job) return;
    $('auto-error').textContent = '';
    $('auto-done').hidden = true;
    const src = ctx.getSource();
    const runMode = mode();

    let api = null;
    if (runMode === 'api') {
      const p = provider.value;
      if (!key.value.trim()) { $('auto-error').textContent = 'Paste your API key first.'; return; }
      api = { ...PROVIDERS[p], id: p, key: key.value.trim(), chat: chat.value.trim() || PROVIDERS[p].chat };
      settings.provider = p;
      settings.models = { ...(settings.models || {}), [p]: api.chat };
      settings.keys = { ...(settings.keys || {}) };
      if (remember.checked) settings.keys[p] = api.key; else delete settings.keys[p];
      writeSettings(settings);
    }

    const abort = new AbortController();
    const workers = new Set();
    const startWorker = (file) => {
      abort.signal.throwIfAborted(); // a step that was waiting when the job was cancelled ends here
      const w = new Worker(new URL(file, import.meta.url), { type: file === './mt-worker.js' ? 'classic' : 'module' });
      workers.add(w);
      return w;
    };
    const stopWorker = (w) => { w?.terminate(); workers.delete(w); };
    const translators = new Map(); // language code -> Chrome Translator
    const release = () => {
      for (const w of workers) w.terminate();
      workers.clear();
      for (const t of translators.values()) t.destroy?.();
      translators.clear();
    };
    const thisJob = job = { left: false, cancel() { abort.abort(new Cancelled()); } };
    // Stopped workers never answer, so cancelling ends the job through this promise.
    const cancelled = new Promise((_, reject) => { abort.signal.addEventListener('abort', () => reject(abort.signal.reason)); });
    $('auto-start').hidden = true;
    $('auto-cancel').hidden = false;

    const engine = engineChoice();
    const targets = chosenLangs();

    // Chrome's on-device translator must be created while the click still counts
    // as a user action, so one per language is requested before any long work starts.
    // Some browsers expose the API but never answer; those fall back to the
    // downloadable models after a time limit, counted from the click.
    const clicked = performance.now();
    const translatorReady = new Map();
    const translatorProgress = new Map();
    if (runMode === 'device' && 'Translator' in self) {
      for (const code of ['en', ...(engine === 'auto' ? targets : [])]) {
        translatorReady.set(code, (async () => {
          const opts = { sourceLanguage: 'tr', targetLanguage: code };
          const availability = await withTimeout(self.Translator.availability(opts), 5000);
          if (!availability || availability === 'unavailable') return null;
          const t = await self.Translator.create({
            ...opts,
            monitor(m) { m.addEventListener('downloadprogress', (e) => { translatorProgress.set(code, e.loaded); }); },
          });
          if (abort.signal.aborted) { t.destroy?.(); return null; }
          translators.set(code, t);
          return t;
        })().catch(() => null));
      }
    }

    // ── lines go to the player as soon as they are ready ──
    const cues = [];
    let earlier = null; // the subtitles the lesson had before, once they are replaced
    const show = (lang) => {
      if (abort.signal.aborted || !cues.length) return;
      if (earlier) { ctx.updateCues([...cues], lang); return; }
      earlier = ctx.getSubs();
      ctx.setSubs({ cues: [...cues], links: { tr: '', en: '' } });
      if (lang) ctx.updateCues([...cues], lang);
      $('auto-live').hidden = false;
    };
    let showTimer = 0;
    const showSoon = () => { showTimer ||= setTimeout(() => { showTimer = 0; show(); }, earlier ? 1000 : 0); };
    const addLines = (segments, texts = segments.map((s) => s.text)) => segments.map((s, i) => {
      const cue = { id: cues.length + 1, start: s.start, end: s.end, tr: texts[i], en: '' };
      cues.push(cue);
      return cue;
    });

    const x = [];       // finished other languages
    const failed = [];  // "Arabic: reason"
    let totalSec = 0;

    async function run() {
      setProgress(0.01, 'Reading the audio of the video…');
      const audio = await decodeAudio(src, abort.signal);
      abort.signal.throwIfAborted();
      totalSec = audio.length / RATE;
      if (totalSec < 0.5) throw new Error('This video has no audio to transcribe.');
      const steps = 1 + targets.length;
      let step = 0;
      const base = runMode === 'device' ? 0.8 : 0.72;
      const range = () => [base + (1 - base) * (step / steps), base + (1 - base) * ((step + 1) / steps)];

      if (runMode === 'api') {
        addLines(tidySegments(await apiTranscribe(api, audio, setProgress, abort.signal), totalSec));
        if (!cues.length) throw new Error('No Turkish speech was recognised in this video.');
        const texts = cues.map((c) => c.tr);
        show();
        (await apiTranslate(api, texts, setProgress, abort.signal, 'English', range())).forEach((t, i) => { cues[i].en = t; });
        for (const code of targets) {
          step++;
          show();
          try { addLanguage(code, await apiTranslate(api, texts, setProgress, abort.signal, languageName(code), range())); }
          catch (e) { if (abort.signal.aborted) throw e; failed.push(`${languageName(code)}: ${e.message || e}`); }
        }
        return;
      }

      // Speech, punctuation and English run side by side: every few lines the
      // speech model finishes go straight on to the next stage. On phones the
      // later stages wait for the speech to end, to keep one model in memory.
      const model = $('asr-model').value;
      const seda = model.startsWith('seda');
      let listening = true;
      let speechOver;
      const gate = isPhone() ? new Promise((resolve) => { speechOver = resolve; }) : Promise.resolve();
      const behind = (fraction, text) => { if (!listening) setProgress(fraction, text); }; // the speech model has the progress bar first

      // Chrome's translator for one language, or null when it is not there / not ready in time.
      const chromeFor = async (code, progress) => {
        const ready = translatorReady.get(code);
        if (!ready) return null;
        const name = languageName(code);
        progress(range()[0], `Preparing Chrome's built-in translator (${name})…`);
        const ticker = setInterval(() => {
          const p = translatorProgress.get(code);
          if (p !== undefined) progress(range()[0], `Downloading Chrome's ${name} translator… ${Math.round(p * 100)}%`);
        }, 500);
        try {
          // Give a running language-pack download longer than a browser that never answers.
          return await withTimeout(ready, Math.max(0, clicked + 20000 - performance.now()))
            .then((v) => v ?? (translatorProgress.has(code) ? withTimeout(ready, 180000) : null));
        } finally { clearInterval(ticker); }
      };

      // Punctuation (seda only). Only the text changes; every line keeps its
      // times. If the model cannot be loaded the plain text is kept.
      let formatter = null;
      const punctuate = async (texts) => {
        if (!formatter) return texts;
        const onDownload = downloadTracker(behind, 0.8, 0.82, 'Downloading the punctuation model…');
        try {
          const res = await workerCall(formatter, { type: 'format', lines: texts }, [], (d) => {
            if (d.type === 'download') onDownload(d);
            else if (d.type === 'format') behind(0.82, 'Adding punctuation…');
          });
          return texts.map((t, i) => res.lines[i] || t);
        } catch (e) {
          stopWorker(formatter);
          formatter = null;
          failed.push(`punctuation could not be added (${e.message.replace(/\.$/, '')})`);
          return texts;
        }
      };

      // English: Chrome's translator, else Firefox's small model, else opus-mt.
      let toEnglish = null;
      const pickEnglish = async () => {
        const chrome = await chromeFor('en', behind);
        const onDownload = downloadTracker(behind, 0.82, 0.86, 'Downloading the translation model…');
        const device = (file) => {
          const w = startWorker(file);
          return async (texts) => (await workerCall(w, { type: 'mt', lines: texts }, [], (d) => { if (d.type === 'download') onDownload(d); })).lines;
        };
        if (chrome) {
          toEnglish = (texts) => chromeTranslate(chrome, texts, () => {}, abort.signal);
          return;
        }
        try {
          toEnglish = device('./mt-worker.js');
          await toEnglish([]); // loads the model
        } catch (e) {
          console.warn('Firefox translation model unavailable, using opus-mt:', e);
          toEnglish = device('./asr-worker.js');
          await toEnglish([]);
        }
      };

      const formatting = inOrder(), translating = inOrder();
      if (seda && $('asr-format').checked) {
        formatter = startWorker('./format-worker.js');
        formatting(async () => { await gate; await punctuate([]); }); // loads the model
      }
      let englishError = null, translated = 0;
      const english = (job) => translating(async () => {
        if (englishError) return;
        try { await job(); } catch (e) { if (abort.signal.aborted) throw e; englishError = e; }
      });
      english(async () => { await gate; await pickEnglish(); });

      const heard = [];
      let taken = 0;
      const onLines = (segments) => {
        heard.push(...segments);
        const fresh = tidySegments(heard, totalSec).slice(taken);
        taken += fresh.length;
        if (!fresh.length) return;
        formatting(async () => {
          const added = addLines(fresh, await punctuate(fresh.map((s) => s.text)));
          showSoon();
          english(async () => {
            const texts = await toEnglish(added.map((c) => c.tr));
            added.forEach((c, i) => { c.en = texts[i] || ''; });
            translated += added.length;
            behind(range()[0] + (range()[1] - range()[0]) * (translated / taken), `Translating into English… ${translated} of ${taken} lines`);
            showSoon();
          });
        });
      };

      if (seda) {
        const onDownload = downloadTracker(setProgress, 0.02, 0.2, 'Downloading the Turkish speech model…');
        setProgress(0.02, 'Loading the Turkish speech model…');
        try {
          await sedaTranscribe(audio, model.replace('seda-', ''), {
            signal: abort.signal, onDownload, onLines,
            onProgress: (done, total) => { if (done) setProgress(0.2 + 0.6 * (done / total), `Listening… part ${done} of ${total}${cues.length ? ` · ${cues.length} lines ready` : ''}`); },
          });
        } catch (e) { throw abort.signal.aborted ? e : new Error(friendlyModelError(e.message || String(e))); }
      } else {
        const w = startWorker('./asr-worker.js');
        await deviceTranscribe(w, audio, model, hasGpu, setProgress, onLines);
        stopWorker(w); // frees its memory before the translation models
      }
      listening = false;
      speechOver?.();
      if (!taken) throw new Error('No Turkish speech was recognised in this video.');
      setProgress(0.8, 'Finishing the lines…');
      await formatting();
      stopWorker(formatter);
      await translating();
      if (englishError) failed.push(`English: ${englishError.message || englishError}`);
      show();

      const lines = cues.map((c) => c.tr);
      let worker = null; // Transformers.js, for the languages that need it
      const light = (code, lang) => {
        if (englishError) throw new Error('it is translated from the English lines, which are missing');
        return deviceTranslateTo(worker ??= startWorker('./asr-worker.js'), cues.map((c) => c.en), { lang: code, engine: 'light', prefix: lang.prefix }, setProgress, range(), lang.name);
      };
      for (const code of targets) {
        step++;
        const lang = getLanguage(code);
        try {
          const t = engine === 'auto' ? await chromeFor(code, setProgress) : null;
          if (t) {
            addLanguage(code, await chromeTranslate(t, lines, setProgress, abort.signal, range(), lang.name));
          } else if (engine === 'nllb') {
            try {
              addLanguage(code, await deviceTranslateTo(worker ??= startWorker('./asr-worker.js'), lines, { lang: code, engine: 'nllb', nllb: lang.nllb }, setProgress, range(), lang.name));
            } catch (e) {
              if (!lang.opus) throw e;
              // The big model did not fit (memory) or could not be downloaded: use the small one.
              addLanguage(code, await light(code, lang));
              failed.push(`${lang.name}: NLLB failed (${e.message}), so the small model was used`);
            }
          } else if (lang.opus) {
            addLanguage(code, await light(code, lang));
          } else {
            throw new Error('no small on-device model exists for it; choose "Best quality (NLLB)" or use your own API key');
          }
          show();
        } catch (e) {
          if (abort.signal.aborted) throw e;
          failed.push(`${lang.name}: ${e.message || e}`);
        }
      }
    }
    function addLanguage(code, texts) {
      cues.forEach((c, i) => { c.x = { ...c.x, [code]: texts[i] || '' }; });
      x.push(code);
    }

    const summarise = (text) => {
      result = { cues: [...cues], name: (src.name || 'lesson').replace(/\.[^.]+$/, ''), langs: x };
      $('auto-summary').textContent = text + (failed.length ? `\nNot everything worked: ${failed.map((f) => f.replace(/\.$/, '')).join('; ')}.` : '');
      renderDownloads(result);
      $('auto-done').hidden = false;
    };
    const count = () => `${cues.length} subtitle line${cues.length === 1 ? '' : 's'}`;

    try {
      const running = run();
      running.catch(() => {}); // after a cancel nobody else listens to it
      await Promise.race([running, cancelled]);
      show(x[0]);
      setProgress(1, 'Done.');
      const langText = x.length ? ` in English and ${x.map(languageName).join(', ')}` : '';
      summarise(`Created ${count()}${langText} for ${fmtDuration(totalSec)} of audio. They are loaded in the player now; download them to keep them.`);
      if ($('auto-dialog').hidden) ctx.toast(`Your subtitles are ready: ${count()}.`, 'Download', () => ctx.openModal('auto-dialog'), 9000);
      finish();
    } catch (e) {
      const wasCancelled = abort.signal.aborted;
      abort.abort(new Cancelled()); // stops whatever still runs after an error
      if (thisJob.left) $('auto-status').textContent = '';
      else if (earlier?.cues.length) ctx.setSubs(earlier); // the lesson's own subtitles come back
      else if (earlier) {
        ctx.updateCues([...cues]); // lines finished since the last refresh
        summarise(`Stopped early. The first ${count()} ${cues.length === 1 ? 'is' : 'are'} in the player.`);
      }
      finish(wasCancelled ? new Cancelled() : e);
    } finally {
      clearTimeout(showTimer);
      release();
    }
  });

  $('auto-cancel').addEventListener('click', () => {
    job?.cancel();
  });

  function renderDownloads(r) {
    const box = $('auto-downloads');
    const add = (label, suffix, field, lang) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = `Download ${label} .srt`;
      b.addEventListener('click', () => ctx.download(`${r.name}_${suffix}.srt`,
        toSrt(lang ? r.cues.map((c) => ({ ...c, v: c.x?.[lang] })) : r.cues, lang ? 'v' : field)));
      box.append(b);
    };
    box.replaceChildren();
    add('Turkish', 'tr', 'tr');
    if (r.cues.some((c) => c.en)) add('English', 'en', 'en');
    for (const code of r.langs) add(languageName(code), code, null, code);
  }
}

/** Resolves to the promise's value, or `null` if it takes longer than `ms`. */
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

/**
 * Runs async jobs one after another, in the order they were added. Calling it
 * without a job waits for all of them, including those added while waiting.
 */
function inOrder() {
  let last = Promise.resolve();
  return async (job) => {
    if (job) {
      last = last.then(job);
      last.catch(() => {}); // reported to whoever waits
      return;
    }
    for (let seen = null; seen !== last;) { seen = last; await last; }
  };
}

function fmtDuration(sec) {
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m ? `${m} min ${s} s` : `${s} s`;
}

// ───────────────────────────── on device ─────────────────────────────

function workerCall(worker, message, transfer, onMessage) {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (data.type === 'error') reject(new Error(friendlyModelError(data.message)));
      else if (data.type.endsWith('-result')) resolve(data);
      else onMessage(data);
    };
    worker.onerror = (e) => reject(new Error(`The speech engine stopped: ${e.message || 'unknown error'}`));
    worker.postMessage(message, transfer);
  });
}

function friendlyModelError(msg) {
  if (/fetch|network|Failed to load/i.test(msg)) return `Could not download the model (${msg}). Check your connection and try again.`;
  if (/memory|allocation|OOM/i.test(msg)) return `Not enough memory for this model (${msg}). Try a smaller model.`;
  return msg;
}

function downloadTracker(setProgress, from, to, label) {
  const files = new Map();
  return (d) => {
    if (d.done) { const f = files.get(d.file); if (f) f.loaded = f.total; }
    else files.set(d.file, { loaded: d.loaded, total: d.total });
    let loaded = 0, total = 0;
    for (const f of files.values()) { loaded += f.loaded; total += f.total; }
    if (total) setProgress(from + (to - from) * (loaded / total), `${label} ${(loaded / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB (only the first time)`);
  };
}

async function gpuHasF16() {
  try { const a = await navigator.gpu?.requestAdapter(); return Boolean(a && a.features.has('shader-f16')); } catch { return false; }
}

async function deviceTranscribe(worker, audio, size, webgpu, setProgress, onLines) {
  const f16 = webgpu && size === 'turbo' ? await gpuHasF16() : false;
  const onDownload = downloadTracker(setProgress, 0.02, 0.25, 'Downloading the speech model…');
  setProgress(0.02, 'Loading the speech model…');
  const copy = audio.slice(); // the decoded audio is cached and shared, so the worker gets a copy
  let lines = 0;
  await workerCall(worker, { type: 'asr', audio: copy, size, webgpu, f16 }, [copy.buffer], (d) => {
    if (d.type === 'download' && d.stage === 'asr') onDownload(d);
    else if (d.type === 'note') setProgress(0.25, d.text);
    else if (d.type === 'asr') {
      if (d.fresh?.length) { lines += d.fresh.length; onLines(d.fresh); }
      setProgress(0.25 + 0.55 * (d.done / d.total), `Listening… part ${Math.min(d.done + 1, d.total)} of ${d.total}${lines ? ` · ${lines} lines so far` : ''}`);
    }
  });
}

/** Another language on the device: engine 'light' (small English→language model) or 'nllb' (direct, large). */
async function deviceTranslateTo(worker, lines, opts, setProgress, [from, to], name) {
  const big = opts.engine === 'nllb';
  const mid = from + (to - from) * (big ? 0.5 : 0.35);
  const onDownload = downloadTracker(setProgress, from, mid, `Downloading the ${name} ${big ? 'NLLB model (large)' : 'translation model'}…`);
  setProgress(from, `Loading the ${name} translation model…`);
  const result = await workerCall(worker, { type: 'mtx', lines, ...opts }, [], (d) => {
    if (d.type === 'download' && d.stage === 'mtx') onDownload(d);
    else if (d.type === 'mtx') setProgress(mid + (to - mid) * (d.done / Math.max(1, d.total)), `Translating into ${name}… ${d.done} of ${d.total} lines`);
  });
  return result.lines;
}

async function chromeTranslate(translator, lines, setProgress, signal, [from, to] = [0.8, 1], name = 'English') {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (signal.aborted) throw new Cancelled();
    try { out.push(await translator.translate(lines[i])); } catch { out.push(''); }
    setProgress(from + (to - from) * ((i + 1) / lines.length), `Translating into ${name} with Chrome's built-in translator… ${i + 1} of ${lines.length}`);
  }
  return out;
}

// ───────────────────────────── own API key ─────────────────────────────

async function apiFetch(api, path, init, signal) {
  let res;
  try {
    res = await fetch(`${api.base}${path}`, { ...init, signal, headers: { Authorization: `Bearer ${api.key}`, ...(init.headers || {}) } });
  } catch (e) {
    if (signal.aborted) throw new Cancelled();
    throw new Error(`Could not reach ${api.name} from the browser. Check your connection; if it keeps failing, this provider may not accept requests sent directly from websites.`);
  }
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j.error?.message || j.message || ''; } catch { /* not JSON */ }
    if (res.status === 401 || res.status === 403) throw new Error(`${api.name} rejected the API key${detail ? `: ${detail}` : '.'}`);
    if (res.status === 429) throw new Error(`${api.name} says the rate limit or quota was reached${detail ? `: ${detail}` : '.'}`);
    throw new Error(`${api.name} returned an error (HTTP ${res.status})${detail ? `: ${detail}` : '.'}`);
  }
  return res.json();
}

async function apiTranscribe(api, audio, setProgress, signal) {
  const segments = [];
  if (api.kind === 'whisper') {
    // At most 10 minutes per upload (about 19 MB as WAV), under the 25 MB limits.
    const blocks = splitAtQuiet(audio, RATE, 600, 8);
    for (let b = 0; b < blocks.length; b++) {
      setProgress(0.05 + 0.65 * (b / blocks.length), `Sending audio to ${api.name}… part ${b + 1} of ${blocks.length}`);
      const { start, end } = blocks[b];
      const form = new FormData();
      form.append('file', encodeWav(audio.subarray(start, end)), 'audio.wav');
      form.append('model', api.asr);
      form.append('language', 'tr');
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
      const json = await apiFetch(api, '/audio/transcriptions', { method: 'POST', body: form }, signal);
      const offset = start / RATE;
      for (const s of json.segments || []) segments.push({ start: offset + s.start, end: offset + s.end, text: s.text });
      if (!json.segments && json.text) segments.push({ start: offset, end: end / RATE, text: json.text });
    }
  } else {
    // Qwen returns text without timestamps, so each stretch of speech is sent on its own.
    const pieces = speechPieces(audio, RATE, 12);
    for (let i = 0; i < pieces.length; i++) {
      if (signal.aborted) throw new Cancelled();
      setProgress(0.05 + 0.65 * (i / pieces.length), `Sending audio to ${api.name}… ${i + 1} of ${pieces.length}`);
      const { start, end } = pieces[i];
      const dataUrl = await blobToDataUrl(encodeWav(audio.subarray(start, end)));
      const json = await apiFetch(api, '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: api.asr,
          messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUrl } }] }],
          asr_options: { language: 'tr', enable_itn: false },
          stream: false,
        }),
      }, signal);
      const text = json.choices?.[0]?.message?.content;
      segments.push({ start: start / RATE, end: end / RATE, text: typeof text === 'string' ? text : '' });
    }
  }
  return segments;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

const systemPrompt = (language) => `You translate Turkish video subtitles into natural, faithful ${language} for language learners. `
  + `You receive JSON {"lines": [...]} and reply with JSON {"lines": [...]} containing exactly one ${language} line for each Turkish line, in the same order. `
  + 'Never merge, split, skip or explain lines.';

async function apiTranslate(api, lines, setProgress, signal, language = 'English', [from, to] = [0.72, 1]) {
  const out = new Array(lines.length).fill('');
  const BATCH = 40;
  const ask = async (batch) => {
    const json = await apiFetch(api, '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: api.chat,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: systemPrompt(language) }, { role: 'user', content: JSON.stringify({ lines: batch }) }],
      }),
    }, signal);
    const text = json.choices?.[0]?.message?.content || '';
    try {
      const parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      return Array.isArray(parsed.lines) ? parsed.lines.map(String) : null;
    } catch { return null; }
  };
  for (let i = 0; i < lines.length; i += BATCH) {
    const batch = lines.slice(i, i + BATCH);
    setProgress(from + (to - from) * (i / lines.length), `Translating into ${language} with ${api.name}… ${i} of ${lines.length} lines`);
    let got = await ask(batch);
    if (!got || got.length !== batch.length) {
      // The model did not keep the line count; fall back to one line at a time.
      got = [];
      for (const line of batch) got.push((await ask([line]))?.[0] || '');
    }
    got.forEach((t, k) => { out[i + k] = t; });
  }
  return out;
}
