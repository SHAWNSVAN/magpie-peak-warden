// Pure-standard-JS text scanning helpers (moejs compatible: no Node APIs,
// no timers, no fetch, no dependencies).

export const DSML_RE = /<\s*\/?\s*[\u200B-\u200D\uFEFF]*[\uFF5C|]?\s*DSML/i;
export const TRUNCATION_MARKER = "[magpie-peak-warden: truncated]";
export const HOLD_MAX_CHARS = 24;
export const HOLD_MAX_BYTES = 96;

const WS_RE = /\s/;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/;
const DSML_TARGET = "DSML";
const BAD_CHAR_RE = /^[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]$/;
const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;
const SENTENCE_PUNCT_RE = /^[.!?\u2026]$/;
const NGRAM_SIZES = [6, 8, 12];

export function codePointLength(s) {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export function utf8ByteLength(s) {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

// Whether s can still grow into a full DSML_RE match. The regex is
// "<" ws* "/"? ws* zeroWidth* (bar|fullwidthBar)? ws* "DSML" (case-insensitive).
export function isMarkerPrefix(s) {
  if (typeof s !== "string" || s.length === 0 || s.charCodeAt(0) !== 60) return false;
  const n = s.length;
  let i = 1;
  while (i < n && WS_RE.test(s[i])) i++;
  if (i < n && s[i] === "/") i++;
  while (i < n && WS_RE.test(s[i])) i++;
  while (i < n && ZERO_WIDTH_RE.test(s[i])) i++;
  if (i < n && (s[i] === "|" || s[i] === "\uFF5C")) i++;
  while (i < n && WS_RE.test(s[i])) i++;
  let k = 0;
  while (i < n && k < DSML_TARGET.length) {
    if (s[i].toUpperCase() !== DSML_TARGET[k]) return false;
    i++;
    k++;
  }
  return i === n && k <= DSML_TARGET.length;
}

// Earliest position of a suffix that is a bounded partial DSML marker.
// Returns -1 when no suffix needs holding.
export function findHoldSuffixStart(combined) {
  const len = combined.length;
  if (len === 0) return -1;
  // A suffix of at most 24 code points spans at most 48 UTF-16 code units.
  const lower = len > 48 ? len - 48 : 0;
  for (let i = lower; i < len; i++) {
    if (combined.charCodeAt(i) !== 60) continue;
    const suffix = combined.slice(i);
    if (codePointLength(suffix) > HOLD_MAX_CHARS) continue;
    if (utf8ByteLength(suffix) > HOLD_MAX_BYTES) continue;
    if (isMarkerPrefix(suffix)) return i;
  }
  return -1;
}

// Scans held + text for a leaked DSML marker. On a match, emits only the
// prefix before the leak point. Otherwise holds back a bounded marker prefix
// unless this is the final chunk, in which case everything is released.
export function isGarbledChar(ch) {
  return BAD_CHAR_RE.test(ch);
}

export function garbledLimitOf(options) {
  const v = options && options.garbledLimit;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 2;
}

// Incremental equivalent of upstream looksLikeDegeneration(text): sentence
// repetition (3 equal sentences of >=24 chars) and repeated 6/8/12-word
// windows at even offsets. State is bounded (recent hashes/tokens only).
export function createDegenerationDetector() {
  const sentSeen = new Map();
  const nSeen = {};
  for (const n of NGRAM_SIZES) nSeen[n] = new Map();
  let rawLen = 0;
  let sentence = "";
  let sentenceOverflow = false;
  let pendingSpace = false;
  let pendingPunct = false;
  let wordBuf = "";
  let wordCount = 0;
  let tailWords = [];
  let hit = false;

  function countSentence() {
    if (sentence.length < 24 || sentenceOverflow) return;
    const k = sentence.trim().toLowerCase();
    const v = (sentSeen.get(k) || 0) + 1;
    sentSeen.set(k, v);
    if (sentSeen.size > 256) sentSeen.delete(sentSeen.keys().next().value);
    if (v >= 3) hit = true;
  }

  function commitWord() {
    if (!wordBuf) return;
    const w = wordBuf.toLowerCase();
    wordBuf = "";
    wordCount++;
    tailWords.push(w);
    if (tailWords.length > 12) tailWords.shift();
    for (const n of NGRAM_SIZES) {
      const start = wordCount - n;
      if (start < 0 || start % 2 !== 0 || tailWords.length < n) continue;
      const key = tailWords.slice(tailWords.length - n).join(" ");
      const m = nSeen[n];
      let e = m.get(key);
      if (!e) {
        e = { count: 0, first: start, last: start };
        m.set(key, e);
        if (m.size > 512) m.delete(m.keys().next().value);
      }
      e.count++;
      e.last = start;
      if (e.count >= 3 && e.last - e.first >= n * 2 && wordCount >= n * 3) hit = true;
    }
  }

  function feed(text) {
    if (typeof text !== "string" || !text) return { triggered: false, consumed: 0 };
    let offset = 0;
    for (const ch of text) {
      if (ch === "\u0000") {
        offset += ch.length;
        continue;
      }
      rawLen += ch.length;
      if (WS_RE.test(ch)) {
        if (pendingPunct && sentence.length) {
          countSentence();
          sentence = "";
          sentenceOverflow = false;
        }
        pendingSpace = sentence.length > 0;
      } else {
        if (pendingSpace && sentence.length > 0) sentence += " ";
        pendingSpace = false;
        if (!sentenceOverflow) {
          if (sentence.length < 4096) sentence += ch;
          else sentenceOverflow = true;
        }
        pendingPunct = SENTENCE_PUNCT_RE.test(ch);
      }
      if (WORD_CHAR_RE.test(ch)) {
        if (wordBuf.length < 256) wordBuf += ch;
      } else {
        commitWord();
      }
      offset += ch.length;
      if (hit && rawLen >= 100) return { triggered: true, consumed: offset };
    }
    return { triggered: false, consumed: offset };
  }

  function flush() {
    commitWord();
    if (sentence.length >= 24 && !sentenceOverflow) countSentence();
    sentence = "";
    sentenceOverflow = false;
    pendingSpace = false;
    pendingPunct = false;
    return hit && rawLen >= 100;
  }

  return { feed, flush };
}

export function scanChunk(held, text, isFinal) {
  const combined = (held || "") + (text || "");
  const m = DSML_RE.exec(combined);
  if (m) {
    return { out: combined.slice(0, m.index), held: "", leak: true };
  }
  if (isFinal) {
    return { out: combined, held: "", leak: false };
  }
  const start = findHoldSuffixStart(combined);
  if (start >= 0) {
    return { out: combined.slice(0, start), held: combined.slice(start), leak: false };
  }
  return { out: combined, held: "", leak: false };
}
