// Audio helpers shared by the page and the speech worker: splitting at quiet
// moments, WAV encoding, cleaning Whisper output and writing SRT files.

export const RATE = 16000;

/** Root-mean-square energy of each `frameSec` frame. */
function frameEnergy(samples, rate, frameSec = 0.02) {
  const size = Math.max(1, Math.round(rate * frameSec));
  const out = new Float32Array(Math.ceil(samples.length / size));
  for (let f = 0; f < out.length; f++) {
    let sum = 0;
    const end = Math.min(samples.length, (f + 1) * size);
    for (let i = f * size; i < end; i++) sum += samples[i] * samples[i];
    out[f] = Math.sqrt(sum / Math.max(1, end - f * size));
  }
  return { energy: out, size };
}

/**
 * Splits audio into blocks of at most `maxSec`, cutting each block at the
 * quietest moment within the last `windowSec` so words are not cut in half.
 * Returns `[{start, end}]` in samples.
 */
export function splitAtQuiet(samples, rate, maxSec, windowSec = 5) {
  const { energy, size } = frameEnergy(samples, rate);
  const blocks = [];
  let start = 0;
  const max = Math.round(maxSec * rate);
  while (samples.length - start > max) {
    const hi = Math.floor((start + max) / size);
    const lo = Math.max(Math.floor(start / size) + 1, hi - Math.round(windowSec * rate / size));
    let best = hi;
    for (let f = lo; f <= hi && f < energy.length; f++) if (energy[f] < energy[best]) best = f;
    const cut = Math.min(samples.length, best * size);
    blocks.push({ start, end: cut });
    start = cut;
  }
  if (samples.length > start) blocks.push({ start, end: samples.length });
  return blocks;
}

/** Loudness of the background and of the speech in `frames`, and the level that separates them. */
function speechLevels(frames) {
  const sorted = Float32Array.from(frames).sort();
  const noise = sorted[Math.floor(sorted.length * 0.1)];
  const peak = sorted[Math.floor(sorted.length * 0.95)];
  return { noise, peak, threshold: noise + (peak - noise) * 0.12 };
}

/** Runs of frames for which `isLoud(frame)` holds, joined across pauses shorter than `pauseFrames`. */
function loudRuns(from, to, pauseFrames, isLoud) {
  const runs = [];
  let begin = -1, quiet = 0;
  for (let f = from; f <= to; f++) {
    if (f < to && isLoud(f)) {
      if (begin < 0) begin = f;
      quiet = 0;
    } else if (begin >= 0) {
      quiet++;
      if (quiet >= pauseFrames || f === to) {
        runs.push({ start: begin, end: f - quiet + 1 });
        begin = -1; quiet = 0;
      }
    }
  }
  return runs;
}

/**
 * Whether a voice sounds at sample `at`: the wave repeats at the pitch of a
 * voice (70 to 400 Hz). Hiss, wind, breaths and clicks do not repeat, and a
 * low rumble has no peak of its own within that range.
 */
function isVoiced(samples, rate, at) {
  const step = Math.max(1, Math.round(rate / 8000)), r = rate / step;
  const size = Math.round(r * 0.04), minLag = Math.floor(r / 400), maxLag = Math.ceil(r / 70);
  const x = new Float32Array(size + maxLag + 1);
  if (at + x.length * step > samples.length) return false;
  let mean = 0;
  for (let i = 0; i < x.length; i++) {
    for (let k = 0; k < step; k++) x[i] += samples[at + i * step + k];
    mean += x[i] / x.length;
  }
  for (let i = 0; i < x.length; i++) x[i] -= mean;
  let lag = minLag - 1, own = 1e-12, shifted = 1e-12; // energy of the frame and of the frame `lag` later
  for (let i = 0; i < size; i++) { own += x[i] * x[i]; shifted += x[i + lag] * x[i + lag]; }
  let before = 1, last = 1; // similarity at the two previous lags
  for (; lag <= maxLag; lag++) {
    let both = 0;
    for (let i = 0; i < size; i++) both += x[i] * x[i + lag];
    const now = both / Math.sqrt(own * Math.max(shifted, 1e-12));
    if (lag > minLag && last > 0.7 && last >= before && last > now) return true;
    before = last; last = now;
    shifted += x[lag + size] * x[lag + size] - x[lag] * x[lag];
  }
  return false;
}

