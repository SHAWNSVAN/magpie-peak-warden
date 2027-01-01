// Protocol adapters for Magpie gateway streaming events. Pure standard JS.
// Extract/rewrite text, reasoning, finish/stop state and end events; all
// text quality scanning lives in text-guard.js.

import {
  scanChunk,
  isGarbledChar,
  garbledLimitOf,
  createDegenerationDetector,
  TRUNCATION_MARKER,
} from "./text-guard.js";

export function isKnownProtocol(p) {
  return p === "chat" || p === "anthropic" || p === "responses" || p === "gemini";
}

export function createState() {
  return {
    choices: {},
    logged: {},
    garbledCount: 0,
    textLoop: createDegenerationDetector(),
    reasoningLoop: createDegenerationDetector(),
    sawVisibleText: false,
    sawToolCall: false,
    sawAnswer: false,
    garbledRemoved: false,
    truncated: false,
    flushed: false,
    stopSeen: false,
    stopKind: null,
    markerEmitted: false,
  };
}

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === "object") {
    const out = {};
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) out[keys[i]] = clone(v[keys[i]]);
    return out;
  }
  return v;
}

function channel(st, key) {
  let cs = st.choices[key];
  if (!cs || typeof cs !== "object") cs = st.choices[key] = { held: "", rheld: "", truncated: false };
  if (typeof cs.held !== "string") cs.held = "";
  if (typeof cs.rheld !== "string") cs.rheld = "";
  if (!cs.truncated) cs.truncated = false;
  return cs;
}

function stateTruncated(st, cs) {
  if (st.truncated) return true;
  if (cs && cs.truncated) return true;
  const keys = Object.keys(st.choices || {});
  for (let i = 0; i < keys.length; i++) {
    const ch = st.choices[keys[i]];
    if (ch && ch.truncated) return true;
  }
  return false;
}

function noteVisible(st, kind, text) {
  if (kind === "text" && text && /\S/.test(text)) st.sawVisibleText = true;
}

function markEnded(st, cs) {
  st.truncated = true;
  if (cs) cs.truncated = true;
}

function loopModeOf(cfg) {
  return cfg && cfg.loopMode === "truncate" ? "truncate" : "log";
}

function flushLoops(st, cs, protocol, onDetect, cfg) {
  if (st.flushed) return;
  st.flushed = true;
  if (st.truncated) return;
  const hitText = st.textLoop.flush();
  const hitReason = st.reasoningLoop.flush();
  if (hitText || hitReason) {
    if (loopModeOf(cfg) === "truncate") markEnded(st, cs);
    onDetect("loop");
  }
}

// Process one text/reasoning field: per-code-point garbled deletion/cutoff,
// DSML tail holdback (<=24 chars / <=96 UTF-8 bytes), and incremental loop
// detection. Returns the rewritten value; never mutates the input event.
function processField(raw, kind, cs, st, cfg, protocol, isFinal, onDetect) {
  const heldKey = kind === "text" ? "held" : "rheld";
  const input = typeof raw === "string" ? raw : "";
  const hadHeld = cs[heldKey] !== "";
  if (input === "" && !(isFinal && hadHeld)) {
    return { value: input, changed: false, suppressed: false };
  }
  if (cs.truncated || st.truncated) {
    cs[heldKey] = "";
    return { value: "", changed: input !== "" || hadHeld, suppressed: input !== "" };
  }

  // 1. Delete garbled chars / stop at the char crossing the limit.
  let cleaned = "";
  let truncatedNow = false;
  let detection = null;
  for (const ch of Array.from(input)) {
    if (isGarbledChar(ch)) {
      st.garbledCount++;
      st.garbledRemoved = true;
      if (st.garbledCount > cfg.garbledLimit) {
        truncatedNow = true;
        detection = "garbled";
        break;
      }
      continue;
    }
    cleaned += ch;
  }

  // 2. DSML scan over held + current cleaned segment (not per char: a
  // marker prefix may grow to 24 chars before "DSML" completes in next event).
  let held = cs[heldKey];
  let work = "";
  if (truncatedNow) {
    const res = scanChunk(held, cleaned, false);
    work = res.out;
    if (res.leak) {
      detection = "dsml_leak";
      work = res.out;
    }
    held = "";
  } else {
    const res = scanChunk(held, cleaned, isFinal);
    held = res.held;
    work = res.out;
    if (res.leak) {
      truncatedNow = true;
      detection = "dsml_leak";
      held = "";
    }
  }

  // 3. Loop detection on the emitted segment; log only by default, or cut
  // at the trigger point when loopMode is explicitly "truncate".
  let out = work;
  if (work) {
    if (truncatedNow) {
      noteVisible(st, kind, work);
    } else {
      const det = kind === "text" ? st.textLoop : st.reasoningLoop;
      const fed = det.feed(work);
      if (fed.triggered && loopModeOf(cfg) === "truncate") {
        out = fed.consumed > 0 ? work.slice(0, fed.consumed) : "";
        noteVisible(st, kind, out);
        truncatedNow = true;
        detection = "loop";
        held = "";
      } else {
        noteVisible(st, kind, work);
        if (fed.triggered) onDetect("loop");
      }
    }
  }

  if (truncatedNow) {
    held = "";
    cs.held = "";
    cs.rheld = "";
    if (protocol === "responses" && kind === "text" && !st.markerEmitted) {
      out += TRUNCATION_MARKER;
      st.markerEmitted = true;
    }
    markEnded(st, cs);
    onDetect(detection);
  }

  cs[heldKey] = held;
  const changed = out !== input;
  return {
    value: out,
    changed,
    suppressed: input !== "" && out === "",
  };
}

