// Pure-standard-JS text scanning helpers (moejs compatible: no Node APIs,
// no timers, no fetch, no dependencies).

export const DSML_RE = /<\s*\/?\s*[\u200B-\u200D\uFEFF]*[\uFF5C|]?\s*DSML/i;
export const TRUNCATION_MARKER = "[magpie-peak-warden: truncated]";
export const HOLD_MAX_CHARS = 24;
export const HOLD_MAX_BYTES = 96;

const WS_RE = /\s/;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/;
const DSML_TARGET = "DSML";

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
