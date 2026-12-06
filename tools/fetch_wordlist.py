"""Builds cards/turkish_10k.tsv from Wiktionary's Turkish frequency list.

Source: https://en.wiktionary.org/wiki/Wiktionary:Frequency_lists/Turkish_WordList_10K
(counted from 92 million words of film subtitles; CC BY-SA 4.0 and GFDL).

The list counts surface forms, so a word at the start of a sentence appears
twice (`iyi` #27 and `İyi` #56). Forms that differ only by Turkish case are
merged into the lower rank and their counts are added. Ranks keep Wiktionary's
numbers, so "#137" on the Cards page is row 137 of the wiki page.

Output: one `rank \t word \t count` line per word, most frequent first.

Usage: python tools/fetch_wordlist.py [saved-wikitext.txt]
       (without an argument the wikitext is downloaded from Wiktionary)
"""

import os
import re
import sys
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "cards", "turkish_10k.tsv")
PAGE = "Wiktionary:Frequency_lists/Turkish_WordList_10K"
RAW_URL = f"https://en.wiktionary.org/w/index.php?title={PAGE}&action=raw"

# |137||<span lang="tr">[[gibi#Turkish|gibi]]</span>||123,456||0.134%
ROW = re.compile(r"^\|([\d,]+)\|\|(.*)\|\|([\d,]+)\|\|[\d.]+%\s*$")
LINK = re.compile(r"\[\[([^\]]+)\]\]")
TAG = re.compile(r"<[^>]+>")


def turkish_lower(s: str) -> str:
    return s.replace("İ", "i").replace("I", "ı").lower()


def download() -> str:
    req = urllib.request.Request(RAW_URL, headers={"User-Agent": "turkce-dilbilgisi-wordlist/1.0"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return res.read().decode("utf-8")


def parse(wikitext: str) -> list[tuple[int, str, int]]:
    rows = []
    for line in wikitext.splitlines():
        m = ROW.match(line.strip())
        if not m:
            continue
        rank = int(m.group(1).replace(",", ""))
        cell = m.group(2)
        link = LINK.search(cell)
        word = link.group(1).split("|")[-1] if link else TAG.sub("", cell)
        word = word.strip()
        if word:
            rows.append((rank, word, int(m.group(3).replace(",", ""))))
    return rows


def merge_case_variants(rows):
    """One entry per lowercase form: the lowest rank, the summed count, and the
    lowercase spelling when the list has one (`işte`, not `İşte`); names that
    only occur capitalised (`Sarah`) keep their capital."""
    merged: dict[str, list] = {}
    for rank, word, count in sorted(rows):
        key = turkish_lower(word)
        if key in merged:
            merged[key][2] += count
            if word == key:
                merged[key][1] = word
        else:
            merged[key] = [rank, word, count]
    return sorted(merged.values())


def main() -> None:
    if len(sys.argv) > 1:
        with open(sys.argv[1], encoding="utf-8") as f:
            wikitext = f.read()
    else:
        wikitext = download()
    rows = parse(wikitext)
    if len(rows) < 9000:
        sys.exit(f"Only {len(rows)} rows parsed; the page layout may have changed.")
    words = merge_case_variants(rows)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        for rank, word, count in words:
            f.write(f"{rank}\t{word}\t{count}\n")
    print(f"{len(rows)} rows, {len(rows) - len(words)} case variants merged, {len(words)} words -> {os.path.relpath(OUT, ROOT)}")


if __name__ == "__main__":
    main()