function hasVisibleOutput(choice) {
  if (!choice || typeof choice !== "object") return true;
  if (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== "") return true;
  const delta = choice.delta;
  if (delta && typeof delta === "object") {
    const keys = Object.keys(delta);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "content" || k === "reasoning_content" || k === "reasoning") {
        if (typeof delta[k] === "string" && delta[k] !== "") return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

function chatKind(r) {
  if (r === "stop") return "stop";
  if (r === "length") return "max-tokens";
  if (r === "tool_calls" || r === "function_call") return "tool-calls";
  if (r === "content_filter") return "content-filter";
  if (r === "error" || r === "aborted") return "error";
  return "other";
}

function classifyChatStop(rawReason, st, cs) {
  const kind = chatKind(rawReason);
  const dirty = stateTruncated(st, cs);
  if (dirty) {
    return { kind, dirty: true, truncated: true, code: null, rewrite: rawReason === "stop" };
  }
  if (kind === "max-tokens") {
    return { kind, dirty: false, truncated: true, code: "truncated", rewrite: false };
  }
  if (kind === "stop") {
    if (!st.sawVisibleText && !st.sawAnswer) {
      return { kind, dirty: false, truncated: true, code: "silent_stop", rewrite: true };
    }
    return { kind, dirty: false, truncated: false, code: null, rewrite: false };
  }
  if (kind === "tool-calls") {
    if (!st.sawToolCall) {
      return { kind, dirty: false, truncated: true, code: "bad_finish", rewrite: true };
    }
    return { kind, dirty: false, truncated: false, code: null, rewrite: false };
  }
  if (kind === "error" || kind === "other") {
    return { kind, dirty: false, truncated: true, code: "finish_error", rewrite: false };
  }
  return { kind, dirty: false, truncated: false, code: null, rewrite: false };
}

function handleChat(event, st, cfg, onDetect) {
  if (!Array.isArray(event.choices)) return event;
  const outChoices = [];
  let eventChanged = false;
  let suppressedAny = false;

  for (let i = 0; i < event.choices.length; i++) {
    const c = event.choices[i];
    if (!c || typeof c !== "object") {
      outChoices.push(c);
      continue;
    }
    const key = typeof c.index === "number" ? String(c.index) : "0";
    const cs = channel(st, key);
    const hasDelta = c.delta && typeof c.delta === "object";
    if (hasDelta) {
      if ((Array.isArray(c.delta.tool_calls) && c.delta.tool_calls.length > 0) || c.delta.function_call) {
        st.sawToolCall = true;
        st.sawAnswer = true;
      }
    }
    const finishRaw = c.finish_reason;
    const isFinish = finishRaw !== undefined && finishRaw !== null && finishRaw !== "";
    let newDelta = null;
    let deltaChanged = false;

    function ensureDelta() {
      if (!newDelta) newDelta = clone(c.delta);
      return newDelta;
    }

    function apply(name, kind, markAnswer) {
      if (!hasDelta || typeof c.delta[name] !== "string") return;
      const raw = c.delta[name];
      if (markAnswer && raw !== "") st.sawAnswer = true;
      const res = processField(raw, kind, cs, st, cfg, "chat", isFinish, onDetect);
      if (!res.changed) return;
      const nd = ensureDelta();
      if (res.value === "") delete nd[name];
      else nd[name] = res.value;
      deltaChanged = true;
      if (res.suppressed && raw !== "") suppressedAny = true;
    }

    apply("content", "text");
    apply("refusal", "text", true);
    apply("reasoning_content", "reasoning");
    apply("reasoning", "reasoning");

    if (hasDelta && Array.isArray(c.delta.content)) {
      const parts = c.delta.content;
      let outParts = null;
      for (let j = 0; j < parts.length; j++) {
        const p = parts[j];
        if (!p || typeof p !== "object") continue;
        const textKey = typeof p.text === "string" ? "text" : typeof p.refusal === "string" ? "refusal" : null;
        if (!textKey) {
          if (p.type !== "reasoning" && Object.keys(p).length > 0) st.sawAnswer = true;
          continue;
        }
        const raw = p[textKey];
        const kind = p.type === "reasoning" ? "reasoning" : "text";
        if (kind === "text" && raw !== "") st.sawAnswer = true;
        const res = processField(raw, kind, cs, st, cfg, "chat", isFinish, onDetect);
        if (!res.changed) continue;
        if (!outParts) outParts = parts.map((part) => (part && typeof part === "object" ? clone(part) : part));
        if (res.value === "") delete outParts[j][textKey];
        else outParts[j][textKey] = res.value;
        deltaChanged = true;
        if (res.suppressed && raw !== "") suppressedAny = true;
      }
      if (outParts) ensureDelta().content = outParts;
    }

    if (isFinish) {
      // Release bounded tail prefixes on the finish frame (Chat finish frame
      // has a delta object, so no extra event is needed).
      if (cs.held) {
        const res = processField("", "text", cs, st, cfg, "chat", true, onDetect);
        if (res.changed) {
          if (!newDelta) newDelta = clone(hasDelta ? c.delta : {});
          if (res.value === "") delete newDelta.content;
          else newDelta.content = (typeof newDelta.content === "string" ? newDelta.content : "") + res.value;
          deltaChanged = true;
        }
      }
      if (cs.rheld) {
        const res = processField("", "reasoning", cs, st, cfg, "chat", true, onDetect);
        if (res.changed) {
          if (!newDelta) newDelta = clone(hasDelta ? c.delta : {});
          const rKey = typeof newDelta.reasoning === "string" ? "reasoning" : "reasoning_content";
          if (res.value === "") delete newDelta[rKey];
          else newDelta[rKey] = (typeof newDelta[rKey] === "string" ? newDelta[rKey] : "") + res.value;
          deltaChanged = true;
        }
      }
    }

    let finishChanged = false;
    if (isFinish) {
      if (!st.flushed) flushLoops(st, cs, "chat", onDetect, cfg);
      const term = classifyChatStop(finishRaw, st, cs);
      if (term.code) onDetect(term.code);
      if (term.truncated) markEnded(st, cs);
      if (term.rewrite) finishChanged = true;
      st.stopSeen = true;
      st.stopKind = term.kind;
    }

    let finalChoice = c;
    if (deltaChanged || finishChanged) {
      finalChoice = clone(c);
      if (deltaChanged) finalChoice.delta = newDelta || {};
      if (finishChanged) finalChoice.finish_reason = "content_filter";
      eventChanged = true;
    }
    outChoices.push(finalChoice);
  }

  if (!eventChanged) return event;
  if (suppressedAny) {
    let visible = false;
    for (let i = 0; i < outChoices.length; i++) {
      if (hasVisibleOutput(outChoices[i])) {
        visible = true;
        break;
      }
    }
    if (!visible) return null;
  }
  const result = clone(event);
  result.choices = outChoices;
  return result;
}

function anthropicKind(r) {
  if (r === "end_turn" || r === "stop_sequence") return "stop";
  if (r === "max_tokens") return "max-tokens";
  if (r === "tool_use") return "tool-calls";
  if (r === "error" || r === "aborted") return "error";
  if (r === undefined || r === null || r === "") return "incomplete";
  return "other";
}

function classifyAnthropicStop(raw, st, cs) {
  const kind = anthropicKind(raw);
  const dirty = stateTruncated(st, cs);
  if (dirty) {
    const rewrite = raw === "end_turn" || raw === "stop_sequence" || raw === undefined || raw === null || raw === "";
    return { kind, dirty: true, truncated: true, code: null, rewrite };
  }
  if (raw === undefined || raw === null || raw === "") {
    return { kind, dirty: false, truncated: true, code: "incomplete", rewrite: true };
  }
  if (kind === "max-tokens") {
    return { kind, dirty: false, truncated: true, code: "truncated", rewrite: false };
  }
  if (kind === "stop") {
    if (!st.sawVisibleText && !st.sawAnswer) {
      return { kind, dirty: false, truncated: true, code: "silent_stop", rewrite: true };
    }
    return { kind, dirty: false, truncated: false, code: null, rewrite: false };
  }
  if (kind === "tool-calls") {
    if (!st.sawToolCall) {
      return { kind, dirty: false, truncated: true, code: "bad_finish", rewrite: true };
    }
    return { kind, dirty: false, truncated: false, code: null, rewrite: false };
  }
  if (kind === "error" || kind === "other") {
    return { kind, dirty: false, truncated: true, code: "finish_error", rewrite: false };
  }
  return { kind, dirty: false, truncated: false, code: null, rewrite: false };
}

function classifyAnthropicMessageStop(st, cs) {
  if (!st.stopSeen) return { truncated: true, incomplete: true };
  return { truncated: stateTruncated(st, cs), incomplete: false };
}

function withholdChannelHeld(cs) {
  if (!cs || typeof cs !== "object") return false;
  const had = cs.held !== "" || cs.rheld !== "";
  cs.held = "";
  cs.rheld = "";
  return had;
}

function withholdAllAnthropicHeld(st) {
  const keys = Object.keys(st.choices || {});
  let withheld = false;
  for (let i = 0; i < keys.length; i++) {
    if (withholdChannelHeld(channel(st, keys[i]))) withheld = true;
  }
  return withheld;
}

function handleAnthropic(event, st, cfg, onDetect) {
  const type = event.type;
  if (type === "content_block_start") {
    const cb = event.content_block;
    if (cb && typeof cb === "object") {
      if (cb.type === "tool_use" || cb.type === "server_tool_use" || cb.type === "mcp_tool_use") {
        st.sawToolCall = true;
        st.sawAnswer = true;
      }
      if (typeof cb.text === "string" && cb.text !== "") {
        st.sawAnswer = true;
        const key = typeof event.index === "number" ? String(event.index) : "0";
        const cs = channel(st, key);
        const res = processField(cb.text, "text", cs, st, cfg, "anthropic", false, onDetect);
        if (res.changed) {
          const r = clone(event);
          r.content_block = clone(cb);
          r.content_block.text = res.value;
          return r;
        }
      }
    }
    return event;
  }
  if (type === "content_block_delta") {
    const d = event.delta;
    if (!d || typeof d !== "object") return event;
    if (d.type === "input_json_delta") {
      st.sawToolCall = true;
      st.sawAnswer = true;
      return event;
    }
    const key = typeof event.index === "number" ? String(event.index) : "0";
    const cs = channel(st, key);
    if (d.type === "text_delta" && typeof d.text === "string") {
      const res = processField(d.text, "text", cs, st, cfg, "anthropic", false, onDetect);
      if (!res.changed) return event;
      if (res.value === "" && d.text !== "") return null;
      const r = clone(event);
      r.delta = clone(d);
      r.delta.text = res.value;
      return r;
    }
    if (d.type === "thinking_delta" && typeof d.thinking === "string") {
      const res = processField(d.thinking, "reasoning", cs, st, cfg, "anthropic", false, onDetect);
      if (!res.changed) return event;
      if (res.value === "" && d.thinking !== "") return null;
      const r = clone(event);
      r.delta = clone(d);
      r.delta.thinking = res.value;
      return r;
    }
    return event;
  }
  if (type === "content_block_stop") {
    const key = typeof event.index === "number" ? String(event.index) : "0";
    const cs = channel(st, key);
    if (withholdChannelHeld(cs)) {
      // Keep the standard SSE close frame intact; withhold the ambiguous tail
      // suffix and make sure a normal terminal stop is reported as non-stop.
      onDetect("anthropic_tail_truncated");
      markEnded(st, cs);
    }
    return event;
  }
  if (type === "message_delta") {
    const cs = channel(st, "0");
    if (withholdAllAnthropicHeld(st)) {
      // Held tails left without a content_block_stop cannot be released as an
      // extra event under the one-event-in/one-event-out contract.
      onDetect("anthropic_tail_truncated");
      markEnded(st, cs);
    }
    if (!st.flushed) flushLoops(st, cs, "anthropic", onDetect, cfg);
    const d = event.delta && typeof event.delta === "object" ? event.delta : null;
    const raw = d ? d.stop_reason : undefined;
    const term = classifyAnthropicStop(raw, st, cs);
    let newReason = raw;
    let reasonChanged = false;
    if (term.rewrite) {
      newReason = "max_tokens";
      reasonChanged = true;
    }
    if (term.code) onDetect(term.code);
    if (term.truncated) markEnded(st, cs);
    st.stopSeen = true;
    st.stopKind = term.kind;
    if (!reasonChanged) return event;
    const r = clone(event);
    if (!r.delta || typeof r.delta !== "object") r.delta = {};
    else r.delta = clone(r.delta);
    r.delta.stop_reason = newReason;
    return r;
  }
  if (type === "message_stop") {
    const cs = channel(st, "0");
    if (!st.flushed) flushLoops(st, cs, "anthropic", onDetect, cfg);
    const term = classifyAnthropicMessageStop(st, cs);
    if (term.incomplete) {
      onDetect("incomplete");
      markEnded(st, cs);
      // Anthropic's message_stop has no stop_reason field; attach the signal
      // on the end frame without changing its event type.
      const r = clone(event);
      r.stop_reason = "max_tokens";
      r.delta = { stop_reason: "max_tokens" };
      return r;
    }
    return event;
  }
  if (type === "error") {
    onDetect("finish_error");
    markEnded(st, channel(st, "0"));
    return event;
  }
  return event;
}

function responsesOutputHasAnswer(resp) {
  const output = resp && Array.isArray(resp.output) ? resp.output : [];
  for (let i = 0; i < output.length; i++) {
    const it = output[i];
    if (!it || typeof it !== "object") continue;
    const t = it.type;
    if (t === "function_call" || t === "custom_tool_call" || t === "mcp_call") return true;
    if (t === "message" && Array.isArray(it.content)) {
      for (let j = 0; j < it.content.length; j++) {
        const p = it.content[j];
        if (!p || typeof p !== "object") continue;
        if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string" && p.text.trim()) return true;
        if (p.type === "refusal" && typeof p.refusal === "string" && p.refusal.trim()) return true;
        if (p.type && p.type !== "output_text" && p.type !== "text" && p.type !== "refusal" && p.type !== "reasoning" && p.type !== "reasoning_text" && p.type !== "summary_text") return true;
      }
    }
    if (t && t !== "message" && t !== "reasoning" && t !== "reasoning_text") return true;
  }
  return false;
}

function stripGarbledString(s) {
  let out = "";
  for (const ch of Array.from(s)) if (!isGarbledChar(ch)) out += ch;
  return out;
}

function scrubGarbledDeep(v) {
  if (Array.isArray(v)) return v.map(scrubGarbledDeep);
  if (v && typeof v === "object") {
    const out = {};
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const val = v[k];
      if (typeof val === "string" && (k === "text" || k === "delta" || k === "refusal")) {
        out[k] = stripGarbledString(val);
      } else {
        out[k] = scrubGarbledDeep(val);
      }
    }
    return out;
  }
  return v;
}

function rebuildResponsesText(raw, kind, cfg) {
  if (typeof raw !== "string" || raw === "") return raw;
  const fresh = createState();
  const cs = channel(fresh, "0");
  const res = processField(raw, kind, cs, fresh, cfg, "responses", true, () => {});
  let text = res.value;
  if ((fresh.truncated || cs.truncated) && !text.endsWith(TRUNCATION_MARKER)) {
    text += TRUNCATION_MARKER;
  }
  return text;
}

function rebuildResponsesItem(item, cfg) {
  if (!item || typeof item !== "object") return item;
  if (item.type === "message" && Array.isArray(item.content)) {
    let out = null;
    for (let i = 0; i < item.content.length; i++) {
      const part = item.content[i];
      if (!part || typeof part !== "object") continue;
      if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
        const next = rebuildResponsesText(part.text, "text", cfg);
        if (next !== part.text) {
          if (!out) out = clone(item);
          out.content[i].text = next;
        }
      }
    }
    return out || item;
  }
  if (item.type === "reasoning" || item.type === "reasoning_text") {
    let out = null;
    const rebuildParts = (key, allowed) => {
      const arr = item[key];
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i++) {
        const part = arr[i];
        if (!part || typeof part !== "object") continue;
        if (allowed.indexOf(part.type) === -1 || typeof part.text !== "string") continue;
        const next = rebuildResponsesText(part.text, "reasoning", cfg);
        if (next !== part.text) {
          if (!out) out = clone(item);
          out[key][i].text = next;
        }
      }
    };
    rebuildParts("summary", ["summary_text"]);
    rebuildParts("content", ["reasoning_text", "text"]);
    return out || item;
  }
  return item;
}

