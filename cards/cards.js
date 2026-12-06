// Cards: Anki-style flashcards for Wiktionary's 10,000 most frequent Turkish
// words (turkish_10k.tsv, built by tools/fetch_wordlist.py). Meanings come
// from the Player's offline dictionary (Rust/WASM, src/player/lookup.rs).
// Progress is kept in localStorage and can be saved to / loaded from JSON;
// the Anki button writes a text file Anki imports directly.
import init, { PlayerDictionary } from '../pkg/turkish_grammar_map.js';
import { Modal, trackHudHeight } from '../ui.js';

const $ = (id) => document.getElementById(id);
const STORE_KEY = 'trlearn.cards';
const FORMAT = 'turkce-dilbilgisi.cards';
const VERSION = 1;
const SOURCE = 'https://en.wiktionary.org/wiki/Wiktionary:Frequency_lists/Turkish_WordList_10K';
const DAY = 86_400_000;
const AGAIN_GAP = 3;        // ✗ comes back after this many other cards
const HEARD_GAP = 8;        // ? comes back after this many other cards
const KNOWN_NEW_DAYS = 30;  // ✓ on a word seen for the first time
const UNDO_LIMIT = 20;
const RATINGS = ['never', 'heard', 'known'];
const TAG = { never: 'never-known', heard: 'heard-before', known: 'understood' };
const KIND = { new: 'NEW', again: 'AGAIN', review: 'REVIEW' };

const state = {
  list: [],          // [{ rank, word, count }], most frequent first
  index: new Map(),  // rank -> position in list
  cards: {},         // rank -> { rating, reps, interval, lapses, due, last } (times in ms)
  next: 0,           // position in list of the next new word
  queue: [],         // [{ rank, at }]: show again this session once `answered` reaches `at`
  answered: 0,
  current: null,     // { rank, kind: 'new' | 'again' | 'review' }
  flipped: false,
  pending: null,     // the ✗ / ? answer whose meaning is on screen, waiting for Next
  undo: [],
  dict: null,
  dictReady: null,
  dictError: '',
  pendingLoad: null,
};

// ───────────────────────────── helpers ─────────────────────────────

const fmt = (n) => Number(n).toLocaleString('en-US');
const trLower = (s) => s.replace(/İ/g, 'i').replace(/I/g, 'ı').toLowerCase();
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
const isoDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const wiktionary = (word) => `https://en.wiktionary.org/wiki/${encodeURIComponent(word)}#Turkish`;
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const oneLine = (s) => String(s).replace(/[\t\r\n]+/g, ' ');
const ratedCount = () => Object.keys(state.cards).length;
const itemAt = (rank) => state.list[state.index.get(rank)];
const nextRank = () => (state.next < state.list.length ? state.list[state.next].rank : (state.list.at(-1)?.rank ?? 0) + 1);

