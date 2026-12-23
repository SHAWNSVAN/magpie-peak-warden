// Non-stream response guard for Magpie gateway middleware.
// Pure standard JS only (moejs compatible): no Node APIs, timers, fetch, or
// dependencies. Edits only repairable text (DSML leak, garbled characters);
// unrecoverable findings are logged and the response is left untouched.

import {
  DSML_RE,
  isGarbledChar,
  garbledLimitOf,
  createDegenerationDetector,
  TRUNCATION_MARKER,
} from "./text-guard.js";
import { isKnownProtocol } from "./protocols.js";

export const TOOL_DEFS_STATE_KEY = "peak-warden-tool-defs";

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return typeof obj === "object" && obj !== null && Object.prototype.hasOwnProperty.call(obj, key);
}

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isObj(v)) {
    const out = {};
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) out[keys[i]] = clone(v[keys[i]]);
    return out;
  }
  return v;
}

function requiredList(schema) {
  if (!isObj(schema) || !Array.isArray(schema.required)) return [];
  const out = [];
  for (let i = 0; i < schema.required.length; i++) {
    if (typeof schema.required[i] === "string") out.push(schema.required[i]);
  }
  return out;
}

// Request tool definitions -> { [name]: { required: string[] } }.
export function extractToolDefs(body, protocol) {
  const defs = {};
  if (!isObj(body) || !Array.isArray(body.tools)) return defs;
  const add = (name, schema) => {
    if (typeof name !== "string" || name === "") return;
    defs[name] = { required: requiredList(schema) };
  };
  for (let i = 0; i < body.tools.length; i++) {
    const t = body.tools[i];
    if (!isObj(t)) continue;
    if (protocol === "gemini") {
      const decls = Array.isArray(t.functionDeclarations)
        ? t.functionDeclarations
        : Array.isArray(t.function_declarations)
          ? t.function_declarations
          : null;
      if (decls) {
        for (let j = 0; j < decls.length; j++) {
          const d = decls[j];
          if (!isObj(d)) continue;
          add(d.name, d.parameters || d.input_schema || d.schema);
        }
        continue;
      }
      add(t.name, t.parameters || t.input_schema || t.schema);
      continue;
    }
    const fn = isObj(t.function) ? t.function : t;
    const name = typeof t.name === "string" ? t.name : typeof fn.name === "string" ? fn.name : undefined;
    const schema =
      t.input_schema || t.parameters || fn.input_schema || fn.parameters || t.schema || fn.schema;
    add(name, schema);
  }
  return defs;
}

function collectSlots(protocol, body) {
  const slots = [];
  const push = (parent, key, kind) => slots.push({ parent, key, kind });

  if (protocol === "chat") {
    const choices = Array.isArray(body.choices) ? body.choices : [];
    for (let i = 0; i < choices.length; i++) {
      const c = choices[i];
      if (!isObj(c)) continue;
      if (isObj(c.message)) {
        const m = c.message;
        if (typeof m.reasoning_content === "string") push(m, "reasoning_content", "reasoning");
        if (typeof m.reasoning === "string") push(m, "reasoning", "reasoning");
        if (typeof m.content === "string") push(m, "content", "text");
        else if (Array.isArray(m.content)) {
          for (let j = 0; j < m.content.length; j++) {
            const p = m.content[j];
            if (!isObj(p) || typeof p.text !== "string") continue;
            push(p, "text", p.type === "reasoning" ? "reasoning" : "text");
          }
        }
        if (typeof m.refusal === "string") push(m, "refusal", "text");
      } else if (typeof c.text === "string") {
        push(c, "text", "text");
      }
    }
    return slots;
  }

  if (protocol === "anthropic") {
    const content = Array.isArray(body.content) ? body.content : [];
    for (let i = 0; i < content.length; i++) {
      const b = content[i];
      if (!isObj(b)) continue;
      if (b.type === "text" && typeof b.text === "string") push(b, "text", "text");
      else if (b.type === "thinking" && typeof b.thinking === "string") push(b, "thinking", "reasoning");
    }
    return slots;
  }

  if (protocol === "responses") {
    const output = Array.isArray(body.output) ? body.output : [];
    for (let i = 0; i < output.length; i++) {
      const item = output[i];
      if (!isObj(item)) continue;
      if (item.type === "reasoning") {
        if (Array.isArray(item.summary)) {
          for (let j = 0; j < item.summary.length; j++) {
            const p = item.summary[j];
            if (isObj(p) && typeof p.text === "string") push(p, "text", "reasoning");
          }
        }
        if (Array.isArray(item.content)) {
          for (let j = 0; j < item.content.length; j++) {
            const p = item.content[j];
            if (isObj(p) && typeof p.text === "string") push(p, "text", "reasoning");
          }
        }
        if (typeof item.text === "string") push(item, "text", "reasoning");
      } else if (item.type === "message" || item.type === undefined) {
        if (typeof item.content === "string") push(item, "content", "text");
        else if (Array.isArray(item.content)) {
          for (let j = 0; j < item.content.length; j++) {
            const p = item.content[j];
            if (!isObj(p)) continue;
            if (typeof p.text === "string" && (p.type === "output_text" || p.type === "text" || p.type === undefined)) {
              push(p, "text", "text");
            } else if (typeof p.refusal === "string") {
              push(p, "refusal", "text");
            }
          }
        }
      } else if (item.type === "output_text" && typeof item.text === "string") {
        push(item, "text", "text");
      }
    }
    return slots;
  }

  if (protocol === "gemini") {
    const candidates = Array.isArray(body.candidates) ? body.candidates : [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!isObj(c)) continue;
      const parts = isObj(c.content) && Array.isArray(c.content.parts) ? c.content.parts : [];
      for (let j = 0; j < parts.length; j++) {
        const p = parts[j];
        if (!isObj(p) || typeof p.text !== "string") continue;
        push(p, "text", p.thought === true ? "reasoning" : "text");
      }
    }
    return slots;
  }

  return slots;
}

