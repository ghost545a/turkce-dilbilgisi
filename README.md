# Türkçe Dilbilgisi — Turkish Grammar Map

An interactive radial mind-map of Turkish grammar, written in Rust, compiled to WebAssembly and drawn on an HTML5 canvas.

- 10 primary rings and 350 rules, each with a suffix formula, harmony notes, exceptions, a CEFR level and three example sentences
- Click to expand or collapse branches, scroll to zoom at the cursor, drag to pan
- Live search that expands the path to matching rules
- Rule Inspector drawer with highlighted suffixes
- **Study by Level (beta):** the same rules arranged as a house of six CEFR floors, A1 on the ground floor and C2 at the top
- **Player (beta):** study any video with Turkish and English subtitles; click a Turkish word to see its meaning, save it and replay it. Subtitles can be loaded from `.srt` files or created automatically (speech recognition + translation on your own device, or with your own OpenAI / Groq / Qwen API key). Web version of the [TRLearn desktop player](https://github.com/ghost545a/trlearn-player).
- **Cards (beta):** Anki-style flashcards for the 10,000 most frequent Turkish words, in frequency order. Answer each word with ✗ never known, ? heard it before or ✓ I understand; unknown words come back sooner. Progress is kept in the browser, can be saved to and loaded from a JSON file, and can be exported as a text file that Anki imports directly.
- Frequency dictionary of 200 verbs and 150 adjectives with its own search (ranking is approximate)

## Run

The compiled WebAssembly is committed in `pkg/`, so any static file server works:

```bash
python tools/serve.py
```

`tools/serve.py` is a plain static server that also answers HTTP Range requests, which browsers need to seek inside videos (`python -m http.server` does not). Any static host with Range support works, GitHub Pages included.

Then open http://localhost:5173.

| Address | View |
|---|---|
| `/main/` | Radial map grouped by topic |
| `/by-level/` | House of six floors grouped by CEFR level (beta) |
| `/player/` | Video player with clickable subtitles and automatic subtitles (beta) |
| `/cards/` | Flashcards for the 10,000 most frequent words (beta) |
| `/` | Redirects to `/main/` |

## Build

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-pack
cargo test
wasm-pack build --target web --release
```

On Windows, if the project sits in a very long path, set a short build directory first:

```powershell
$env:CARGO_TARGET_DIR = "$env:TEMP\tgm-target"
```

## Layout

| File | Role |
|---|---|
| `src/grammar_data.rs`, `src/grammar_data/extra.rs`, `src/grammar_data/institutes.rs` | The grammar tree. Add a rule with one `l(...)` call. |
| `src/dictionary.rs` | Verb and adjective lists. Add a word with one tuple. |
| `src/layout.rs` | Radial tree layout and the house-of-floors layout. |
| `src/lib.rs` | State, camera, input, animation, search, rendering. |
| `main/index.html`, `by-level/index.html` | The two pages; `<body data-view>` picks the view. |
| `index.html` | Redirect to `main/`. |
| `styles.css`, `main.js` | Shared HUD and the WASM bootstrapper for the maps. |
| `ui.js` | Shared springs, drawers, dialogs and focus handling (all pages). |
| `src/player/` | SRT parser and Turkish-aware dictionary lookup for the player (ported from the desktop app). |
| `player/` | The player page: `player.js` (playback, subtitles, saved words), `autosubs.js` + `audio-utils.js` (automatic subtitles), `seda-pool.js` + `seda-worker.js` (seda speech on several workers), `asr-worker.js` (Whisper and opus-mt), `mt-worker.js` (Firefox's Turkish→English model), `tr_en_dictionary.tsv`, `samples/`. |
| `cards/` | The cards page: `cards.js` (scheduling, save / load, Anki export), `turkish_10k.tsv` (rank, word, count). Meanings are looked up live in `player/tr_en_dictionary.tsv`. |
| `tools/fetch_wordlist.py` | Rebuilds `cards/turkish_10k.tsv` from Wiktionary. |

## Keys

`/` search · `D` dictionary · `E` expand all · `C` collapse all · `0` reset camera · arrows pan · `+` / `-` zoom · `Esc` close

Cards: `1` ✗ never known · `2` ? heard it before · `3` ✓ I understand · `Space` show meaning / next · `Z` undo · `S` save · `L` load

## Data and models

- `cards/turkish_10k.tsv` comes from Wiktionary's [Turkish frequency list](https://en.wiktionary.org/wiki/Wiktionary:Frequency_lists/Turkish_WordList_10K) (counted in 92 million words of film subtitles), available under CC BY-SA 4.0 and the GFDL. Words that differ only by a capital letter (`iyi` / `İyi`) are merged into one card, so there are 9,911 cards; the ranks are Wiktionary's.
- `player/tr_en_dictionary.tsv` comes from the [kaikki.org](https://kaikki.org/dictionary/Turkish/) extract of English Wiktionary and is available under CC BY-SA 4.0 and the GFDL.
- Turkish-only speech models **seda v0.2** and **seda v0.2-tiny** by atasoglu ([Hugging Face](https://huggingface.co/atasoglu/seda-v0.2), CC BY-SA 4.0) run in the browser with the official [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) v1.13.7 WebAssembly build (Apache-2.0, vendored in `player/vendor/sherpa-onnx/`); the model files are downloaded from Hugging Face on first use. The page downloads the model once and shares it between up to four workers (one on phones), which each decode their own stretches of up to 20 s; GitHub Pages cannot send the headers that real WebAssembly threads need.
- Turkish→English translation on the visitor's device uses desktop Chrome's built-in translator when available, else the offline translator from Firefox: [Bergamot](https://github.com/browsermt/bergamot-translator) 0.4.9 with Mozilla's [tiny Turkish→English model](https://github.com/mozilla/firefox-translations-models) (both MPL-2.0, 20 MB, unmodified in `player/vendor/bergamot/`). `Xenova/opus-mt-tr-en` (Apache 2.0, from Hugging Face) is the fallback.
- Subtitle lines appear in the player while the rest is still being made: speech, punctuation and English run side by side (on phones one after another, to save memory).
- Whisper runs on the visitor's device with [Transformers.js](https://github.com/huggingface/transformers.js) from jsDelivr (4.3.2 for Turbo on graphics cards with 16-bit floats, where it was twice as fast in our tests; 3.8.1 for everything else, where 4.3.2 was slower), using the multilingual models from `onnx-community` (MIT), downloaded from Hugging Face on first use.
- For the seda speech models, an optional formatter adds punctuation, capital letters, apostrophes and digits to the Turkish lines (`formatter/` in `atasoglu/seda-v0.2`, CC BY-SA 4.0, about 29 MB, run with ONNX Runtime Web in `player/format-worker.js`; the number rules in `player/itn.js` are a port of sedalib's `itn.py`, Apache-2.0). Only the text changes, never the timing; if it cannot load, the plain text is kept.
- Subtitles can be translated into 28 other languages (Arabic first). Chrome/Edge use the built-in translator; Firefox and Safari use small `Xenova/opus-mt-en-*` models (Apache 2.0, about 75 MB per language, via English), or optionally `Xenova/nllb-200-distilled-600M` (Meta, **CC BY-NC 4.0 – non-commercial only**, about 0.9 GB, direct Turkish to the language). All of these get one line at a time: in padded batches they add junk after the sentence. Word meanings in the dictionary stay English-only. Translations are stored in `cue.x[lang]`; saved words keep an optional `translations` object; share links accept `lang=`.
- YouTube videos can be studied with your own `.srt` files, but cannot be subtitled automatically: other websites cannot read YouTube's audio.