let toastTimer = 0;
function toast(text, action, onAction, ms = 5000) {
  const t = $('toast'), b = $('toast-action');
  $('toast-text').textContent = text;
  b.hidden = !action;
  b.textContent = action || '';
  b.onclick = action ? () => { t.hidden = true; onAction(); } : null;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function download(name, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ───────────────────────────── data ─────────────────────────────

async function loadList() {
  const res = await fetch('turkish_10k.tsv');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const list = [];
  for (const line of (await res.text()).split('\n')) {
    const [rank, word, count] = line.trim().split('\t');
    if (word) list.push({ rank: Number(rank), word, count: Number(count) || 0 });
  }
  state.list = list;
  state.index = new Map(list.map((it, i) => [it.rank, i]));
}

function ensureDict() {
  if (!state.dictReady) {
    state.dictReady = init()
      .then(() => fetch('../player/tr_en_dictionary.tsv'))
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
      .then((tsv) => { state.dict = new PlayerDictionary(tsv); return state.dict; })
      .catch((e) => { state.dictReady = null; state.dictError = e.message; throw e; });
  }
  return state.dictReady;
}

/** English meaning of a list word, or null. Bare imperatives (getir, bul)
 *  are not headwords, so the infinitive (getirmek, bulmak) is tried too. */
function meaningOf(word) {
  if (!state.dict) return null;
  const found = JSON.parse(state.dict.lookup(word));
  if (found) return { translation: found.translation, note: found.note };
  if (!/^[a-zçğıöşüâîû]+$/.test(word)) return null;
  const last = word.match(/[aeıioöuüâîû]/g)?.at(-1);
  if (!last) return null;
  const infinitive = word + ('aıouâû'.includes(last) ? 'mak' : 'mek');
  const inf = JSON.parse(state.dict.lookup(infinitive));
  if (!inf) return null;
  return { translation: inf.translation, note: inf.note ? `imperative of ${infinitive} · ${inf.note}` : `imperative of ${infinitive}` };
}

// ───────────────────────────── storage ─────────────────────────────

let storageWarned = false;
function persist() {
  const data = { nextRank: nextRank(), cards: state.cards, queue: state.queue, answered: state.answered, day: isoDay() };
  try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); }
  catch {
    if (!storageWarned) toast('This browser is not keeping your progress (storage is blocked or full). Use Save to keep a copy.', null, null, 8000);
    storageWarned = true;
  }
}

function positionFor(rank) {
  const i = state.list.findIndex((it) => it.rank >= rank);
  return i < 0 ? state.list.length : i;
}

function restore() {
  let data = null;
  try { data = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { data = null; }
  if (!data || typeof data !== 'object') return;
  state.cards = {};
  for (const [rank, c] of Object.entries(data.cards || {})) {
    if (state.index.has(Number(rank)) && RATINGS.includes(c?.rating)) state.cards[rank] = c;
  }
  state.next = positionFor(Number(data.nextRank) || 1);
  // Cards waiting to come back belong to one sitting; on a new day they are simply due.
  if (data.day === isoDay() && Array.isArray(data.queue)) {
    state.queue = data.queue.filter((q) => state.cards[q.rank]);
    state.answered = Number(data.answered) || 0;
  }
}

// ───────────────────────────── scheduling ─────────────────────────────

function skipRated() {
  while (state.next < state.list.length && state.cards[state.list[state.next].rank]) state.next++;
}

function dueNow() {
  const now = Date.now();
  const queued = new Set(state.queue.map((q) => q.rank));
  return Object.entries(state.cards)
    .filter(([rank, c]) => c.due <= now && !queued.has(Number(rank)))
    .map(([rank, c]) => ({ rank: Number(rank), due: c.due }))
    .sort((a, b) => a.due - b.due || a.rank - b.rank);
}

function pickNext() {
  const byTurn = [...state.queue].sort((a, b) => a.at - b.at);
  if (byTurn[0] && byTurn[0].at <= state.answered) return { rank: byTurn[0].rank, kind: 'again' };
  const due = dueNow();
  if (due.length) return { rank: due[0].rank, kind: 'review' };
  skipRated();
  if (state.next < state.list.length) return { rank: state.list[state.next].rank, kind: 'new' };
  if (byTurn[0]) return { rank: byTurn[0].rank, kind: 'again' };
  return null;
}

function snapshot() {
  const { rank, kind } = state.current;
  return {
    rank, kind,
    card: state.cards[rank] ? { ...state.cards[rank] } : null,
    next: state.next, queue: state.queue.map((q) => ({ ...q })), answered: state.answered,
  };
}

function answer(rating) {
  if (!state.current) return;
  if (state.pending) {
    if (rating === state.pending) return advance();
    undo({ quiet: true });           // changed their mind after seeing the meaning
    state.flipped = true;
  }
  const { rank, kind } = state.current;
  state.undo.push(snapshot());
  if (state.undo.length > UNDO_LIMIT) state.undo.shift();

  const old = state.cards[rank];
  const c = old ? { ...old } : { rating: null, reps: 0, interval: 0, lapses: 0, due: 0, last: 0 };
  state.queue = state.queue.filter((q) => q.rank !== rank);
  if (rating === 'never') {
    if (old) c.lapses++;
    c.interval = 1;
    state.queue.push({ rank, at: state.answered + 1 + AGAIN_GAP });
  } else if (rating === 'heard') {
    c.interval = kind === 'review' && c.interval > 1 ? Math.max(2, Math.round(c.interval * 1.2)) : 1;
    if (kind !== 'again') state.queue.push({ rank, at: state.answered + 1 + HEARD_GAP });
  } else {
    // Back again in the same sitting: keep the interval the ✗ / ? answer set.
    c.interval = !old ? KNOWN_NEW_DAYS : kind === 'again' ? Math.max(1, c.interval) : Math.max(3, Math.round(c.interval * 2.5));
  }
  c.rating = rating;
  c.reps++;
  c.last = Date.now();
  c.due = startOfToday() + c.interval * DAY;
  state.cards[rank] = c;
  if (kind === 'new') { state.next = state.index.get(rank) + 1; skipRated(); }
  state.answered++;
  persist();
  flash(rating);

  if (rating !== 'known' && !state.flipped) {
    state.pending = rating;
    state.flipped = true;
    render();
  } else {
    advance();
  }
}

function advance() {
  state.pending = null;
  state.flipped = false;
  state.current = pickNext();
  render();
  const active = document.activeElement;
  if (active && active.closest?.('.answers, .next-row, .card')) $('card').focus({ preventScroll: true });
}

function undo({ quiet = false } = {}) {
  const s = state.undo.pop();
  if (!s) { if (!quiet) toast('Nothing to undo.'); return; }
  if (s.card) state.cards[s.rank] = s.card; else delete state.cards[s.rank];
  state.next = s.next;
  state.queue = s.queue;
  state.answered = s.answered;
  state.current = { rank: s.rank, kind: s.kind };
  state.pending = null;
  state.flipped = false;
  persist();
  if (!quiet) render();
}

function flip() {
  if (!state.current) return;
  if (state.pending) return advance();
  state.flipped = true;
  render();
}

let flashTimer = 0;
function flash(rating) {
  const card = $('card');
  card.dataset.flash = rating;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { delete card.dataset.flash; }, 450);
}

