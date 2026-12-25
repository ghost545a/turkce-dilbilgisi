// Runs the seda speech model on several workers at once. The model and the
// engine are downloaded and compiled once here and shared with every worker.
import { RATE, subtitlePieces, speechWindows, wordsToLines } from './audio-utils.js';

const REPOS = { tiny: 'atasoglu/seda-v0.2-tiny', 'v0.2': 'atasoglu/seda-v0.2' };
// The `final/` export decodes with full context (the model card's "accurate"
// second pass), which suits finished recordings.
const FILES = ['final/encoder.int8.onnx', 'final/decoder.onnx', 'final/joiner.int8.onnx', 'tokens.txt'];
const ENGINE = new URL('./vendor/sherpa-onnx/sherpa-onnx-wasm-main-asr.wasm', import.meta.url);
const MAX_WORKERS = 4; // six were hardly faster than four in tests, and each needs its own memory

/** Downloads a model file (kept in the browser's cache after the first time). */
async function fetchModelFile(repo, path, signal, onDownload) {
  const url = `https://huggingface.co/${repo}/resolve/main/${path}`;
  let cache = null;
  try { cache = await caches.open('seda-models'); } catch { /* no Cache API */ }
  const cached = cache && await cache.match(url);
  if (cached) return cached.blob();
  let res;
  try { res = await fetch(url, { signal }); } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(`Could not download the speech model (${e.message}). Check your connection and try again.`);
  }
  if (!res.ok) throw new Error(`Could not download ${path} (HTTP ${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (total) onDownload?.({ file: path, loaded, total });
  }
  onDownload?.({ file: path, done: true });
  const blob = new Blob(chunks);
  if (cache) { try { await cache.put(url, new Response(blob)); } catch { /* quota */ } }
  return blob;
}

/** Phones and tablets have too little memory for several models at once. */
export const isPhone = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1); // iPads say they are Macs

/** Workers worth starting for this much audio on this device. */
export function poolSize(windows) {
  if (isPhone()) return 1;
  const cores = navigator.hardwareConcurrency || 2, memory = navigator.deviceMemory || 4;
  const byDevice = Math.min(Math.floor(cores / 2), memory >= 8 ? MAX_WORKERS : memory >= 4 ? 2 : 1);
  return Math.max(1, Math.min(byDevice, windows));
}

/**
 * Transcribes 16 kHz mono audio. `onLines` receives finished subtitle lines
 * in order while the work goes on; the promise resolves to all of them.
 */
export async function sedaTranscribe(audio, size, { signal, onDownload, onProgress, onLines, workers: wanted, windowSec } = {}) {
  const repo = REPOS[size];
  if (!repo) throw new Error(`Unknown seda model "${size}".`);
  const windows = speechWindows(subtitlePieces(audio, RATE), RATE, windowSec);
  if (!windows.length) return [];
  onProgress?.(0, windows.length);

  const pool = [];
  const stop = () => { for (const w of pool) w.terminate(); };
  signal?.addEventListener('abort', stop);
  try {
    const [wasm, ...files] = await Promise.all([
      WebAssembly.compileStreaming(fetch(ENGINE, { signal })),
      ...FILES.map((f) => fetchModelFile(repo, f, signal, onDownload)),
    ]);
    signal?.throwIfAborted();
    const results = new Array(windows.length);
    const todo = windows.map((_, i) => i);
    let done = 0, sent = 0;

    await new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason));
      let alive = wanted || poolSize(windows.length);
      const next = (w) => {
        const id = w.job = todo.shift();
        if (id === undefined) return;
        const samples = audio.slice(windows[id].start, windows[id].end);
        w.postMessage({ type: 'decode', id, samples }, [samples.buffer]);
      };
      // One worker failing (usually memory) is survivable while another runs.
      const lost = (w, message) => {
        if (w.dead) return;
        w.dead = true;
        w.terminate();
        if (w.job !== undefined) { todo.unshift(w.job); w.job = undefined; }
        alive--;
        if (!alive) reject(new Error(message));
        else for (const other of pool) if (other.ready && !other.dead && other.job === undefined) next(other);
      };
      for (let n = alive; n > 0; n--) {
        const w = new Worker(new URL('./seda-worker.js', import.meta.url));
        pool.push(w);
        w.onerror = (e) => lost(w, `The speech engine stopped: ${e.message || 'unknown error'}`);
        w.onmessage = ({ data }) => {
          if (data.type === 'error') lost(w, data.message);
          else if (data.type === 'ready') { w.ready = true; next(w); }
          else if (data.type === 'decoded') {
            w.job = undefined;
            results[data.id] = wordsToLines(data.words, windows[data.id], RATE);
            done++; // not inside the optional call: it would be skipped without a listener
            onProgress?.(done, windows.length);
            // Hand over lines in order, as far as there is no gap.
            const fresh = [];
            while (results[sent]) fresh.push(...results[sent++]);
            if (fresh.length) onLines?.(fresh);
            if (done === windows.length) resolve(); else next(w);
          }
        };
        w.postMessage({ type: 'init', wasm, files });
      }
    });
    return results.flat();
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
  }
}
