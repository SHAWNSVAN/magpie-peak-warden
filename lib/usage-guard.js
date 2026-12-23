// Usage guard: visible-output TPS streak/cooldown and slow-seat ordering.
// Pure standard JS only (moejs compatible): no Node APIs, timers, fetch, or deps.

const DEFAULTS = {
  excludeProviders: [], excludeModels: [], minTps: 20, slowConsecutive: 4,
  slowBlockMs: 600000, pressureWindowMs: 600000, pressureMaxSamples: 300,
};
const OUTPUT_KEYS = ["output_tokens", "output", "completion_tokens", "outputTokens", "completionTokens"];
const REASONING_KEYS = ["reasoning_tokens", "reasoning", "reasoningTokens"];
const DECODE_KEYS = ["decode_ms", "decodeMs"];
const TOTAL_KEYS = ["ms", "totalMs", "total_ms"];
const TTFT_KEYS = ["ttftMs", "ttft_ms", "ttft"];
const PROVIDER_KEYS = ["provider", "providerId", "provider_id"];
const MODEL_KEYS = ["model", "request_model", "requestModel"];
const ACCOUNT_KEYS = ["account", "accountId", "account_id"];
const KEY_KEYS = ["key", "keyId", "key_id"];
const PROVIDER_FIELDS = ["id", "providerId", "provider_id", "name"];
const ACCOUNT_FIELDS = ["ref", "accountId", "account_id", "id", "name", "email"];
const KEY_FIELDS = ["id", "key", "ref", "name"];
const MODEL_FIELDS = ["id", "model", "name"];

const states = new Map();
const samples = [];

function parseNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (let i = 0; i < keys.length; i++) if (obj[keys[i]] !== undefined && obj[keys[i]] !== null) return obj[keys[i]];
  return undefined;
}

function readNumber(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (let i = 0; i < keys.length; i++) {
    const n = parseNumber(obj[keys[i]]);
    if (n !== null) return n;
  }
  return null;
}

function idOf(v, fields) {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (v && typeof v === "object") {
    for (let i = 0; i < fields.length; i++) if (typeof v[fields[i]] === "string" && v[fields[i]]) return v[fields[i]];
  }
  return "";
}

function readId(obj, keys, fields) {
  if (!obj || typeof obj !== "object") return "";
  for (let i = 0; i < keys.length; i++) {
    const s = idOf(obj[keys[i]], fields);
    if (s) return s;
  }
  return "";
}

const readProvider = (o) => readId(o, PROVIDER_KEYS, PROVIDER_FIELDS);
const readAccount = (o) => readId(o, ACCOUNT_KEYS, ACCOUNT_FIELDS);
const readKey = (o) => readId(o, KEY_KEYS, KEY_FIELDS);
const readModel = (o) => readId(o, MODEL_KEYS, MODEL_FIELDS);

function valueCandidates(v) {
  const out = [];
  const add = (x) => {
    if (typeof x === "string" && x) out.push(x);
    else if (typeof x === "number" && Number.isFinite(x)) out.push(String(x));
  };
  add(v);
  if (v && typeof v === "object") {
    const fields = ["id", "name", "ref", "key", "model", "providerId", "provider_id", "accountId", "account_id"];
    for (let i = 0; i < fields.length; i++) add(v[fields[i]]);
  }
  return out;
}

function listContains(list, candidates) {
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    for (let j = 0; j < candidates.length; j++) if (list[i] === candidates[j] || String(list[i]) === candidates[j]) return true;
  }
  return false;
}

function readOptionNumber(options, name, fallback, min) {
  const n = parseNumber(options && typeof options === "object" ? options[name] : undefined);
  return n !== null && n >= min ? n : fallback;
}

function resolveOptions(options) {
  const o = options && typeof options === "object" ? options : {};
  return {
    excludeProviders: Array.isArray(o.excludeProviders) ? o.excludeProviders : DEFAULTS.excludeProviders,
    excludeModels: Array.isArray(o.excludeModels) ? o.excludeModels : DEFAULTS.excludeModels,
    minTps: readOptionNumber(o, "minTps", DEFAULTS.minTps, 0),
    slowConsecutive: Math.floor(readOptionNumber(o, "slowConsecutive", DEFAULTS.slowConsecutive, 1)),
    slowBlockMs: readOptionNumber(o, "slowBlockMs", DEFAULTS.slowBlockMs, 0),
    pressureWindowMs: readOptionNumber(o, "pressureWindowMs", DEFAULTS.pressureWindowMs, 1),
  };
}