function markResponsesItemTruncated(item) {
  if (!item || typeof item !== "object") return item;
  if (item.type === "message" && Array.isArray(item.content)) {
    let out = null;
    for (let i = 0; i < item.content.length; i++) {
      const part = item.content[i];
      if (!part || typeof part !== "object") continue;
      if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
        if (!out) out = clone(item);
        out.content[i].text = TRUNCATION_MARKER;
      }
    }
    return out || item;
  }
  if (item.type === "reasoning" || item.type === "reasoning_text") {
    let out = null;
    const markParts = (key, allowed) => {
      const arr = item[key];
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i++) {
        const part = arr[i];
        if (!part || typeof part !== "object") continue;
        if (allowed.indexOf(part.type) === -1 || typeof part.text !== "string") continue;
        if (!out) out = clone(item);
        out[key][i].text = TRUNCATION_MARKER;
      }
    };
    markParts("summary", ["summary_text"]);
    markParts("content", ["reasoning_text", "text"]);
    return out || item;
  }
  return item;
}

function sanitizeResponsesEnd(event, st, reason, cfg) {
  const r = clone(event);
  if (r.response && typeof r.response === "object") {
    const rr = r.response;
    rr.status = "incomplete";
    if (!rr.incomplete_details) rr.incomplete_details = { reason: reason || "content_filter" };
    if (rr.output !== undefined) {
      const output = Array.isArray(rr.output) ? rr.output : [];
      const rebuilt = [];
      for (let i = 0; i < output.length; i++) {
        const item = rebuildResponsesItem(output[i], cfg);
        rebuilt.push(item === output[i] && st && st.truncated ? markResponsesItemTruncated(output[i]) : item);
      }
      rr.output = rebuilt;
    }
  }
  return r;
}