/**
 * Finds speech that is much quieter than the rest of the recording: the parts
 * without clear speech are searched again with levels of their own, so a loud
 * neighbour cannot hide them. What turns up there is often only background
 * sound, so it has to stand out from its surroundings and contain a voice.
 */
function findQuietSpeech(samples, rate, energy, size, threshold, pauseFrames) {
  const n = energy.length, frames = (sec) => Math.round(sec * rate / size);
  const found = new Uint8Array(n), clear = new Uint8Array(n);
  const voice = new Int8Array(n); // 1 voiced, -1 not, 0 not checked yet
  const hasVoice = (f) => (voice[f] ||= isVoiced(samples, rate, f * size) ? 1 : -1) > 0;
  // Runs that barely reach the threshold can be the loudest syllables of a
  // quiet passage, so only clearly louder ones are left out of the search.
  const markClear = (runs, level) => {
    let any = false;
    for (const { start, end } of runs) {
      if (energy.subarray(start, end).some((e) => e > level * 3)) { clear.fill(1, start, end); any = true; }
    }
    return any;
  };
  markClear(loudRuns(0, n, pauseFrames, (f) => energy[f] > threshold), threshold);
  const span = frames(10), margin = frames(0.2), shortest = frames(1);
  // Each round can uncover speech that is quieter still.
  for (let round = 0, more = true; more && round < 4; round++) {
    more = false;
    for (const gap of loudRuns(0, n, 1, (f) => !clear[f])) {
      // Loud speech fades out into the gap; that must not count as its level.
      const from = gap.start && gap.start + margin, to = gap.end < n ? gap.end - margin : n;
      for (let at = from; to - at >= shortest; at += span / 2) {
        const end = Math.min(to, at + span);
        const heard = energy.subarray(at, end).filter((e) => e > 1e-5); // not digital silence
        if (heard.length >= frames(0.5)) {
          const { noise, peak, threshold: level } = speechLevels(heard);
          // Counts the frames of a run above `floor`, and the voiced ones. Every other
          // frame is enough, and always the same ones, so none is checked twice.
          const count = (run, floor) => {
            const n = { all: 0, voiced: 0 };
            for (let f = run.start + run.start % 2; f < run.end; f += 2) {
              if (energy[f] > floor) { n.all++; if (hasVoice(f)) n.voiced++; }
            }
            return n;
          };
          // Vowels are the loud part of speech, so the louder half of the range
          // must mostly be voiced. Room tone can hum a little, but not there.
          const vowel = Math.sqrt(noise * peak);
          let all = 0, voiced = 0;
          const runs = peak < noise * 4 ? [] : loudRuns(at, end, pauseFrames, (f) => energy[f] > level).filter((run) => {
            const loud = count(run, vowel);
            if (loud.voiced * 2 < frames(0.2) || loud.voiced * 2 < loud.all) return false;
            const whole = count(run, level);
            all += whole.all; voiced += whole.voiced;
            return true;
          });
          // Speech also has sounds like s, t and k; music and tones do not.
          if (voiced < all * 0.93) {
            for (const { start, end: stop } of runs) found.fill(1, start, stop);
            if (markClear(runs, level)) more = true;
          }
        }
        if (end === to) break;
      }
    }
  }
  return found;
}

/**
 * Finds stretches of speech separated by pauses of at least `minPauseSec`,
 * each at most `maxSec` long. Used for providers that return text without
 * timestamps: each stretch becomes one subtitle line. `peak` is how loud a
 * stretch is, `quiet` whether it was confirmed to be speech quieter than the rest.
 */