// ───────────────────────────── rendering ─────────────────────────────

function counts() {
  const n = { never: 0, heard: 0, known: 0 };
  for (const c of Object.values(state.cards)) n[c.rating]++;
  return n;
}

function renderStats() {
  const n = counts();
  const done = state.next >= state.list.length;
  $('st-next').textContent = done ? 'end of list' : `#${fmt(nextRank())}`;
  $('st-due').textContent = fmt(dueNow().length + state.queue.length);
  $('st-never').textContent = fmt(n.never);
  $('st-heard').textContent = fmt(n.heard);
  $('st-known').textContent = fmt(n.known);
  const pct = state.list.length ? Math.round((state.next / state.list.length) * 1000) / 10 : 0;
  $('bar-fill').style.width = `${pct}%`;
  $('bar').setAttribute('aria-valuenow', String(pct));
  $('bar').title = `${pct}% of the list`;
}

function renderMeaning(word) {
  const meaning = $('card-meaning');
  meaning.classList.remove('missing');
  $('card-note').textContent = '';
  if (!state.dict) {
    meaning.textContent = state.dictError ? `The dictionary could not be loaded (${state.dictError}).` : 'Looking up…';
    if (state.dictError) meaning.classList.add('missing');
    else ensureDict().then(() => { if (state.flipped && itemAt(state.current?.rank)?.word === word) renderMeaning(word); }, () => renderMeaning(word));
    return;
  }
  const m = meaningOf(word);
  if (!m) {
    meaning.textContent = 'Not in the offline dictionary. It may be a name, slang or an English word; the Wiktionary link may help.';
    meaning.classList.add('missing');
    return;
  }
  meaning.textContent = m.translation;
  $('card-note').textContent = m.note;
}

