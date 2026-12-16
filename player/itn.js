// Spelled-out Turkish numbers -> digits ("iki bin yirmi dört" -> "2024").
// A JavaScript port of sedalib/itn.py (Apache-2.0, https://github.com/atasoglu/seda),
// the inverse text normalisation that goes with the seda-v0.2 formatter.
// Conservative on purpose: number words collide with ordinary words
// (bir "a", yüz "face", altı "under", yedi "ate"), so only spans that spell
// one number exactly as the speech model writes it are converted.

const ONES_LIST = ['', 'bir', 'iki', 'üç', 'dört', 'beş', 'altı', 'yedi', 'sekiz', 'dokuz'];
const TENS_LIST = ['', 'on', 'yirmi', 'otuz', 'kırk', 'elli', 'altmış', 'yetmiş', 'seksen', 'doksan'];
const SCALE_LIST = [[1e12, 'trilyon'], [1e9, 'milyar'], [1e6, 'milyon'], [1e3, 'bin']];

const ONES = new Map(ONES_LIST.map((w, i) => [w, i]).filter(([w]) => w));
const TENS = new Map(TENS_LIST.map((w, i) => [w, i * 10]).filter(([w]) => w));
const SCALES = new Map(SCALE_LIST.map(([n, w]) => [w, n]));
const BIG = ['milyon', 'milyar', 'trilyon'];
const WORDS = new Map([...ONES, ...TENS, ['yüz', 100], ...SCALES]);
// Longest first, like Python's stable sort(key=len, reverse=True) over the same insertion order.
const WORDS_BY_LENGTH = [...WORDS.keys()].sort((a, b) => b.length - a.length);
const LONG_WORDS = [...WORDS.keys()].filter((w) => w.length > 2);

const SUFFIXES = new Set(`
de da te ta den dan ten tan e a ye ya i ı u ü yi yı yu yü in ın un ün nin nın nun nün le la yle yla
ler lar lerde larda lerden lardan lere lara leri ları lerin ların lerle larla
si sı su sü sine sına suna süne sini sını sunu sünü sinde sında sunda sünde sinden sından sundan sünden
inde ında unda ünde ine ına una üne ini ını unu ünü inden ından undan ünden
deki daki teki taki ndeki ndaki lik lık luk lük li lı lu lü er ar şer şar
inci ıncı uncu üncü nci ncı ncu ncü
`.split(/\s+/).filter(Boolean));

function under1000(n) {
  const parts = [];
  const h = Math.floor(n / 100), rest = n % 100;
  if (h) parts.push(h === 1 ? 'yüz' : `${ONES_LIST[h]} yüz`);
  const t = Math.floor(rest / 10), o = rest % 10;
  if (t) parts.push(TENS_LIST[t]);
  if (o) parts.push(ONES_LIST[o]);
  return parts.join(' ');
}

/** Spoken Turkish for a non-negative integer, as the model writes it: "iki bin yirmi dört". */
function numberToWords(n) {
  if (n === 0) return 'sıfır';
  const words = [];
  for (const [scale, name] of SCALE_LIST) {
    const q = Math.floor(n / scale);
    n %= scale;
    if (q) words.push(scale === 1000 && q === 1 ? name : `${under1000(q)} ${name}`);
  }
  if (n) words.push(under1000(n));
  return words.filter(Boolean).join(' ');
}

/** Number word (+ allowed suffix) -> [word, suffix], else null. "dörd-" is a softened "dört". */
function splitWord(w) {
  if (WORDS.has(w)) return [w, ''];
  for (const base of WORDS_BY_LENGTH) {
    const stem = base === 'dört' && w.startsWith('dörd') ? 'dörd' : base;
    const suf = w.slice(stem.length);
    if (w.startsWith(stem) && SUFFIXES.has(suf)) {
      if (stem === 'dört' && 'aeıioöuü'.includes(suf[0])) return null;
      return [base, suf];
    }
  }
  return null;
}

function looksNumeric(w) {
  return LONG_WORDS.some((b) => w.startsWith(b)) && splitWord(w) === null;
}

/** The integer if the words spell it exactly the way numberToWords writes it, else null. */
function value(words) {
  let total = 0, group = 0;
  for (const w of words) {
    if (SCALES.has(w)) { total += (group || 1) * SCALES.get(w); group = 0; }
    else if (w === 'yüz') group = (group || 1) * 100;
    else group += WORDS.get(w);
  }
  const n = total + group;
  if (n >= 1e15) return null; // beyond "999 trilyon" (the Python original raises here)
  return n && numberToWords(n).split(' ').join('|') === words.join('|') ? n : null;
}

/** Longest number span starting at i -> [end, words, suffix], or null. `small`: no yüz/bin/scales. */
function numberAt(toks, i, allowSingle, small = false) {
  const vocab = small ? new Map([...ONES, ...TENS]) : WORDS;
  let j = i;
  while (j < toks.length && vocab.has(toks[j])) j++;
  for (let end = Math.min(j + 1, toks.length); end > i; end--) {
    const sp = splitWord(toks[end - 1]);
    if (sp === null || (small && !vocab.has(sp[0]))) continue;
    const [base, suf] = sp;
    const words = [...toks.slice(i, end - 1), base];
    if (value(words) === null) continue;
    if (end === j && end < toks.length && looksNumeric(toks[end])) return null; // unknown suffix on the next number word
    if (words.length === 1 && !(allowSingle || (TENS.has(base) && base !== 'on'))) continue;
    return [end, words, suf];
  }
  return null;
}

const digits = (n) => (n >= 10000 ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.') : String(n));

function render(words, suf) {
  const last = words[words.length - 1];
  if (BIG.includes(last) && words.length > 1) return `${digits(value(words.slice(0, -1)))} ${last}${suf}`;
  return digits(value(words)) + (suf ? `'${suf}` : '');
}

/** Write the numbers of a spoken-form transcript as digits. */
export function itn(text) {
  const toks = text.split(/\s+/).filter(Boolean);
  const out = [];
  let i = 0;
  while (i < toks.length) {
    const pct = toks[i] === 'yüzde';
    const start = pct ? i + 1 : i;
    let m = numberAt(toks, start, pct);
    if (!m && start + 1 < toks.length && toks[start + 1] === 'virgül') m = numberAt(toks, start, true);
    if (!m) { out.push(toks[i]); i++; continue; }
    let [end, words, suf] = m;
    let r = render(words, suf);
    const f = !suf && !BIG.includes(words[words.length - 1]) && end + 1 < toks.length && toks[end] === 'virgül'
      ? numberAt(toks, end + 1, true, true) : null;
    if (f) {
      const [fend, fwords, fsuf] = f;
      r = `${r},${value(fwords)}`;
      end = fend;
      if (fsuf) r += `'${fsuf}`;
      else if (end < toks.length) {
        const b = splitWord(toks[end]);
        if (b && BIG.includes(b[0])) { r = `${r} ${toks[end]}`; end++; }
      }
    }
    out.push((pct ? '%' : '') + r);
    i = end;
  }
  return out.join(' ');
}
