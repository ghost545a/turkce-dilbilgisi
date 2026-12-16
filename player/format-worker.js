// Punctuation, capital letters, apostrophes and digits for the text of the
// seda-v0.2 speech model, on the visitor's device. The formatter is a small
// Turkish BERT (ytu-ce-cosmos/turkish-small-bert-uncased, MIT) fine-tuned by the
// seda author (CC BY-SA 4.0), run with ONNX Runtime Web. The steps follow
// sedalib/formatter.py: numbers to digits (itn.js), then three predictions per
// word (punctuation after it, casing, apostrophe position).
//
// In:  {type: 'format', lines: [string]}
// Out: {type: 'download', file, loaded, total, done?} · {type: 'format', done, total} ·
//      {type: 'format-result', lines} · {type: 'error', message}
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.wasm.min.mjs';
import { itn } from './itn.js';

const REPO = 'https://huggingface.co/atasoglu/seda-v0.2/resolve/main/formatter/';
const CACHE = 'trlearn-models-v1';
const WASM = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';

const PUNCT = ['', ',', '.', '?', '!', ':', ';'];
const CASE = ['lower', 'title', 'upper'];
const WINDOW_WORDS = 48; // the model was trained on windows of 12-48 words
const MAX_TOKENS = 128;

ort.env.wasm.wasmPaths = WASM;
ort.env.wasm.numThreads = 1;

const post = (m) => self.postMessage(m);
const trUpper = (s) => s.replaceAll('i', 'İ').replaceAll('ı', 'I').toUpperCase();

async function fetchBytes(file) {
  const url = REPO + file;
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { /* storage blocked: download every time */ }
  const hit = cache && await cache.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load ${file} (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = [];
  let loaded = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    post({ type: 'download', file, loaded, total: total || loaded });
  }
  const bytes = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) { bytes.set(c, o); o += c.length; }
  post({ type: 'download', file, done: true });
  try { await cache?.put(url, new Response(bytes)); } catch { /* quota */ }
  return bytes;
}

// ── WordPiece tokenizer (BertPreTokenizer + WordPiece, as in tokenizer.json) ──
const isPunct = (ch) => {
  const c = ch.codePointAt(0);
  return (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126) || /\p{P}/u.test(ch);
};

class WordPiece {
  constructor(json) {
    this.vocab = json.model.vocab; // token -> id (object)
    this.unk = json.model.unk_token;
    this.prefix = json.model.continuing_subword_prefix;
    this.maxChars = json.model.max_input_chars_per_word || 100;
    this.cls = this.vocab['[CLS]'];
    this.sep = this.vocab['[SEP]'];
  }

  /** Token ids for one word. Punctuation inside the word becomes its own piece. */
  word(w) {
    const pieces = [];
    let cur = '';
    for (const ch of w.replace(/[\u0000�]|\p{Cc}/gu, '')) {
      if (isPunct(ch)) { if (cur) pieces.push(cur); pieces.push(ch); cur = ''; }
      else cur += ch;
    }
    if (cur) pieces.push(cur);
    return pieces.flatMap((p) => this.piece(p));
  }

  piece(p) {
    const chars = [...p];
    if (chars.length > this.maxChars) return [this.vocab[this.unk]];
    const ids = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length, id = null;
      while (start < end) {
        let sub = chars.slice(start, end).join('');
        if (start > 0) sub = this.prefix + sub;
        if (sub in this.vocab) { id = this.vocab[sub]; break; }
        end--;
      }
      if (id === null) return [this.vocab[this.unk]]; // one bad piece makes the whole word [UNK]
      ids.push(id);
      start = end;
    }
    return ids;
  }
}

let ready = null;
function load() {
  ready ??= (async () => {
    const [modelBytes, tokBytes] = await Promise.all([fetchBytes('formatter.int8.onnx'), fetchBytes('tokenizer.json')]);
    const tok = new WordPiece(JSON.parse(new TextDecoder().decode(tokBytes)));
    const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    return { tok, session };
  })();
  return ready;
}

const argmax = (data, offset, n) => {
  let best = 0;
  for (let k = 1; k < n; k++) if (data[offset + k] > data[offset + best]) best = k;
  return best;
};

/** [punctuation, case, apostrophe] label ids for each word. */
async function predict({ tok, session }, words) {
  const labels = [];
  for (let s = 0; s < words.length; s += WINDOW_WORDS) {
    const win = words.slice(s, s + WINDOW_WORDS);
    const ids = [tok.cls];
    const first = [];
    for (const w of win) {
      const t = tok.word(w);
      first.push(ids.length);
      ids.push(...t);
    }
    ids.push(tok.sep);
    // Truncated like the reference: [CLS] + tokens + [SEP] fit in 128; later words get no labels.
    let n = ids.length;
    if (n > MAX_TOKENS) { n = MAX_TOKENS; ids.length = n; ids[n - 1] = tok.sep; }
    const input = new ort.Tensor('int64', BigInt64Array.from(ids, (v) => BigInt(v)), [1, n]);
    const mask = new ort.Tensor('int64', new BigInt64Array(n).fill(1n), [1, n]);
    const out = await session.run({ input_ids: input, attention_mask: mask });
    const [p, c, a] = session.outputNames.map((k) => out[k]);
    const dim = (t) => t.dims[2];
    for (let i = 0; i < win.length; i++) {
      const j = first[i];
      labels.push(j >= n - 1 ? [0, 0, 0] : [
        argmax(p.data, j * dim(p), dim(p)),
        argmax(c.data, j * dim(c), dim(c)),
        argmax(a.data, j * dim(a), dim(a)),
      ]);
    }
  }
  return labels;
}

async function format(model, text) {
  const words = itn(text).split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const labels = await predict(model, words);
  const out = [];
  let sentenceStart = true;
  words.forEach((word, i) => {
    let w = word;
    let [p, c, a] = labels[i];
    // The three heads are independent, so the word after a predicted . ? ! starts a sentence.
    if (sentenceStart && CASE[c] === 'lower') c = 1;
    sentenceStart = ['.', '?', '!'].includes(PUNCT[p]);
    if (!/\d/.test(w)) { // itn already wrote digits and their suffixes
      if (a > 0 && a < [...w].length) { const ch = [...w]; w = `${ch.slice(0, -a).join('')}'${ch.slice(-a).join('')}`; }
      if (CASE[c] === 'title') w = trUpper([...w][0]) + [...w].slice(1).join('');
      else if (CASE[c] === 'upper') {
        const k = w.indexOf("'");
        w = k < 0 ? trUpper(w) : trUpper(w.slice(0, k)) + w.slice(k);
      }
    }
    out.push(w + PUNCT[p]);
  });
  return out.join(' ');
}

self.onmessage = async ({ data }) => {
  if (data.type !== 'format') return;
  try {
    const model = await load();
    const lines = [];
    for (let i = 0; i < data.lines.length; i++) {
      // The model expects lower-case spoken form without punctuation.
      const spoken = data.lines[i].toLocaleLowerCase('tr').replace(/[.,?!:;"]/g, ' ');
      lines.push(await format(model, spoken));
      if (i % 5 === 4 || i === data.lines.length - 1) post({ type: 'format', done: i + 1, total: data.lines.length });
    }
    post({ type: 'format-result', lines });
  } catch (e) {
    post({ type: 'error', message: String(e?.message || e) });
  }
};