function render() {
  renderStats();
  const cur = state.current;
  const card = $('card');
  card.classList.toggle('done', !cur);
  document.querySelectorAll('.ans').forEach((b) => {
    b.disabled = !cur;
    b.setAttribute('aria-pressed', String(b.dataset.rating === state.pending));
  });
  $('btn-undo').disabled = !state.undo.length;
  $('next-row').hidden = !state.pending;

  if (!cur) {
    $('card-rank').textContent = '';
    $('card-kind').textContent = '';
    $('card-count').textContent = '';
    $('card-word').textContent = state.list.length ? 'You have been through the whole list' : $('card-word').textContent;
    $('card-back').hidden = false;
    $('card-meaning').classList.remove('missing');
    $('card-meaning').textContent = state.list.length ? doneText() : '';
    $('card-note').textContent = '';
    $('card-wikt').hidden = true;
    $('btn-flip').hidden = true;
    return;
  }
  const item = itemAt(cur.rank);
  $('card-rank').textContent = `#${fmt(cur.rank)} of 10,000`;
  const kind = $('card-kind');
  kind.textContent = KIND[cur.kind];
  kind.className = `card-kind ${cur.kind}`;
  $('card-count').textContent = `${fmt(item.count)}×`;
  $('card-count').title = `${fmt(item.count)} times in 92 million words of film subtitles`;
  $('card-word').textContent = item.word;
  $('card-back').hidden = !state.flipped;
  $('btn-flip').hidden = state.flipped;
  const wikt = $('card-wikt');
  wikt.hidden = false;
  wikt.href = wiktionary(item.word);
  if (state.flipped) renderMeaning(item.word);
}

function doneText() {
  const upcoming = Object.values(state.cards).filter((c) => c.due > Date.now());
  if (!upcoming.length) return 'Every word in the list has an answer.';
  const soonest = Math.min(...upcoming.map((c) => c.due));
  const days = Math.max(1, Math.round((soonest - startOfToday()) / DAY));
  const n = upcoming.filter((c) => c.due === soonest).length;
  return `Nothing is due now. ${fmt(n)} word${n === 1 ? '' : 's'} come${n === 1 ? 's' : ''} back ${days === 1 ? 'tomorrow' : `in ${days} days`}.`;
}

// ───────────────────────────── save / load ─────────────────────────────

async function saveFile() {
  if (!ratedCount() && state.next === 0) { toast('Answer a few cards first: there is nothing to save yet.'); return; }
  try { await ensureDict(); } catch { /* save without meanings */ }
  const cards = Object.entries(state.cards)
    .map(([rank, c]) => {
      const item = itemAt(Number(rank));
      const m = meaningOf(item.word);
      return {
        rank: Number(rank), word: item.word, meaning: m?.translation ?? '', note: m?.note ?? '',
        rating: c.rating, reps: c.reps, interval: c.interval, lapses: c.lapses,
        due: new Date(c.due).toISOString(), lastReviewed: c.last ? new Date(c.last).toISOString() : null,
      };
    })
    .sort((a, b) => a.rank - b.rank);
  const data = {
    format: FORMAT, version: VERSION, source: SOURCE,
    savedAt: new Date().toISOString(), nextRank: nextRank(), counts: counts(), cards,
  };
  download(`turkish-10k-progress-${isoDay()}.json`, `${JSON.stringify(data, null, 2)}\n`, 'application/json');
  toast(`Saved ${fmt(cards.length)} word${cards.length === 1 ? '' : 's'}. Next new word: #${fmt(nextRank())}.`);
}

