// Turkish → English on the visitor's device with the offline translator that
// Firefox uses: Mozilla's small Turkish model run by Bergamot (Marian compiled
// to WebAssembly). Both are MPL-2.0 and served from vendor/bergamot/.
// A classic worker, because the Bergamot build expects a global `Module`.
//
// In:  {type: 'mt', lines: [string]}   (an empty list only loads the model)
// Out: {type: 'download', stage: 'mt', file, loaded, total} · {type: 'download', stage: 'mt', file, done: true}
//      {type: 'mt', done, total} · {type: 'mt-result', lines} · {type: 'error', message}

const VENDOR = new URL('vendor/bergamot/', self.location.href).href;
const CACHE = 'trlearn-models-v1';
const FILES = { model: 'model.tren.intgemm.alphas.bin.gz', shortlist: 'lex.50.50.tren.s2t.bin.gz', vocab: 'vocab.tren.spm.gz' };
const BATCH = 16;

// Marian imports its matrix functions; the build carries plain versions of
// them under other names (Firefox itself swaps in native ones here).
const GEMM = {
  int8_prepare_a: 'int8PrepareAFallback',
  int8_prepare_b: 'int8PrepareBFallback',
  int8_prepare_b_from_transposed: 'int8PrepareBFromTransposedFallback',
  int8_prepare_b_from_quantized_transposed: 'int8PrepareBFromQuantizedTransposedFallback',
  int8_prepare_bias: 'int8PrepareBiasFallback',
  int8_multiply_and_add_bias: 'int8MultiplyAndAddBiasFallback',
  int8_select_columns_of_b: 'int8SelectColumnsOfBFallback',
};

const CONFIG = `
beam-size: 1
normalize: 1.0
word-penalty: 0
cpu-threads: 0
gemm-precision: int8shiftAlphaAll
skip-cost: true
alignment: soft
quiet: true
quiet-translation: true
max-length-break: 128
mini-batch-words: 1024
workspace: 128
max-length-factor: 2.0
`;

const post = (m) => self.postMessage(m);

async function fetchOk(file) {
  const res = await fetch(VENDOR + file);
  if (!res.ok) throw new Error(`Failed to load ${file} (${res.status})`);
  return res;
}

/** A gzipped model file, unpacked. The packed file stays in the browser's cache. */
async function modelFile(file) {
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { /* storage blocked: download every time */ }
  let blob = await (await cache?.match(VENDOR + file))?.blob();
  if (!blob) {
    const res = await fetchOk(file);
    const total = Number(res.headers.get('content-length')) || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      post({ type: 'download', stage: 'mt', file, loaded, total: Math.max(total, loaded) });
    }
    post({ type: 'download', stage: 'mt', file, done: true });
    blob = new Blob(chunks);
    try { await cache?.put(VENDOR + file, new Response(blob)); } catch { /* quota */ }
  }
  // Some servers unpack .gz files on the way, so look at the bytes themselves.
  const [a, b] = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const packed = a === 0x1f && b === 0x8b;
  return new Response(packed ? blob.stream().pipeThrough(new DecompressionStream('gzip')) : blob).arrayBuffer();
}

async function loadRuntime() {
  const wasm = await (await fetchOk('bergamot-translator-worker.wasm')).arrayBuffer();
  return new Promise((resolve, reject) => {
    self.Module = {
      instantiateWasm: (imports, accept) => {
        const gemm = Object.fromEntries(Object.entries(GEMM).map(([name, own]) => [name, (...args) => self.Module.asm[own](...args)]));
        WebAssembly.instantiate(wasm, { ...imports, wasm_gemm: gemm }).then(({ instance }) => accept(instance), reject);
        return {};
      },
      onRuntimeInitialized: () => resolve(self.Module),
      onAbort: (what) => reject(new Error(`The translator could not start (${what}).`)),
      print: () => {},
      printErr: () => {},
    };
    try { importScripts(`${VENDOR}bergamot-translator-worker.js`); } catch (e) { reject(e); }
  });
}

let ready = null;
function load() {
  ready ??= (async () => {
    const [M, model, shortlist, vocab] = await Promise.all([loadRuntime(), ...Object.values(FILES).map(modelFile)]);
    const memory = (buffer, align) => {
      const mem = new M.AlignedMemory(buffer.byteLength, align);
      mem.getByteArrayView().set(new Int8Array(buffer));
      return mem;
    };
    const vocabs = new M.AlignedMemoryList();
    vocabs.push_back(memory(vocab, 64));
    return {
      M,
      service: new M.BlockingService({ cacheSize: 0 }),
      model: new M.TranslationModel(CONFIG, memory(model, 256), memory(shortlist, 64), vocabs, null),
    };
  })();
  return ready;
}

function translate({ M, service, model }, lines) {
  const input = new M.VectorString(), options = new M.VectorResponseOptions();
  for (const line of lines) {
    input.push_back(line);
    options.push_back({ alignment: false, html: false, qualityScores: false });
  }
  const responses = service.translate(model, input, options);
  const out = lines.map((_, i) => responses.get(i).getTranslatedText().trim());
  input.delete(); options.delete(); responses.delete();
  return out;
}

self.onmessage = async ({ data }) => {
  if (data.type !== 'mt') return;
  try {
    const engine = await load();
    const out = [];
    for (let i = 0; i < data.lines.length; i += BATCH) {
      out.push(...translate(engine, data.lines.slice(i, i + BATCH)));
      post({ type: 'mt', done: out.length, total: data.lines.length });
    }
    post({ type: 'mt-result', lines: out });
  } catch (e) {
    post({ type: 'error', message: String(e?.message || e) });
  }
};
