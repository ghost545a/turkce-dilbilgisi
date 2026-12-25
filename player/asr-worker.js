// On-device speech recognition (Whisper) and translation (opus-mt-tr-en),
// run with Transformers.js in a worker so the page stays responsive.
import { RATE, splitAtQuiet } from './audio-utils.js';

// Two versions of Transformers.js on purpose. In our tests 4.3.2 ran Whisper
// Turbo twice as fast as 3.8.1 with the same accuracy, but was slower with
// Whisper Small. Turbo without 16-bit GPU floats was not tested on it.
const VERSION = '3.8.1', TURBO_VERSION = '4.3.2';
async function pipeline(version, ...args) {
  const { pipeline: make, env } = await import(`https://cdn.jsdelivr.net/npm/@huggingface/transformers@${version}`);
  env.allowLocalModels = false;
  return make(...args);
}

const BLOCK_SEC = 120;
let asr = null, asrKey = '';
let mt = null;

const post = (msg) => self.postMessage(msg);

function progressFor(stage) {
  return (p) => {
    if (p.status === 'progress' && p.total) {
      post({ type: 'download', stage, file: p.file, loaded: p.loaded, total: p.total });
    } else if (p.status === 'done') {
      post({ type: 'download', stage, file: p.file, done: true });
    }
  };
}

const MODELS = {
  tiny: 'onnx-community/whisper-tiny',
  base: 'onnx-community/whisper-base',
  small: 'onnx-community/whisper-small',
  turbo: 'onnx-community/whisper-large-v3-turbo',
};

async function loadAsr(size, webgpu, f16) {
  const key = `${size}:${webgpu}:${f16}`;
  if (asr && asrKey === key) return asr;
  asr = null;
  let options;
  if (size === 'turbo') {
    // Large model: 4-bit weights keep the download near 540 MB (720 MB without 16-bit GPU floats).
    if (!webgpu) throw new Error('The Turbo model needs a graphics card (WebGPU). Choose Base or Small instead.');
    options = { device: 'webgpu', dtype: f16 ? { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' } : { encoder_model: 'q4', decoder_model_merged: 'q4' } };
  } else {
    options = webgpu
      ? { device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }
      : { device: 'wasm', dtype: 'q8' };
  }
  asr = await pipeline(size === 'turbo' && f16 ? TURBO_VERSION : VERSION, 'automatic-speech-recognition', MODELS[size], {
    ...options,
    progress_callback: progressFor('asr'),
  });
  asrKey = key;
  return asr;
}

async function transcribe({ audio, size, webgpu, f16 }) {
  let model;
  try {
    model = await loadAsr(size, webgpu, f16);
  } catch (e) {
    if (!webgpu || size === 'turbo') throw e;
    post({ type: 'note', text: 'The graphics card could not run the model; using the CPU instead (slower).' });
    model = await loadAsr(size, false, false);
  }
  const blocks = splitAtQuiet(audio, RATE, BLOCK_SEC);
  const segments = [];
  post({ type: 'asr', done: 0, total: blocks.length });
  for (let b = 0; b < blocks.length; b++) {
    const before = segments.length;
    const { start, end } = blocks[b];
    const offset = start / RATE;
    const out = await model(audio.subarray(start, end), {
      language: 'turkish',
      task: 'transcribe',
      return_timestamps: true,
      chunk_length_s: 30,
      stride_length_s: 5,
    });
    for (const c of out.chunks || []) {
      const [s, e] = c.timestamp || [];
      segments.push({
        start: offset + (Number.isFinite(s) ? s : 0),
        end: Number.isFinite(e) ? offset + e : end / RATE,
        text: c.text,
      });
    }
    post({ type: 'asr', done: b + 1, total: blocks.length, fresh: segments.slice(before) });
  }
  return segments;
}

async function translate({ lines }) {
  if (!mt) {
    mt = await pipeline(VERSION, 'translation', 'Xenova/opus-mt-tr-en', { dtype: 'q8', progress_callback: progressFor('mt') });
  }
  const out = [];
  const BATCH = 8;
  post({ type: 'mt', done: 0, total: lines.length });
  for (let i = 0; i < lines.length; i += BATCH) {
    const batch = lines.slice(i, i + BATCH);
    const res = await mt(batch, { max_new_tokens: 256 });
    for (const r of Array.isArray(res) ? res : [res]) out.push(fixIcelandic(r.translation_text || ''));
    post({ type: 'mt', done: Math.min(lines.length, i + BATCH), total: lines.length });
  }
  return out;
}

// Other target languages. 'light' translates English lines with a small
// Helsinki-NLP model (opus-mt-en-<lang>); 'nllb' translates the Turkish lines
// directly with Meta's NLLB-200 (about 0.9 GB, so slow and memory-hungry).
const NLLB = 'Xenova/nllb-200-distilled-600M';
let mtx = null, mtxKey = '';

async function loadMtx(engine, lang) {
  const key = engine === 'nllb' ? 'nllb' : `light:${lang}`; // NLLB is one model for every language
  if (mtx && mtxKey === key) return mtx;
  // Free the previous model before loading the next; two copies of NLLB do not fit in memory.
  const old = mtx;
  mtx = null;
  mtxKey = '';
  try { await old?.dispose?.(); } catch { /* already released */ }
  const id = engine === 'nllb' ? NLLB : `Xenova/opus-mt-en-${lang}`;
  mtx = await pipeline(VERSION, 'translation', id, { dtype: 'q8', progress_callback: progressFor('mtx') });
  mtxKey = key;
  return mtx;
}

/** The Turkish→English model writes Turkish ş/Ş as Icelandic þ/Þ ("Ayþe"). */
function fixIcelandic(text) {
  return text.replaceAll('þ', 'ş').replaceAll('Þ', 'Ş');
}

/** The small models sometimes add a stray full stop ("estás?." / "hermoso.."). A real "..." stays. */
function tidyLine(text) {
  return text.trim().replace(/([?!])\.$/, '$1').replace(/([^.])\.\.$/, '$1.');
}

async function translateTo({ lines, lang, engine, nllb, prefix }) {
  const model = await loadMtx(engine, lang);
  const out = new Array(lines.length).fill('');
  const todo = lines.map((text, i) => ({ text: text.trim(), i })).filter((l) => l.text);
  // NLLB must run one line at a time: in a padded batch it does not stop at the
  // end of the sentence and appends junk in other languages (tested). That makes
  // it slow, about 2-3 s per line on a processor.
  const BATCH = engine === 'nllb' ? 1 : 8;
  post({ type: 'mtx', done: 0, total: todo.length });
  for (let b = 0; b < todo.length; b += BATCH) {
    const batch = todo.slice(b, b + BATCH);
    const input = batch.map((l) => (engine === 'nllb' ? l.text : (prefix || '') + l.text));
    const opts = engine === 'nllb' ? { src_lang: 'tur_Latn', tgt_lang: nllb, max_new_tokens: 256 } : { max_new_tokens: 256 };
    const res = await model(input, opts);
    (Array.isArray(res) ? res : [res]).forEach((r, k) => { out[batch[k].i] = tidyLine(r.translation_text || ''); });
    post({ type: 'mtx', done: Math.min(todo.length, b + BATCH), total: todo.length });
  }
  return out;
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'asr') post({ type: 'asr-result', segments: await transcribe(data) });
    else if (data.type === 'mt') post({ type: 'mt-result', lines: await translate(data) });
    else if (data.type === 'mtx') post({ type: 'mtx-result', lines: await translateTo(data) });
  } catch (e) {
    post({ type: 'error', message: e && e.message ? e.message : String(e) });
  }
};