function classifyResponsesEnd(type, event, st, cs) {
  const dirty = stateTruncated(st, cs);
  if (dirty) return { dirty: true, truncated: true, code: null, sanitize: true };
  const resp = event.response && typeof event.response === "object" ? event.response : null;
  const status = resp ? resp.status : undefined;
  const isIncomplete = type === "response.incomplete" || status === "incomplete";
  if (isIncomplete) return { dirty: false, truncated: true, code: "truncated", sanitize: false };
  if (status === "failed") return { dirty: false, truncated: true, code: "finish_error", sanitize: false };
  if (status === undefined || status === null || status === "") {
    return { dirty: false, truncated: true, code: "incomplete", sanitize: true };
  }
  if (status === "completed") {
    if (st.sawToolCall || responsesOutputHasAnswer(resp) || st.sawVisibleText || st.sawAnswer) {
      return { dirty: false, truncated: false, code: null, sanitize: false };
    }
    return { dirty: false, truncated: true, code: "silent_stop", sanitize: true };
  }
  return { dirty: false, truncated: true, code: "finish_error", sanitize: false };
}

function appendResponsesTailText(resp, text) {
  if (!text) return;
  if (!Array.isArray(resp.output)) resp.output = [];
  const output = resp.output;
  for (let i = output.length - 1; i >= 0; i--) {
    const it = output[i];
    if (!it || it.type !== "message" || !Array.isArray(it.content)) continue;
    for (let j = it.content.length - 1; j >= 0; j--) {
      const p = it.content[j];
      if (p && (p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
        if (!p.text.endsWith(text)) p.text += text;
        return;
      }
    }
    it.content.push({ type: "output_text", text: text });
    return;
  }
  output.push({
    type: "message",
    id: "msg_tail",
    role: "assistant",
    content: [{ type: "output_text", text: text }],
  });
}

function appendResponsesTailReasoning(resp, text) {
  if (!text) return;
  if (!Array.isArray(resp.output)) resp.output = [];
  const output = resp.output;
  for (let i = output.length - 1; i >= 0; i--) {
    const it = output[i];
    if (!it || it.type !== "reasoning" || !Array.isArray(it.summary)) continue;
    for (let j = it.summary.length - 1; j >= 0; j--) {
      const p = it.summary[j];
      if (p && typeof p.text === "string") {
        if (!p.text.endsWith(text)) p.text += text;
        return;
      }
    }
    it.summary.push({ type: "summary_text", text: text });
    return;
  }
  output.push({ type: "reasoning", summary: [{ type: "summary_text", text: text }] });
}

function handleResponses(event, st, cfg, onDetect) {
  const type = event.type;
  const key = typeof event.output_index === "number" ? String(event.output_index) : "0";
  const cs = channel(st, key);

  if (type === "response.output_text.delta" && typeof event.delta === "string") {
    const res = processField(event.delta, "text", cs, st, cfg, "responses", false, onDetect);
    if (!res.changed) return event;
    if (res.value === "" && event.delta !== "") return null;
    const r = clone(event);
    r.delta = res.value;
    return r;
  }
  if (type === "response.refusal.delta" && typeof event.delta === "string") {
    if (event.delta !== "") st.sawAnswer = true;
    const res = processField(event.delta, "text", cs, st, cfg, "responses", false, onDetect);
    if (!res.changed) return event;
    if (res.value === "" && event.delta !== "") return null;
    const r = clone(event);
    r.delta = res.value;
    return r;
  }
  if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
    if (typeof event.delta !== "string") return event;
    const res = processField(event.delta, "reasoning", cs, st, cfg, "responses", false, onDetect);
    if (!res.changed) return event;
    if (res.value === "" && event.delta !== "") return null;
    const r = clone(event);
    r.delta = res.value;
    return r;
  }
  if (type === "response.output_text.done" || type === "response.reasoning_summary_text.done" || type === "response.reasoning_text.done") {
    if (st.truncated || cs.truncated) return null;
    const isText = type === "response.output_text.done";
    if (isText ? cs.held : cs.rheld) {
      const res = processField("", isText ? "text" : "reasoning", cs, st, cfg, "responses", true, onDetect);
      if (st.truncated || cs.truncated) return null;
      if (res.value !== "") {
        const r = clone(event);
        r.type = type.slice(0, -4) + "delta";
        delete r.text;
        r.delta = res.value;
        return st.garbledRemoved ? scrubGarbledDeep(r) : r;
      }
    }
    return st.garbledRemoved ? scrubGarbledDeep(event) : event;
  }
  if (type === "response.content_part.done" || type === "response.output_item.done") {
    if (type === "response.output_item.done" && event.item && typeof event.item === "object") {
      if (event.item.type === "function_call" || event.item.type === "custom_tool_call" || event.item.type === "mcp_call") {
        st.sawToolCall = true;
        st.sawAnswer = true;
      }
    }
    if (st.truncated || cs.truncated) {
      if (type !== "response.output_item.done") return null;
      if (!event.item || typeof event.item !== "object") return event;
      const rebuilt = rebuildResponsesItem(event.item, cfg);
      if (rebuilt === event.item) return event;
      const r = clone(event);
      r.item = rebuilt;
      return r;
    }
    return st.garbledRemoved ? scrubGarbledDeep(event) : event;
  }
  if (type === "response.output_item.added") {
    if (event.item && typeof event.item === "object") {
      if (event.item.type === "function_call" || event.item.type === "custom_tool_call" || event.item.type === "mcp_call") {
        st.sawToolCall = true;
        st.sawAnswer = true;
      }
    }
    return event;
  }
  if (type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta" || type === "response.mcp_call_arguments.delta") {
    st.sawToolCall = true;
    st.sawAnswer = true;
    return event;
  }
  if (type === "response.completed" || type === "response.incomplete") {
    let releasedText = "";
    let releasedReasoning = "";
    const keys = Object.keys(st.choices || {});
    for (let i = 0; i < keys.length; i++) {
      const ch = channel(st, keys[i]);
      if (ch.held) {
        const res = processField("", "text", ch, st, cfg, "responses", true, onDetect);
        if (res.value !== "") releasedText += res.value;
      }
      if (ch.rheld) {
        const res = processField("", "reasoning", ch, st, cfg, "responses", true, onDetect);
        if (res.value !== "") releasedReasoning += res.value;
      }
    }
    if (!st.flushed) flushLoops(st, cs, "responses", onDetect, cfg);
    const term = classifyResponsesEnd(type, event, st, cs);
    if (term.dirty) {
      const r = sanitizeResponsesEnd(event, st, "content_filter", cfg);
      return r;
    }
    if (releasedText || releasedReasoning) {
      event = clone(event);
      if (!event.response || typeof event.response !== "object") event.response = {};
      appendResponsesTailText(event.response, releasedText);
      appendResponsesTailReasoning(event.response, releasedReasoning);
    }
    if (st.garbledRemoved) event = scrubGarbledDeep(event);
    if (term.code) onDetect(term.code);
    if (term.truncated) markEnded(st, cs);
    if (!term.truncated) {
      st.stopSeen = true;
      return event;
    }
    if (term.sanitize) {
      const reason = term.code === "incomplete" ? "missing_finish" : term.code;
      return sanitizeResponsesEnd(event, st, reason, cfg);
    }
    return event;
  }
  if (type === "response.failed" || type === "error") {
    onDetect("finish_error");
    markEnded(st, cs);
    return event;
  }
  return event;
}

