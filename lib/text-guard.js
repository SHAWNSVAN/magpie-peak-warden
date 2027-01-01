// Pure-standard-JS text scanning helpers (moejs compatible: no Node APIs,
// no timers, no fetch, no dependencies).

export const TRUNCATION_MARKER = "[magpie-peak-warden: truncated]";

// Marker grammar: "<" WS{0,32} "/"? ZW{0,32} ("|"|"\uFF5C")? WS{0,32}
// TARGET with ZW{0,32} allowed between target letters. Runs longer than these
// bounds cannot be part of a marker, so the state machine rejects and releases
// them instead of holding an unbounded tail.
export const MARKER_MAX_WS_RUN = 32;
export const MARKER_MAX_ZW_RUN = 32;
const MARKER_TARGET = ["D", "S", "M", "L"];
export const MARKER_MAX_HOLD_CHARS =
  1 +
  MARKER_MAX_WS_RUN +
  1 +
  MARKER_MAX_ZW_RUN +
  1 +
  MARKER_MAX_WS_RUN +
  MARKER_TARGET.length +
  (MARKER_TARGET.length - 1) * MARKER_MAX_ZW_RUN;

const WS_RE = /\s/;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/;
const BAD_CHAR_RE = /^[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]$/;
const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;
const SENTENCE_PUNCT_RE = /^[.!?\u2026]$/;
const NGRAM_SIZES = [6, 8, 12];

const PHASE_WS1 = 0;
const PHASE_ZW1 = 1;
const PHASE_WS2 = 2;
const PHASE_TARGET = 3;
const MARKER_DEAD = { kind: "dead" };
const MARKER_PREFIX = { kind: "prefix" };

function analyzeMarkerAt(text, start) {
  if (text.charCodeAt(start) !== 60) return MARKER_DEAD;
  let i = start + 1;
  let phase = PHASE_WS1;
  let run = 0;
  let progress = 0;
  while (i < text.length) {
    const ch = text[i];
    if (phase === PHASE_WS1) {
      if (WS_RE.test(ch)) {
        if (run >= MARKER_MAX_WS_RUN) return MARKER_DEAD;
        run++;
        i++;
        continue;
      }
      if (ch === "/") {
        i++;
        phase = PHASE_ZW1;
        run = 0;
        continue;
      }
      phase = PHASE_ZW1;
      run = 0;
      continue;
    }
    if (phase === PHASE_ZW1) {
      if (ZERO_WIDTH_RE.test(ch)) {
        if (run >= MARKER_MAX_ZW_RUN) return MARKER_DEAD;
        run++;
        i++;
        continue;
      }
      if (ch === "|" || ch === "\uFF5C") {
        i++;
        phase = PHASE_WS2;
        run = 0;
        continue;
      }
      phase = PHASE_WS2;
      run = 0;
      continue;
    }
    if (phase === PHASE_WS2) {
      if (WS_RE.test(ch)) {
        if (run >= MARKER_MAX_WS_RUN) return MARKER_DEAD;
        run++;
        i++;
        continue;
      }
      phase = PHASE_TARGET;
      progress = 0;
      continue;
    }
    if (progress === 0) {
      if (ch.toUpperCase() !== MARKER_TARGET[0]) return MARKER_DEAD;
      progress = 1;
      run = 0;
      i++;
      continue;
    }
    if (ZERO_WIDTH_RE.test(ch)) {
      if (run >= MARKER_MAX_ZW_RUN) return MARKER_DEAD;
      run++;
      i++;
      continue;
    }
    if (ch.toUpperCase() !== MARKER_TARGET[progress]) return MARKER_DEAD;
    progress++;
    run = 0;
    i++;
    if (progress === MARKER_TARGET.length) return { kind: "match", end: i };
  }
  return MARKER_PREFIX;
}

// Single shared marker matcher for stream and non-stream paths. Returns the
// index of the earliest complete marker, or -1.
export function findMarkerIndex(text) {
  if (typeof text !== "string" || text.length === 0) return -1;
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf("<", pos);
    if (idx < 0) return -1;
    if (analyzeMarkerAt(text, idx).kind === "match") return idx;
    pos = idx + 1;
  }
  return -1;
}

function findHoldSuffixStart(combined) {
  const len = combined.length;
  const lower = len > MARKER_MAX_HOLD_CHARS ? len - MARKER_MAX_HOLD_CHARS : 0;
  for (let i = lower; i < len; i++) {
    if (combined.charCodeAt(i) !== 60) continue;
    if (analyzeMarkerAt(combined, i).kind === "prefix") return i;
  }
  return -1;
}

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

// Scans held + text for a leaked marker. On a match, emits only the prefix
// before the leak point. Otherwise holds back a bounded marker prefix unless
// this is the final chunk, in which case everything is released.
export function scanChunk(held, text, isFinal) {
  const combined = (held || "") + (text || "");
  const idx = findMarkerIndex(combined);
  if (idx >= 0) {
    return { out: combined.slice(0, idx), held: "", leak: true };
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
