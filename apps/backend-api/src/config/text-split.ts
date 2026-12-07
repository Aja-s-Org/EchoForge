/**
 * Split a long clone text into parts for parallel CPU tasks (#52).
 *
 * Parts end at sentence boundaries, the same places the worker splits a text
 * for Chatterbox (chunking.py), so the joins sound like its own piece joins.
 * A sentence longer than a part's target is split at word boundaries, and a
 * long run of text with no spaces (CJK) at the target length.
 */

/** Sentence ends: Latin punctuation before whitespace, or CJK punctuation. */
const SENTENCE_END = /(?<=[.!?;:])\s+|(?<=[。！？；])\s*/u;
/** CJK sentence ends; pieces after them are joined without a space. */
const CJK_END = /[。！？；]$/u;
/** Runs without spaces longer than this are cut by length (CJK text). */
const LONG_RUN = 40;

/** Split `text` into `parts` pieces of similar length (fewer if it is short). */
export function splitText(text: string, parts: number): string[] {
  const normalised = text.trim().replace(/\s+/g, ' ');
  if (parts <= 1 || normalised.length === 0) return normalised ? [normalised] : [];

  const target = Math.ceil(normalised.length / parts);
  const pieces = normalised
    .split(SENTENCE_END)
    .filter((sentence) => sentence !== '')
    .flatMap((sentence) => splitLongSentence(sentence, target));

  // Greedy packing: close a part once adding the next piece would take it
  // further past the target than stopping short of it, and keep the last
  // parts for the remaining pieces.
  const result: string[] = [];
  let current = '';
  pieces.forEach((piece, index) => {
    const remainingPieces = pieces.length - index;
    const remainingParts = parts - result.length;
    const candidate = current ? join(current, piece) : piece;
    const closeHere =
      current !== '' &&
      remainingParts > 1 &&
      (candidate.length - target > target - current.length ||
        remainingPieces < remainingParts);
    if (closeHere) {
      result.push(current);
      current = piece;
    } else {
      current = candidate;
    }
  });
  if (current) result.push(current);
  return result;
}

function join(left: string, right: string): string {
  return CJK_END.test(left) ? left + right : `${left} ${right}`;
}

function splitLongSentence(sentence: string, target: number): string[] {
  if (sentence.length <= target) return [sentence];
  const chunks: string[] = [];
  let current = '';
  for (const word of sentence.split(' ')) {
    if (word.length > Math.max(target, LONG_RUN)) {
      if (current) chunks.push(current);
      for (let start = 0; start < word.length; start += target) {
        chunks.push(word.slice(start, start + target));
      }
      current = chunks.pop() ?? '';
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (current && candidate.length > target) {
      chunks.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