const nowMs = () => (typeof Date !== "undefined" && Date && typeof Date.now === "function" ? Date.now() : 0);

function summaryField(v) {
  if (v === undefined || v === null || v === "") return "-";
  let s;
  if (typeof v === "string") s = v;
  else if (typeof v === "number" || typeof v === "boolean") s = String(v);
  else if (v && typeof v === "object") s = typeof v.id === "string" ? v.id : typeof v.name === "string" ? v.name : typeof v.ref === "string" ? v.ref : "-";
  else s = "-";
  return s.replace(/[\r\n\t]+/g, "_").slice(0, 80);
}

function statusFailed(row) {
  const status = pick(row, ["status"]);
  if (typeof status === "number" && Number.isFinite(status) && status >= 400) return true;
  const sn = parseNumber(status);
  if (sn !== null && sn >= 400) return true;
  if (typeof status === "string" && ["error", "failed", "failure", "timeout", "aborted", "cancelled", "canceled"].includes(status.trim().toLowerCase())) return true;
  const et = pick(row, ["error_type", "errorType"]);
  return et !== undefined && et !== null && et !== "";
}

function durationMsOf(row) {
  const decode = readNumber(row, DECODE_KEYS);
  if (decode !== null && decode > 0) return decode;
  const total = readNumber(row, TOTAL_KEYS);
  if (total === null || total <= 0) return null;
  const ttft = readNumber(row, TTFT_KEYS);
  const d = total - (ttft === null ? 0 : ttft);
  return d > 0 ? d : null;
}

function pressureMetrics(now, windowMs) {
  const cutoff = now - windowMs;
  let total = 0, failures = 0, judged = 0, slow = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.at < cutoff) continue;
    total++;
    if (s.failed) failures++;
    if (s.judged) {
      judged++;
      if (s.slow) slow++;
    }
  }
  return { failures, slowShare: judged > 0 ? slow / judged : 0, failureShare: total > 0 ? failures / total : 0 };
}

function pushSample(at, judged, slow, failed) {
  samples.push({ at, judged, slow, failed });
  while (samples.length > DEFAULTS.pressureMaxSamples) samples.shift();
}

function emitLog(row, info, code, opts, now, streak, blocked) {
  const rawStatus = pick(row, ["status", "error_type", "errorType"]);
  const statusText = rawStatus !== undefined && rawStatus !== null && rawStatus !== "" ? rawStatus : code;
  const tpsText = info.tps === null ? "-" : String(Math.round(info.tps * 10) / 10);
  const p = pressureMetrics(now, opts.pressureWindowMs);
  const line =
    "[peak-warden] code=" + code + " model=" + summaryField(info.model) +
    " provider=" + summaryField(info.provider) + " account=" + summaryField(info.account || info.key || "") +
    " status=" + summaryField(statusText) + " tps=" + tpsText + " streak=" + summaryField(streak) +
    " blocked=" + (blocked ? "1" : "0") + " failures=" + summaryField(p.failures) +
    " slowShare=" + summaryField(Math.round(p.slowShare * 1000) / 1000) +
    " failureShare=" + summaryField(Math.round(p.failureShare * 1000) / 1000);
  try {
    if (typeof console !== "undefined" && console && typeof console.log === "function") console.log(line);
  } catch (e) {
    // Logging must never affect request handling.
  }
}