function geminiKind(r) {
  if (r === "STOP") return "stop";
  if (r === "MAX_TOKENS") return "max-tokens";
  if (r === "MALFORMED_FUNCTION_CALL" || r === "UNEXPECTED_TOOL_CALL") return "bad-finish";
  return "error";
}

function classifyGeminiStop(raw, st, cs) {
  const kind = geminiKind(raw);
  const dirty = stateTruncated(st, cs);
  if (dirty) {
    return { kind, dirty: true, truncated: true, code: null, rewrite: raw === "STOP" };
  }
  if (kind === "max-tokens") {
    return { kind, dirty: false, truncated: true, code: "truncated", rewrite: false };
  }
  if (kind === "stop") {
    if (st.sawToolCall) return { kind, dirty: false, truncated: false, code: null, rewrite: false };
    if (!st.sawVisibleText && !st.sawAnswer) {
      return { kind, dirty: false, truncated: true, code: "silent_stop", rewrite: true };
    }
    return { kind, dirty: false, truncated: false, code: null, rewrite: false };
  }
  if (kind === "bad-finish") {
    return { kind, dirty: false, truncated: true, code: "bad_finish", rewrite: false };
  }
  return { kind, dirty: false, truncated: true, code: "finish_error", rewrite: false };
}

function handleGemini(event, st, cfg, onDetect) {
  if (!Array.isArray(event.candidates)) {
    if (event.promptFeedback && event.promptFeedback.blockReason) {
      onDetect("finish_error");
      markEnded(st, channel(st, "0"));
    }
    return event;
  }
  const outCandidates = [];
  let eventChanged = false;

  for (let i = 0; i < event.candidates.length; i++) {
    const c = event.candidates[i];
    if (!c || typeof c !== "object") {
      outCandidates.push(c);
      continue;
    }
    const key = typeof c.index === "number" ? String(c.index) : String(i);
    const cs = channel(st, key);
    const hasFinish = c.finishReason !== undefined && c.finishReason !== null && c.finishReason !== "";
    const parts = c.content && Array.isArray(c.content.parts) ? c.content.parts : null;
    let outParts = null;
    let partsChanged = false;
    let nonText = false;

    if (parts) {
      let lastTextIndex = -1;
      for (let j = 0; j < parts.length; j++) {
        const p = parts[j];
        if (p && typeof p === "object" && typeof p.text === "string") lastTextIndex = j;
      }
      outParts = [];
      for (let j = 0; j < parts.length; j++) {
        const p = parts[j];
        if (!p || typeof p !== "object") {
          outParts.push(p);
          continue;
        }
        if (p.functionCall || p.function_call) {
          st.sawToolCall = true;
          st.sawAnswer = true;
          nonText = true;
        }
        if (p.inlineData || p.inline_data) {
          st.sawAnswer = true;
          nonText = true;
        }
        if (typeof p.text === "string") {
          const kind = p.thought === true ? "reasoning" : "text";
          const isFinalPart = hasFinish && j === lastTextIndex;
          const res = processField(p.text, kind, cs, st, cfg, "gemini", isFinalPart, onDetect);
          if (res.changed) {
            partsChanged = true;
            const np = clone(p);
            if (res.value === "") delete np.text;
            else np.text = res.value;
            if (Object.keys(np).length > 0) outParts.push(np);
            continue;
          }
        }
        if (Object.keys(p).length > 0) outParts.push(p);
      }
    }

    if (hasFinish) {
      // Same-event parts are scanned first (with isFinal on the last part),
      // then any still-held tail window is released before finish checks.
      const releasedParts = [];
      if (cs.held) {
        const res = processField("", "text", cs, st, cfg, "gemini", true, onDetect);
        if (res.value !== "") releasedParts.push({ text: res.value });
      }
      if (cs.rheld) {
        const res = processField("", "reasoning", cs, st, cfg, "gemini", true, onDetect);
        if (res.value !== "") releasedParts.push({ text: res.value, thought: true });
      }
      if (releasedParts.length > 0) {
        if (!outParts) outParts = [];
        for (let k = 0; k < releasedParts.length; k++) outParts.push(releasedParts[k]);
        partsChanged = true;
      }
    }

    let newC = null;
    let cChanged = false;
    if (partsChanged) {
      newC = clone(c);
      if (!newC.content || typeof newC.content !== "object") newC.content = {};
      else newC.content = clone(newC.content);
      newC.content.parts = outParts;
      cChanged = true;
      eventChanged = true;
    }

    if (hasFinish) {
      if (!st.flushed) flushLoops(st, cs, "gemini", onDetect, cfg);
      const raw = c.finishReason;
      const term = classifyGeminiStop(raw, st, cs);
      let newReason = raw;
      let reasonChanged = false;
      if (term.rewrite) {
        newReason = "MAX_TOKENS";
        reasonChanged = true;
      }
      if (term.code) onDetect(term.code);
      if (term.truncated) markEnded(st, cs);
      st.stopSeen = true;
      st.stopKind = term.kind;
      if (reasonChanged) {
        if (!newC) newC = clone(c);
        newC.finishReason = newReason;
        cChanged = true;
      }
    }

    const keptParts = parts ? outParts : null;
    if (!hasFinish && !nonText && keptParts && keptParts.length === 0) {
      eventChanged = true;
      continue;
    }
    if (cChanged) {
      outCandidates.push(newC);
      eventChanged = true;
    } else {
      outCandidates.push(c);
    }
  }

  if (!eventChanged) return event;
  if (outCandidates.length === 0) return null;
  const result = clone(event);
  result.candidates = outCandidates;
  return result;
}