export function speechPieces(samples, rate, maxSec = 12, minPauseSec = 0.35) {
  const { energy, size } = frameEnergy(samples, rate);
  if (!energy.length) return [];
  const { threshold } = speechLevels(energy);
  const pauseFrames = Math.round(minPauseSec * rate / size);
  const quiet = findQuietSpeech(samples, rate, energy, size, threshold, pauseFrames);
  const pieces = loudRuns(0, energy.length, pauseFrames, (f) => energy[f] > threshold || quiet[f])
    .map(({ start, end }) => ({ start: start * size, end: Math.min(samples.length, end * size) }));
  // Long stretches are split again at their quietest points.
  const out = [];
  for (const p of pieces) {
    const pad = Math.round(0.15 * rate);
    const s = Math.max(0, p.start - pad), e = Math.min(samples.length, p.end + pad);
    if ((e - s) / rate <= maxSec) { out.push({ start: s, end: e }); continue; }
    for (const b of splitAtQuiet(samples.subarray(s, e), rate, maxSec, Math.min(4, maxSec / 3))) {
      out.push({ start: s + b.start, end: s + b.end });
    }
  }
  return out.filter((p) => p.end - p.start > rate * 0.3).map(({ start, end }) => {
    const from = Math.floor(start / size), to = Math.ceil(end / size);
    const confirmed = quiet.subarray(from, to).reduce((sum, q) => sum + q, 0);
    return { start, end, peak: speechLevels(energy.subarray(from, to)).peak, quiet: confirmed > (to - from) / 2 };
  });
}

/**
 * Whether one of two stretches is a quiet voice next to a much louder one
 * (12 dB). Clicks and breaths are far quieter than speech too, but they are
 * not confirmed as quiet speech and must not separate anything.
 */
const otherVoice = (a, b) => (a.quiet || b.quiet) && Math.max(a.peak, b.peak) > 4 * Math.min(a.peak, b.peak);

/**
 * Stretches of speech that each become one subtitle line: at most `maxSec`
 * long, with stretches separated by short pauses joined, so a line reads (and
 * translates) as a phrase rather than a fragment.
 */
export function subtitlePieces(samples, rate = RATE, maxSec = 8) {
  const pieces = [];
  for (const p of speechPieces(samples, rate, maxSec)) {
    const last = pieces[pieces.length - 1];
    if (last && p.start - last.end < 0.7 * rate && p.end - last.start <= maxSec * rate && !otherVoice(last, p)) {
      last.end = p.end;
      last.peak = Math.max(last.peak, p.peak);
      last.quiet ||= p.quiet;
    } else pieces.push({ ...p });
  }
  return pieces;
}

/**
 * Groups neighbouring pieces into windows of at most `maxSec` for the speech
 * model, which is faster and more accurate on longer audio. A long pause
 * starts a new window, so silence and music are not decoded. So does a jump in
 * loudness: the model ignores a quiet voice in the same window as a loud one.
 */
export function speechWindows(pieces, rate = RATE, maxSec = 20, maxPauseSec = 3) {
  const windows = [];
  for (const p of pieces) {
    const w = windows[windows.length - 1];
    if (w && p.end - w.start <= maxSec * rate && p.start - w.end <= maxPauseSec * rate && !w.pieces.some((q) => otherVoice(q, p))) { w.end = p.end; w.pieces.push(p); }
    else windows.push({ start: p.start, end: p.end, pieces: [p] });
  }
  return windows;
}

/** Shares the timed words of one decoded window among its pieces. */
export function wordsToLines(words, window, rate = RATE, lagSec = 0) {
  const lines = window.pieces.map((p) => ({ start: p.start / rate, end: p.end / rate, words: [] }));
  let k = 0;
  for (const w of words) {
    const t = window.start / rate + w.time - lagSec;
    while (k + 1 < lines.length && t >= lines[k + 1].start) k++;
    lines[k].words.push(w.text);
  }
  // Spoken-form lowercase output: capitalise the start of each line.
  return lines.filter((l) => l.words.length).map(({ start, end, words: ws }) => {
    const text = ws.join(' ');
    return { start, end, text: text.charAt(0).toLocaleUpperCase('tr') + text.slice(1) };
  });
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples, rate = RATE) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// Phrases Whisper is known to invent over silence or music in Turkish audio.
const HALLUCINATION = /^(altyaz[ıi]\b.*|.*abone ol.*|izledi[ğg]iniz i[çc]in te[şs]ekk[üu]r ederim\.?|\[.*\]|\(.*\)|♪+|\.+|-+)$/i;