function parseProgress(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('That file is not valid JSON.'); }
  if (!data || data.format !== FORMAT) throw new Error('This is not a Cards progress file. Use a file made with the Save button on this page.');
  if (data.version !== VERSION) throw new Error(`This file uses format version ${data.version}, which this page does not know.`);
  if (!Array.isArray(data.cards)) throw new Error('The file has no list of cards.');
  const byWord = new Map(state.list.map((it) => [trLower(it.word), it.rank]));
  const time = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
  const cards = {};
  for (const c of data.cards) {
    if (!c || !RATINGS.includes(c.rating)) continue;
    let rank = Number(c.rank);
    const word = typeof c.word === 'string' ? trLower(c.word) : '';
    if (word && (!state.index.has(rank) || trLower(itemAt(rank).word) !== word)) rank = byWord.get(word);
    if (!state.index.has(rank)) continue;
    cards[rank] = {
      rating: c.rating,
      reps: Math.max(1, Math.floor(Number(c.reps)) || 1),
      interval: Math.max(0, Number(c.interval) || 0),
      lapses: Math.max(0, Math.floor(Number(c.lapses)) || 0),
      due: time(c.due) ?? startOfToday(),
      last: time(c.lastReviewed) ?? 0,
    };
  }
  return { cards, nextRank: Math.max(1, Number(data.nextRank) || 1) };
}

function applyProgress({ cards, nextRank: rank }) {
  state.cards = cards;
  state.next = positionFor(rank);
  state.queue = [];
  state.answered = 0;
  state.undo = [];
  persist();
  advance();
  toast(`Loaded ${fmt(ratedCount())} word${ratedCount() === 1 ? '' : 's'}. Next new word: #${fmt(nextRank())}.`);
}

async function loadFile(file) {
  let progress;
  try { progress = parseProgress(await file.text()); }
  catch (e) { toast(e.message, null, null, 7000); return; }
  if (!ratedCount() && state.next === 0) { applyProgress(progress); return; }
  state.pendingLoad = progress;
  const mine = ratedCount(), theirs = Object.keys(progress.cards).length;
  $('load-text').textContent =
    `Your progress here (${fmt(mine)} word${mine === 1 ? '' : 's'}, next new word #${fmt(nextRank())}) ` +
    `will be replaced by the file's (${fmt(theirs)} word${theirs === 1 ? '' : 's'}, next new word #${fmt(progress.nextRank)}). ` +
    'Save first if you want to keep a copy.';
  $('toast').hidden = true;
  modals.load.open();
}

// ───────────────────────────── Anki export ─────────────────────────────

function ankiText(include) {
  const lines = [
    '#separator:Tab',
    '#html:true',
    '#notetype:Basic',
    '#deck:Turkish 10K',
    '#tags column:3',
    '#guid column:4',
    '#columns:Front\tBack\tTags\tGUID',
  ];
  const ranks = Object.keys(state.cards).map(Number).sort((a, b) => a - b);
  let n = 0;
  for (const rank of ranks) {
    const c = state.cards[rank];
    if (!include[c.rating]) continue;
    const { word } = itemAt(rank);
    const m = meaningOf(word);
    const back = [
      m ? escapeHtml(m.translation) : '<i>Not in the offline dictionary</i>',
      m?.note ? `<small>${escapeHtml(m.note)}</small>` : '',
      `<small>#${rank} of the Turkish 10K list · <a href="${escapeHtml(wiktionary(word))}">Wiktionary</a></small>`,
    ].filter(Boolean).join('<br>');
    lines.push([escapeHtml(word), back, `tr10k ${TAG[c.rating]}`, `tr10k-${rank}`].map(oneLine).join('\t'));
    n++;
  }
  return { text: `${lines.join('\n')}\n`, n };
}

function openAnki() {
  const n = counts();
  for (const r of RATINGS) $(`anki-n-${r}`).textContent = `(${fmt(n[r])})`;
  $('anki-error').textContent = '';
  modals.anki.open();
}

async function exportAnki(e) {
  e.preventDefault();
  const form = $('anki-form');
  const include = Object.fromEntries(RATINGS.map((r) => [r, form.elements[r].checked]));
  if (!RATINGS.some((r) => include[r])) { $('anki-error').textContent = 'Tick at least one kind of word.'; return; }
  try { await ensureDict(); } catch (ex) { $('anki-error').textContent = `The dictionary could not be loaded (${ex.message}), so the cards would have no meanings. Try again.`; return; }
  const { text, n } = ankiText(include);
  if (!n) { $('anki-error').textContent = 'You have no words with those answers yet.'; return; }
  download('turkish-10k-anki.txt', text, 'text/plain;charset=utf-8');
  modals.anki.close();
  toast(`Exported ${fmt(n)} card${n === 1 ? '' : 's'} for Anki. In Anki: File → Import.`, null, null, 7000);
}