function collectToolCalls(protocol, body) {
  const calls = [];
  const add = (name, raw) => calls.push({ name, raw });

  if (protocol === "chat") {
    const choices = Array.isArray(body.choices) ? body.choices : [];
    for (let i = 0; i < choices.length; i++) {
      const c = choices[i];
      if (!isObj(c) || !isObj(c.message)) continue;
      const m = c.message;
      if (Array.isArray(m.tool_calls)) {
        for (let j = 0; j < m.tool_calls.length; j++) {
          const tc = m.tool_calls[j];
          if (!isObj(tc)) continue;
          const fn = isObj(tc.function) ? tc.function : tc;
          add(fn.name, fn.arguments !== undefined ? fn.arguments : tc.arguments);
        }
      }
      if (isObj(m.function_call)) add(m.function_call.name, m.function_call.arguments);
    }
    return calls;
  }

  if (protocol === "anthropic") {
    const content = Array.isArray(body.content) ? body.content : [];
    for (let i = 0; i < content.length; i++) {
      const b = content[i];
      if (!isObj(b)) continue;
      if (b.type === "tool_use" || b.type === "server_tool_use" || b.type === "mcp_tool_use") {
        add(b.name, b.input);
      }
    }
    return calls;
  }

  if (protocol === "responses") {
    const output = Array.isArray(body.output) ? body.output : [];
    for (let i = 0; i < output.length; i++) {
      const item = output[i];
      if (!isObj(item)) continue;
      if (item.type === "function_call" || item.type === "custom_tool_call" || item.type === "mcp_call") {
        const raw = item.arguments !== undefined ? item.arguments : item.input !== undefined ? item.input : item.args;
        add(item.name, raw);
      }
    }
    return calls;
  }

  if (protocol === "gemini") {
    const candidates = Array.isArray(body.candidates) ? body.candidates : [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!isObj(c)) continue;
      const parts = isObj(c.content) && Array.isArray(c.content.parts) ? c.content.parts : [];
      for (let j = 0; j < parts.length; j++) {
        const p = parts[j];
        if (!isObj(p)) continue;
        const fc = isObj(p.functionCall) ? p.functionCall : isObj(p.function_call) ? p.function_call : null;
        if (fc) add(fc.name, fc.args !== undefined ? fc.args : fc.arguments);
      }
    }
    return calls;
  }

  return calls;
}

function parseArgs(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, args: {} };
  if (typeof raw === "string") {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, args: null };
    }
    if (!isObj(parsed)) return { ok: false, args: null };
    return { ok: true, args: parsed };
  }
  if (isObj(raw)) return { ok: true, args: raw };
  return { ok: false, args: null };
}