// Cutoff classification for the tool guard only: whether the stream was cut
// short, not whether the terminal signal is self-contradictory. It must not
// depend on sawToolCall/sawVisibleText/sawAnswer, which the protocol handler
// has not yet updated for the current event when the tool guard runs.
export function isTruncatedTermination(protocol, event, st, key) {
  if (!st || typeof st !== "object" || !event || typeof event !== "object") return false;
  if (stateTruncated(st)) return true;
  if (protocol === "chat") {
    const choices = Array.isArray(event.choices) ? event.choices : [];
    for (let i = 0; i < choices.length; i++) {
      const c = choices[i];
      if (!c || typeof c !== "object") continue;
      const ck = typeof c.index === "number" ? String(c.index) : "0";
      if (key !== undefined && ck !== key) continue;
      if (c.finish_reason === "length") return true;
    }
    return false;
  }
  if (protocol === "anthropic") {
    if (event.type === "message_delta") {
      const d = event.delta && typeof event.delta === "object" ? event.delta : null;
      const raw = d ? d.stop_reason : undefined;
      return raw === "max_tokens" || raw === undefined || raw === null || raw === "";
    }
    if (event.type === "message_stop") return !st.stopSeen;
    return false;
  }
  if (protocol === "responses") {
    if (event.type === "response.failed" || event.type === "error") return true;
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      if (event.type === "response.incomplete") return true;
      const resp = event.response && typeof event.response === "object" ? event.response : null;
      const status = resp ? resp.status : undefined;
      return status !== "completed";
    }
    return false;
  }
  if (protocol === "gemini") {
    const cands = Array.isArray(event.candidates) ? event.candidates : [];
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      if (!c || typeof c !== "object") continue;
      const ck = typeof c.index === "number" ? String(c.index) : String(i);
      if (key !== undefined && ck !== key) continue;
      if (c.finishReason === "MAX_TOKENS") return true;
    }
    return false;
  }
  return false;
}

export function handleEvent(event, ctx, st, log, options) {
  if (!event || typeof event !== "object") return event;
  const cfg = {
    garbledLimit: garbledLimitOf(options || {}),
    loopMode: options && options.loopMode === "truncate" ? "truncate" : "log",
  };
  const onDetect = (code) => {
    if (!st.logged) st.logged = {};
    if (st.logged[code]) return;
    st.logged[code] = true;
    log(ctx, st, code);
  };
  const p = ctx.protocol;
  if (p === "chat") return handleChat(event, st, cfg, onDetect);
  if (p === "anthropic") return handleAnthropic(event, st, cfg, onDetect);
  if (p === "responses") return handleResponses(event, st, cfg, onDetect);
  if (p === "gemini") return handleGemini(event, st, cfg, onDetect);
  return event;
}