/**
 * Cleans timed segments: trims text, drops empty and invented lines, repairs
 * missing or overlapping times, and splits long segments at sentence ends.
 */
export function tidySegments(segments, totalSec) {
  const out = [];
  for (const seg of segments) {
    const text = (seg.text || '').replace(/\s+/g, ' ').trim();
    if (!text || HALLUCINATION.test(text)) continue;
    let start = Number.isFinite(seg.start) ? seg.start : (out.at(-1)?.end ?? 0);
    let end = Number.isFinite(seg.end) && seg.end > start ? seg.end : Math.min(totalSec, start + Math.max(1.5, text.length / 14));
    if (out.length && start < out.at(-1).end) start = out.at(-1).end;
    if (end <= start) end = start + 0.5;
    // Split long segments at sentence ends, sharing time by character count.
    const parts = end - start > 8 ? text.split(/(?<=[.!?…])\s+(?=\S)/) : [text];
    if (parts.length > 1) {
      const total = parts.reduce((n, p) => n + p.length, 0);
      let t = start;
      for (const p of parts) {
        const d = (end - start) * (p.length / total);
        out.push({ start: t, end: t + d, text: p });
        t += d;
      }
    } else {
      out.push({ start, end, text });
    }
  }
  // Drop an immediately repeated line (a Whisper loop).
  return out.filter((s, i) => i === 0 || s.text !== out[i - 1].text);
}

function srtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

/** SRT text for one field (`tr` or `en`) of `[{start, end, tr, en}]`. */
export function toSrt(cues, field) {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c[field] || ''}\n`).join('\n');
}

// ───────────────────────────── decoding ─────────────────────────────

const decodeCache = { key: null, promise: null };

/**
 * Decodes the audio track of a lesson source (`{kind: 'file', file}` or
 * `{kind: 'url', url}`) to 16 kHz mono. The result for the open lesson is
 * cached, so the waveform view and Auto subtitles share one decode. Treat the
 * returned array as read-only.
 */
export function decodeAudio(src, signal) {
  const key = src.key || src.url || (src.file && src.file.name);
  if (decodeCache.key === key && decodeCache.promise) return decodeCache.promise;
  const promise = decodeUncached(src, signal);
  decodeCache.key = key;
  decodeCache.promise = promise;
  promise.catch(() => { if (decodeCache.promise === promise) { decodeCache.key = null; decodeCache.promise = null; } });
  return promise;
}

async function decodeUncached(src, signal) {
  let bytes;
  if (src.kind === 'file') {
    bytes = await src.file.arrayBuffer();
  } else {
    let res;
    try { res = await fetch(src.url, { signal }); } catch (e) {
      if (signal && signal.aborted) throw e;
      const err = new Error('The site hosting this file does not let other websites read it (CORS), so its sound cannot be analysed here. Download it and choose it as a file instead.');
      err.code = 'cors';
      throw err;
    }
    if (!res.ok) throw new Error(`Could not download the file for analysis (HTTP ${res.status}).`);
    bytes = await res.arrayBuffer();
  }
  if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ac = new Ctx({ sampleRate: RATE });
  let decoded;
  try {
    decoded = await ac.decodeAudioData(bytes);
  } catch {
    throw new Error('The browser could not read the audio track of this file. Try an .mp4, .webm, .mp3, .ogg or .wav file.');
  } finally {
    ac.close();
  }
  if (decoded.numberOfChannels === 1) return decoded.getChannelData(0).slice();
  const out = new Float32Array(decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const ch = decoded.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / decoded.numberOfChannels;
  }
  return out;
}