export function onUsage(row, options) {
  try {
    if (!row || typeof row !== "object") return;
    const opts = resolveOptions(options);
    if (listContains(opts.excludeProviders, valueCandidates(pick(row, PROVIDER_KEYS)))) return;
    if (listContains(opts.excludeModels, valueCandidates(pick(row, MODEL_KEYS)))) return;

    const now = nowMs();
    const provider = readProvider(row), model = readModel(row);
    const account = readAccount(row), keyId = readKey(row);
    const output = readNumber(row, OUTPUT_KEYS), reasoning = readNumber(row, REASONING_KEYS);
    const visible = output !== null && reasoning !== null ? output - reasoning : null;
    const separationKnown = output !== null && reasoning !== null && output >= 0 && reasoning >= 0 &&
      visible !== null && visible > 0 && reasoning < visible;
    const durationMs = durationMsOf(row);
    const failure = statusFailed(row);
    const canJudge = !failure && separationKnown && durationMs !== null;
    const tps = separationKnown && durationMs !== null ? visible / (durationMs / 1000) : null;

    const subject = account ? "a:" + account : keyId ? "k:" + keyId : "u";
    const stateKey = provider + "\u0001" + model + "\u0001" + subject;
    let st = states.get(stateKey);
    if (!st) {
      st = { provider, model, account, key: keyId, streak: 0, blockedUntil: 0 };
      states.set(stateKey, st);
    } else {
      if (provider) st.provider = provider;
      if (model) st.model = model;
      if (account) st.account = account;
      if (keyId) st.key = keyId;
    }

    const wasBlocked = st.blockedUntil > now;
    let triggered = false, judged = false, slowNow = false, code;
    if (failure) code = "error";
    else if (!canJudge || tps === null) code = "skipped";
    else {
      judged = true;
      slowNow = tps < opts.minTps;
      if (!wasBlocked) {
        if (slowNow) {
          st.streak += 1;
          if (st.streak >= opts.slowConsecutive) {
            st.blockedUntil = now + opts.slowBlockMs;
            st.streak = 0;
            triggered = true;
          }
        } else st.streak = 0;
      }
      code = triggered ? "slow_blocked" : slowNow ? "slow_tps" : "fast_tps";
    }
    const blockedNow = st.blockedUntil > now;
    pushSample(now, judged, slowNow, failure);
    emitLog(row, { provider, model, account, key: keyId, tps }, code, opts, now, st.streak, blockedNow);
  } catch (e) {
    // Usage accounting must never throw into the gateway.
  }
}

function identityHints(seat, pool, options) {
  const parts = [seat, pool && typeof pool === "object" ? pool : null, options && typeof options === "object" ? options : null];
  let provider = "", model = "";
  for (let i = 0; i < parts.length && !provider; i++) {
    const p = parts[i];
    if (p) provider = idOf(p.provider !== undefined ? p.provider : p.providerId !== undefined ? p.providerId : p.provider_id, PROVIDER_FIELDS);
  }
  for (let i = 0; i < parts.length && !model; i++) {
    const p = parts[i];
    if (p) model = idOf(p.model !== undefined ? p.model : p.modelId !== undefined ? p.modelId : p.request_model, MODEL_FIELDS);
  }
  return { provider, model };
}

function seatIsSlow(seat, pool, options, now) {
  if (!seat || typeof seat !== "object") return false;
  const hints = identityHints(seat, pool, options);
  const seatAccount = readAccount(seat), seatKey = readKey(seat);
  if (!seatAccount && !seatKey) return false;
  for (const st of states.values()) {
    if (!(st.blockedUntil > now || st.streak > 0)) continue;
    if (hints.provider && st.provider && hints.provider !== st.provider) continue;
    if (hints.model && st.model && hints.model !== st.model) continue;
    if (seatAccount && st.account && seatAccount === st.account) return true;
    if (seatKey && st.key && seatKey === st.key) return true;
  }
  return false;
}

function peakWardenStrategy(pool, seats, options) {
  const n = Array.isArray(seats) ? seats.length : 0;
  const fallback = [];
  for (let i = 0; i < n; i++) fallback.push(i);
  try {
    if (n === 0) return fallback;
    const now = nowMs(), normal = [], slow = [];
    for (let i = 0; i < n; i++) {
      let isSlow = false;
      try {
        isSlow = seatIsSlow(seats[i], pool, options, now);
      } catch (e) {
        isSlow = false;
      }
      if (isSlow) slow.push(i);
      else normal.push(i);
    }
    return normal.concat(slow);
  } catch (e) {
    return fallback;
  }
}

export const strategies = { "peak-warden": peakWardenStrategy };