// ───────────────────────────── go to rank ─────────────────────────────

function goTo(e) {
  e.preventDefault();
  const value = Math.floor(Number($('in-goto').value));
  const last = state.list.at(-1)?.rank ?? 10000;
  if (!value || value < 1 || value > last) { toast(`Type a rank from 1 to ${fmt(last)}.`); return; }
  state.next = positionFor(value);
  skipRated();
  state.undo = [];
  persist();
  $('in-goto').value = '';
  if (!state.current || state.current.kind === 'new') { state.pending = null; state.flipped = false; state.current = pickNext(); }
  render();
  const it = state.list[state.next];
  toast(it ? `Next new word: #${fmt(it.rank)} ${it.word}` : 'That is the end of the list.');
}

// ───────────────────────────── events ─────────────────────────────

const modals = {};

function bind() {
  modals.load = new Modal($('load-dialog'));
  modals.anki = new Modal($('anki-dialog'));
  document.querySelectorAll('.modal [data-close]').forEach((b) => b.addEventListener('click', () => {
    const id = b.closest('.modal').id;
    Object.values(modals).find((m) => m.el.id === id)?.close();
  }));
  document.querySelectorAll('.modal').forEach((m) => m.addEventListener('mousedown', (e) => {
    if (e.target === m) Object.values(modals).find((x) => x.el === m)?.close();
  }));

  document.querySelectorAll('.ans').forEach((b) => b.addEventListener('click', () => answer(b.dataset.rating)));
  $('btn-flip').addEventListener('click', flip);
  $('card').addEventListener('click', (e) => {
    if (!state.flipped && !e.target.closest('a, button')) flip();
  });
  $('btn-next').addEventListener('click', advance);
  $('btn-undo').addEventListener('click', () => undo());
  $('btn-save').addEventListener('click', saveFile);
  $('in-load').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) loadFile(f);
  });
  $('btn-load-confirm').addEventListener('click', () => {
    modals.load.close();
    if (state.pendingLoad) applyProgress(state.pendingLoad);
    state.pendingLoad = null;
  });
  $('btn-anki').addEventListener('click', openAnki);
  $('anki-form').addEventListener('submit', exportAnki);
  $('goto').addEventListener('submit', goTo);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { Object.values(modals).find((m) => m.isOpen)?.close(); return; }
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (Object.values(modals).some((m) => !m.el.hidden)) return;
    const onControl = t instanceof HTMLButtonElement || t instanceof HTMLAnchorElement;
    switch (e.key) {
      case '1': answer('never'); break;
      case '2': answer('heard'); break;
      case '3': answer('known'); break;
      case ' ':
      case 'Enter':
        if (onControl) return;      // let the focused button or link do its own thing
        e.preventDefault();
        flip();
        break;
      case 'ArrowRight': if (state.pending) advance(); break;
      case 'z': case 'Z': undo(); break;
      case 's': case 'S': saveFile(); break;
      case 'l': case 'L': $('in-load').click(); break;
      default: return;
    }
  });
}

async function start() {
  trackHudHeight();
  bind();
  try {
    await loadList();
  } catch (e) {
    $('card-word').textContent = 'The word list could not be loaded';
    $('card-meaning').textContent = `(${e.message}). Reload the page to try again.`;
    $('card-back').hidden = false;
    $('btn-flip').hidden = true;
    document.querySelectorAll('.ans').forEach((b) => { b.disabled = true; });
    return;
  }
  restore();
  state.current = pickNext();
  render();
  ensureDict().catch(() => { if (state.flipped) render(); });
}

start();