function detectToolCodes(calls, ctx) {
  const codes = new Set();
  const defs = ctx && isObj(ctx.state) ? ctx.state[TOOL_DEFS_STATE_KEY] : undefined;
  const hasDefs = isObj(defs) && Object.keys(defs).length > 0;
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const parsed = parseArgs(call.raw);
    if (!parsed.ok) {
      codes.add("tool_bad_json");
      continue;
    }
    if (!hasDefs) continue;
    if (typeof call.name !== "string" || !hasOwn(defs, call.name)) {
      codes.add("tool_unknown");
      continue;
    }
    const entry = defs[call.name];
    const req = isObj(entry) && Array.isArray(entry.required) ? entry.required : [];
    for (let j = 0; j < req.length; j++) {
      if (typeof req[j] === "string" && !hasOwn(parsed.args, req[j])) {
        codes.add("tool_missing_required");
        break;
      }
    }
  }
  return codes;
}

function detectLoop(slots) {
  const textDet = createDegenerationDetector();
  const reasonDet = createDegenerationDetector();
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const v = s.parent[s.key];
    if (typeof v !== "string") continue;
    if (s.kind === "text") textDet.feed(v);
    else reasonDet.feed(v);
  }
  return textDet.flush() || reasonDet.flush();
}

function detectFinishCodes(protocol, body, hasCalls, hasVisibleText) {
  const codes = new Set();

  if (protocol === "chat") {
    const choices = Array.isArray(body.choices) ? body.choices : [];
    let sawChoice = false;
    for (let i = 0; i < choices.length; i++) {
      const c = choices[i];
      if (!isObj(c)) continue;
      sawChoice = true;
      const fr = c.finish_reason;
      if (fr === "length") {
        codes.add("truncated");
      } else if (fr === "stop") {
        if (hasCalls) codes.add("bad_finish");
        else if (!hasVisibleText) codes.add("silent_stop");
      } else if (fr === "tool_calls" || fr === "function_call") {
        if (!hasCalls) codes.add("bad_finish");
      } else {
        codes.add("bad_finish");
      }
    }
    if (!sawChoice) codes.add("bad_finish");
    return codes;
  }

  if (protocol === "anthropic") {
    const sr = body.stop_reason;
    if (sr === "max_tokens") codes.add("truncated");
    else if (sr === "end_turn" || sr === "stop_sequence") {
      if (hasCalls) codes.add("bad_finish");
      else if (!hasVisibleText) codes.add("silent_stop");
    } else if (sr === "tool_use") {
      if (!hasCalls) codes.add("bad_finish");
    } else {
      codes.add("bad_finish");
    }
    return codes;
  }

  if (protocol === "responses") {
    const status = body.status;
    if (status === "incomplete") codes.add("truncated");
    else if (status === "completed") {
      if (!hasCalls && !hasVisibleText) codes.add("silent_stop");
    } else {
      codes.add("bad_finish");
    }
    return codes;
  }

  if (protocol === "gemini") {
    const candidates = Array.isArray(body.candidates) ? body.candidates : [];
    let sawCandidate = false;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!isObj(c)) continue;
      sawCandidate = true;
      const fr = c.finishReason !== undefined ? c.finishReason : c.finish_reason;
      if (fr === "MAX_TOKENS") {
        codes.add("truncated");
      } else if (fr === "STOP") {
        if (!hasCalls && !hasVisibleText) codes.add("silent_stop");
      } else {
        codes.add("bad_finish");
      }
    }
    if (!sawCandidate) codes.add("bad_finish");
    return codes;
  }

  return codes;
}

function cleanSlots(protocol, slots, options) {
  const limit = garbledLimitOf(options || {});
  const values = new Array(slots.length);
  const codes = new Set();
  let garbledCount = 0;
  let truncated = false;
  let changed = false;

  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const raw = typeof s.parent[s.key] === "string" ? s.parent[s.key] : "";
    if (truncated) {
      values[i] = "";
      if (raw !== "") changed = true;
      continue;
    }
    if (raw === "") {
      values[i] = "";
      continue;
    }
    let cleaned = "";
    let cutHere = false;
    for (const ch of Array.from(raw)) {
      if (isGarbledChar(ch)) {
        garbledCount++;
        if (garbledCount > limit) {
          cutHere = true;
          codes.add("garbled");
          break;
        }
        continue;
      }
      cleaned += ch;
    }
    const m = DSML_RE.exec(cleaned);
    if (m) {
      cleaned = cleaned.slice(0, m.index);
      cutHere = true;
      codes.add("nonstream_dsml_leak");
    }
    if (cutHere) {
      truncated = true;
      changed = true;
      values[i] = cleaned;
    } else {
      values[i] = cleaned;
      if (cleaned !== raw) changed = true;
    }
  }

  return { values, codes, truncated, changed };
}

