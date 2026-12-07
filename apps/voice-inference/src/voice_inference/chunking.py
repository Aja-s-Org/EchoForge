"""Split a clone's text into pieces Chatterbox can speak in one generation (#121).

Chatterbox has no chunking of its own: each ``generate`` call stops after
1000 speech tokens (40 seconds of audio) and silently drops the rest. The
engine therefore generates the text piece by piece and joins the pieces with
the crossfade in ``assemble.py``.

Pieces end at sentence boundaries, with the same rules as the API's part split
(``apps/backend-api/src/config/text-split.ts``): Latin ``.!?;:`` before
whitespace, or CJK ``。！？；``. Consecutive sentences are packed into one piece
up to the size limit, so short sentences keep their natural flow. A sentence
over the limit is split at commas, then between words, and a run of text with
no spaces (CJK) by length. ``mark_continuations`` then ends each piece cut
mid-sentence with a comma, so Chatterbox doesn't read it as a finished one.

Sizes are counted like the credit estimate: a CJK ideograph, kana or hangul
syllable counts three, as it takes about three times as long to say as a
Latin letter.
"""

from __future__ import annotations

import re

# 250 Latin characters is about 24 s of speech at the measured 0.094 s per
# character, leaving room under the 40 s cap for slow pacing (low cfg_weight)
# and slow reference speakers. Resemble's own demos cap input at 300.
DEFAULT_MAX_CHARS = 250

SYLLABIC_WEIGHT = 3

_SENTENCE_END = re.compile(r"(?<=[.!?;:])\s+|(?<=[。！？；])\s*")
_CLAUSE_END = re.compile(r"(?<=,)\s+|(?<=[，、])\s*")
# Pieces after these are joined without a space.
_CJK_END = re.compile(r"[。！？；，、]$")
_SYLLABIC = re.compile(
    "["
    "ᄀ-ᇿ"  # Hangul Jamo
    "ሀ-᎟"  # Ethiopic syllables
    "Ꭰ-᏿"  # Cherokee syllabary
    "᐀-ᙿ"  # Unified Canadian Aboriginal Syllabics
    "⺀-鿿"  # CJK radicals and punctuation, kana, bopomofo, ideographs
    "ꀀ-꓏"  # Yi syllables and radicals
    "ꥠ-꥿"  # Hangul Jamo Extended-A
    "가-퟿"  # Hangul syllables, Hangul Jamo Extended-B
    "豈-﫿"  # CJK compatibility ideographs
    "︰-﹏"  # CJK compatibility forms
    "＀-￯"  # Fullwidth and halfwidth forms
    "\U0001b000-\U0001b16f"  # Kana supplement and extensions
    "\U00020000-\U0003ffff"  # CJK ideograph extensions B-H
    "]"
)


def text_weight(text: str) -> int:
    """Length of ``text`` with syllabic characters counted three times."""
    return len(text) + (SYLLABIC_WEIGHT - 1) * len(_SYLLABIC.findall(text))


def split_for_generation(text: str, max_chars: int = DEFAULT_MAX_CHARS) -> list[str]:
    """Split ``text`` into pieces of at most ``max_chars`` (weighted), in order."""
    if max_chars < 1:
        raise ValueError("max_chars must be at least 1")
    normalised = " ".join(text.split())
    if not normalised:
        return []

    pieces: list[str] = []
    for sentence in _SENTENCE_END.split(normalised):
        sentence = sentence.strip()
        if sentence:
            pieces.extend(_split_sentence(sentence, max_chars))

    chunks: list[str] = []
    current = ""
    for piece in pieces:
        candidate = _join(current, piece) if current else piece
        if current and text_weight(candidate) > max_chars:
            chunks.append(current)
            current = piece
        else:
            current = candidate
    if current:
        chunks.append(current)
    return chunks


# Chatterbox's punc_norm (mtl_tts.py) appends "." to any text that doesn't end
# in one of . ! ? - , 、 ， 。 ？ ！, so a piece cut between words would be read
# as a finished sentence, with the voice dropping at the cut. ; and : end
# pieces only at a sentence break, where that drop is right.
_FINISHED = re.compile(r"[.!?\-,、，。？！;:；：]$")


def mark_continuations(pieces: list[str]) -> list[str]:
    """End each piece that stops mid-sentence with a comma, before generating.

    Every piece but the last whose text doesn't end in punctuation was cut
    between words (or inside a CJK run), so it gets a comma, a fullwidth one
    after a CJK character, and Chatterbox reads on instead of ending the
    sentence. The last piece is left alone: it ends the text. This adds one
    character to a piece, well inside the room ``DEFAULT_MAX_CHARS`` leaves
    under Chatterbox's 40-second cap.
    """
    marked = []
    for index, piece in enumerate(pieces):
        if index < len(pieces) - 1 and not _FINISHED.search(piece):
            piece += "，" if _SYLLABIC.search(piece[-1]) else ","
        marked.append(piece)
    return marked


def _join(left: str, right: str) -> str:
    return left + right if _CJK_END.search(left) else f"{left} {right}"


def _split_sentence(sentence: str, max_chars: int) -> list[str]:
    if text_weight(sentence) <= max_chars:
        return [sentence]
    clauses = [clause.strip() for clause in _CLAUSE_END.split(sentence) if clause.strip()]
    return [piece for clause in clauses for piece in _split_words(clause, max_chars)]


def _split_words(text: str, max_chars: int) -> list[str]:
    if text_weight(text) <= max_chars:
        return [text]
    pieces: list[str] = []
    current = ""
    for word in text.split(" "):
        if text_weight(word) > max_chars:
            if current:
                pieces.append(current)
                current = ""
            pieces.extend(_split_run(word, max_chars))
            continue
        candidate = f"{current} {word}" if current else word
        if current and text_weight(candidate) > max_chars:
            pieces.append(current)
            current = word
        else:
            current = candidate
    if current:
        pieces.append(current)
    return pieces


def _split_run(run: str, max_chars: int) -> list[str]:
    """Cut a run with no spaces (CJK text, or one very long word) by length."""
    pieces: list[str] = []
    current = ""
    for character in run:
        if current and text_weight(current + character) > max_chars:
            pieces.append(current)
            current = ""
        current += character
    if current:
        pieces.append(current)
    return pieces
