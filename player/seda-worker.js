// On-device Turkish speech recognition with the seda models (atasoglu,
// CC BY-SA 4.0) running in sherpa-onnx's WebAssembly build (Apache-2.0).
// A classic worker, because the sherpa-onnx build expects a global `Module`.
// seda-pool.js runs several of these side by side and hands them the model
// files and the compiled engine, so each is downloaded only once.
//
// Messages in:  {type: 'init', wasm: WebAssembly.Module, files: [Blob × 4]}
//               {type: 'decode', id, samples: Float32Array (16 kHz mono)}
// Messages out: {type: 'ready'} · {type: 'decoded', id, words: [{text, time}]} (time in seconds)
//               {type: 'error', message}

const VENDOR = new URL('vendor/sherpa-onnx/', self.location.href).href;
const RATE = 16000;
// The model consumes whole blocks of 5.12 s and needs a little audio beyond
// each block. Anything shorter than a full block is never decoded, so the end
// is padded with silence up to the next block and no further.
const BLOCK_SEC = 5.12, LOOKAHEAD_SEC = 0.25, TAIL_SEC = 0.4;

const post = (m) => self.postMessage(m);
let recognizer = null;

function loadRuntime(wasm) {
  return new Promise((resolve, reject) => {
    self.Module = {
      locateFile: (path) => VENDOR + path,
      // The release bundles an English model package; hand it an empty one
      // so it is never downloaded, and write the Turkish model files instead.
      getPreloadedPackage: () => new ArrayBuffer(0),
      instantiateWasm: (imports, done) => {
        WebAssembly.instantiate(wasm, imports).then((instance) => done(instance, wasm), reject);
        return {};
      },
      onRuntimeInitialized: () => resolve(self.Module),
      onAbort: (what) => reject(new Error(`The speech engine could not start (${what}).`)),
      print: () => {},
      printErr: () => {},
    };
    try {
      importScripts(VENDOR + 'sherpa-onnx-wasm-main-asr.js', VENDOR + 'sherpa-onnx-asr.js');
    } catch (e) {
      reject(e);
    }
  });
}

async function init({ wasm, files }) {
  const [Module, ...data] = await Promise.all([loadRuntime(wasm), ...files.map((f) => f.arrayBuffer())]);
  ['encoder.onnx', 'decoder.onnx', 'joiner.onnx', 'tokens.txt'].forEach((name, i) => {
    // The empty English package leaves placeholders under the same names.
    try { Module.FS_unlink('/' + name); } catch { /* not there */ }
    Module.FS_createDataFile('/', name, new Uint8Array(data[i]), true, true, true);
  });
  recognizer = self.createOnlineRecognizer(Module, {
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: '/encoder.onnx', decoder: '/decoder.onnx', joiner: '/joiner.onnx' },
      paraformer: { encoder: '', decoder: '' },
      zipformer2Ctc: { model: '' },
      nemoCtc: { model: '' },
      toneCtc: { model: '' },
      tokens: '/tokens.txt',
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
      modelType: '',
      modelingUnit: '',
      bpeVocab: '',
    },
    decodingMethod: 'modified_beam_search',
    maxActivePaths: 4,
    enableEndpoint: 0,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.2,
    rule3MinUtteranceLength: 20,
    hotwordsFile: '',
    hotwordsScore: 1.5,
    ctcFstDecoderConfig: { graph: '', maxActive: 3000 },
    ruleFsts: '',
    ruleFars: '',
  });
  // The files were copied into the recognizer; free the virtual disk's copy.
  for (const name of ['encoder.onnx', 'decoder.onnx', 'joiner.onnx']) {
    try { Module.FS_unlink('/' + name); } catch { /* harmless */ }
  }
}

/** Word-piece tokens with times → whole words with the time each one starts. */
function toWords({ tokens = [], timestamps = [] }) {
  const words = [];
  tokens.forEach((token, i) => {
    const starts = /^[\s\u2581]/.test(token);
    const text = token.replace(/[\s\u2581]+/g, '');
    if (starts || !words.length) words.push({ text, time: timestamps[i] ?? 0 });
    else words[words.length - 1].text += text;
  });
  // The engine always reports 0 for the very first token, however late the
  // speech begins; the token after it has the right time.
  if (words.length && tokens.length > 1) words[0].time = timestamps[1] ?? 0;
  return words.filter((w) => w.text);
}

function decode(samples) {
  const stream = recognizer.createStream();
  try {
    const sec = samples.length / RATE;
    const target = Math.ceil((sec + TAIL_SEC) / BLOCK_SEC) * BLOCK_SEC + LOOKAHEAD_SEC;
    stream.acceptWaveform(RATE, samples);
    stream.acceptWaveform(RATE, new Float32Array(Math.round((target - sec) * RATE)));
    stream.inputFinished();
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    return toWords(recognizer.getResult(stream));
  } finally {
    stream.free();
  }
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      await init(data);
      post({ type: 'ready' });
    } else if (data.type === 'decode') {
      post({ type: 'decoded', id: data.id, words: decode(data.samples) });
    }
  } catch (e) {
    post({ type: 'error', message: e?.message || `${e?.name || e}${e?.errno ? ` ${e.errno}` : ''}` });
  }
};