function applyTruncationSignal(protocol, out) {
  if (protocol === "chat") {
    const choices = Array.isArray(out.choices) ? out.choices : [];
    let applied = false;
    for (let i = 0; i < choices.length; i++) {
      const c = choices[i];
      if (!isObj(c)) continue;
      applied = true;
      if (
        c.finish_reason === undefined ||
        c.finish_reason === null ||
        c.finish_reason === "" ||
        c.finish_reason === "stop"
      ) {
        c.finish_reason = "content_filter";
      }
    }
    return applied;
  }

  if (protocol === "anthropic") {
    const sr = out.stop_reason;
    if (
      sr === undefined ||
      sr === null ||
      sr === "" ||
      sr === "end_turn" ||
      sr === "stop_sequence"
    ) {
      out.stop_reason = "max_tokens";
    }
    return true;
  }

  if (protocol === "responses") {
    if (
      out.status === undefined ||
      out.status === null ||
      out.status === "" ||
      out.status === "completed"
    ) {
      out.status = "incomplete";
    }
    if (!isObj(out.incomplete_details)) out.incomplete_details = { reason: "content_filter" };
    return true;
  }

  if (protocol === "gemini") {
    const candidates = Array.isArray(out.candidates) ? out.candidates : [];
    let applied = false;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!isObj(c)) continue;
      applied = true;
      if (
        c.finishReason === undefined ||
        c.finishReason === null ||
        c.finishReason === "" ||
        c.finishReason === "STOP"
      ) {
        c.finishReason = "MAX_TOKENS";
      } else if (c.finish_reason === "STOP") {
        c.finish_reason = "MAX_TOKENS";
      }
    }
    return applied;
  }

  return false;
}

function appendFallbackMarker(protocol, out) {
  const slots = collectSlots(protocol, out);
  for (let i = slots.length - 1; i >= 0; i--) {
    if (slots[i].kind !== "text") continue;
    const v = slots[i].parent[slots[i].key];
    if (typeof v === "string" && !v.includes(TRUNCATION_MARKER)) {
      slots[i].parent[slots[i].key] = v + TRUNCATION_MARKER;
    }
    return;
  }
}

export function handleResponse(body, ctx, log, options) {
  if (!isObj(body)) return body;
  const protocol = ctx && ctx.protocol;
  if (!isKnownProtocol(protocol)) return body;

  const slots = collectSlots(protocol, body);
  const calls = collectToolCalls(protocol, body);
  let hasVisibleText = false;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (s.kind !== "text") continue;
    const v = s.parent[s.key];
    if (typeof v === "string" && /\S/.test(v)) {
      hasVisibleText = true;
      break;
    }
  }

  const unfixable = new Set();
  if (detectLoop(slots)) unfixable.add("loop");
  for (const code of detectFinishCodes(protocol, body, calls.length > 0, hasVisibleText)) {
    unfixable.add(code);
  }
  for (const code of detectToolCodes(calls, ctx)) unfixable.add(code);

  const logged = {};
  const emit = (code) => {
    if (logged[code]) return;
    logged[code] = true;
    if (typeof log === "function") log(code);
  };

  if (unfixable.size > 0) {
    for (const code of unfixable) emit(code);
    return body;
  }

  const cleaned = cleanSlots(protocol, slots, options);
  if (!cleaned.changed) return body;

  const out = clone(body);
  const outSlots = collectSlots(protocol, out);
  for (let i = 0; i < outSlots.length && i < cleaned.values.length; i++) {
    outSlots[i].parent[outSlots[i].key] = cleaned.values[i];
  }
  if (cleaned.truncated) {
    const applied = applyTruncationSignal(protocol, out);
    if (!applied) appendFallbackMarker(protocol, out);
  }
  for (const code of cleaned.codes) emit(code);
  return out;
}
