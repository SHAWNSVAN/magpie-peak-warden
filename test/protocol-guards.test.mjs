import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const MARKER = "[magpie-peak-warden: truncated]";
const PROTOCOLS = ["chat", "anthropic", "responses", "gemini"];
const NORMAL = { chat: "stop", anthropic: "end_turn", responses: "completed", gemini: "STOP" };

function makeCtx(protocol, overrides = {}) {
  return {
    protocol,
    stream: true,
    model: "test-model",
    provider: "test-provider",
    account: "test-account",
    options: {},
    state: {},
    ...overrides,
  };
}

function textEventFor(protocol, text) {
  if (protocol === "chat") return { choices: [{ index: 0, delta: { content: text } }] };
  if (protocol === "anthropic") return { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
  if (protocol === "responses") {
    return { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text };
  }
  return { candidates: [{ content: { role: "model", parts: [{ text }] } }] };
}

function reasoningEventFor(protocol, text) {
  if (protocol === "chat") return { choices: [{ index: 0, delta: { reasoning_content: text } }] };
  if (protocol === "anthropic") return { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: text } };
  if (protocol === "responses") {
    return { type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: text };
  }
  return { candidates: [{ content: { role: "model", parts: [{ text, thought: true }] } }] };
}

function finishEventFor(protocol, reason = NORMAL[protocol], fullText = "") {
  if (protocol === "chat") return { choices: [{ index: 0, delta: {}, finish_reason: reason }] };
  if (protocol === "anthropic") {
    return [
      { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    const resp = {
      id: "resp_1",
      object: "response",
      status: reason,
      output: fullText
        ? [{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: fullText }] }]
        : [],
    };
    if (reason === "incomplete") resp.incomplete_details = { reason: "max_output_tokens" };
    return [
      {
        type: reason === "failed" ? "response.failed" : "response.completed",
        response: resp,
      },
    ];
  }
  return [{ candidates: [{ content: { role: "model", parts: [] }, finishReason: reason }] }];
}

function finishEvents(protocol, reason, fullText) {
  const ev = finishEventFor(protocol, reason, fullText);
  return Array.isArray(ev) ? ev : [ev];
}

function run(ctx, events, body = { model: ctx.model, stream: true }) {
  gateway.onRequest(body, ctx);
  const out = [];
  for (const ev of events) {
    const r = gateway.onEvent(ev, ctx);
    if (r !== null && r !== undefined) out.push(r);
  }
  return out;
}

function joinedText(protocol, events) {
  let out = "";
  for (const ev of events) {
    if (protocol === "chat") {
      for (const c of ev.choices || []) {
        if (c && c.delta && typeof c.delta.content === "string") out += c.delta.content;
      }
    } else if (protocol === "anthropic") {
      if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
        out += ev.delta.text;
      }
    } else if (protocol === "responses") {
      if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") out += ev.delta;
    } else {
      for (const c of ev.candidates || []) {
        for (const p of (c && c.content && c.content.parts) || []) {
          if (p && p.thought !== true && typeof p.text === "string") out += p.text;
        }
      }
    }
  }
  return out;
}

function hasSignal(protocol, events) {
  if (JSON.stringify(events).includes(MARKER)) return true;
  if (protocol === "chat") {
    return events.some((ev) => (ev.choices || []).some((c) => c && c.finish_reason && c.finish_reason !== "stop"));
  }
  if (protocol === "anthropic") {
    return events.some((ev) => {
      if (ev.type === "message_delta" && ev.delta && ev.delta.stop_reason) {
        return ev.delta.stop_reason !== "end_turn" && ev.delta.stop_reason !== "stop_sequence";
      }
      return false;
    });
  }
  if (protocol === "responses") {
    return events.some((ev) => ev.response && ev.response.status && ev.response.status !== "completed");
  }
  return events.some((ev) => (ev.candidates || []).some((c) => c && c.finishReason && c.finishReason !== "STOP"));
}

function hasEndFrame(protocol, events) {
  if (protocol === "chat") return events.some((ev) => (ev.choices || []).some((c) => c && c.finish_reason));
  if (protocol === "anthropic") return events.some((ev) => ev.type === "message_stop");
  if (protocol === "responses") {
    return events.some((ev) => ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.failed");
  }
  return events.some((ev) => (ev.candidates || []).some((c) => c && c.finishReason));
}

function codePoints(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}
const bytes = (s) => new TextEncoder().encode(s).length;

function checkHeldBound(ctx) {
  for (const st of Object.values(ctx.state || {})) {
    if (!st || typeof st !== "object" || !st.choices) continue;
    for (const cs of Object.values(st.choices)) {
      if (!cs || typeof cs !== "object") continue;
      for (const k of ["held", "rheld"]) {
        const s = typeof cs[k] === "string" ? cs[k] : "";
        assert.ok(codePoints(s) <= 24, `${k} codepoints <=24`);
        assert.ok(bytes(s) <= 96, `${k} bytes <=96`);
      }
    }
  }
}

function captureLogs(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => {
    logs.push(args.join(" "));
  };
  try {
    const value = fn(logs);
    return { value, logs };
  } finally {
    console.log = original;
  }
}

test("DSML split at every point for all four protocols: no leak, bounded holdback, signal, summary log", () => {
  const leak = "<|DSML|>tool_calls";
  for (const protocol of PROTOCOLS) {
    for (let k = 0; k <= leak.length; k++) {
      const ctx = makeCtx(protocol);
      const events = [
        textEventFor(protocol, "Hello " + leak.slice(0, k)),
        textEventFor(protocol, leak.slice(k) + " LEAK_AFTER"),
        ...finishEvents(protocol, NORMAL[protocol], "Hello " + leak + " LEAK_AFTER"),
      ];
      const { value: out, logs } = captureLogs(() => {
        gateway.onRequest({ model: ctx.model, stream: true }, ctx);
        const outs = [];
        for (const ev of events) {
          const r = gateway.onEvent(ev, ctx);
          checkHeldBound(ctx);
          if (r !== null && r !== undefined) outs.push(r);
        }
        return outs;
      });
      const text = joinedText(protocol, out);
      const expected = protocol === "responses" ? "Hello " + MARKER : "Hello ";
      assert.equal(text, expected, `${protocol} split ${k}`);
      assert.ok(!JSON.stringify(out).includes("DSML"), `${protocol} no DSML at split ${k}`);
      assert.ok(!JSON.stringify(out).includes("LEAK_AFTER"), `${protocol} no later body at split ${k}`);
      assert.ok(hasSignal(protocol, out), `${protocol} visible signal at split ${k}`);
      assert.ok(hasEndFrame(protocol, out), `${protocol} end frame kept at split ${k}`);
      assert.equal(logs.length, 1, `${protocol} one log at split ${k}`);
      assert.ok(logs[0].includes("code=dsml_leak"));
      assert.ok(logs[0].includes("model=test-model") && logs[0].includes("provider=test-provider") && logs[0].includes("account=test-account"));
      assert.ok(!logs[0].includes("Hello") && !logs[0].includes("LEAK_AFTER") && !logs[0].includes("\n"));
    }
  }
});

test("illegal control and replacement chars are deleted for all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const dirty = "A\u0001B\uFFFD C";
    const events = [textEventFor(protocol, dirty), ...finishEvents(protocol, NORMAL[protocol], dirty)];
    const { value: out, logs } = captureLogs(() => run(ctx, events));
    assert.equal(joinedText(protocol, out), "AB C", `${protocol} cleaned text`);
    assert.ok(!JSON.stringify(out).includes("\u0001"), `${protocol} no control char`);
    assert.ok(!JSON.stringify(out).includes("\uFFFD"), `${protocol} no replacement char`);
    assert.equal(hasSignal(protocol, out), false, `${protocol} two garbled chars do not truncate`);
    assert.equal(logs.length, 0, `${protocol} no detection log under limit`);
  }
});

test("garbled threshold boundary 2/3 across all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    // At 2 bad chars: delete only, normal end.
    const ctx2 = makeCtx(protocol);
    const events2 = [
      textEventFor(protocol, "a\u0001b"),
      textEventFor(protocol, "c\u0002d"),
      ...finishEvents(protocol, NORMAL[protocol], "a\u0001bc\u0002d"),
    ];
    const r2 = captureLogs(() => run(ctx2, events2));
    assert.equal(joinedText(protocol, r2.value), "abcd", `${protocol} limit 2 cleaned`);
    assert.equal(hasSignal(protocol, r2.value), false, `${protocol} limit 2 no signal`);
    assert.equal(r2.logs.length, 0, `${protocol} limit 2 no log`);

    // Third bad char crosses default garbledLimit=2: truncate remaining body.
    const ctx3 = makeCtx(protocol);
    const events3 = [
      textEventFor(protocol, "ok\u0001\u0002"),
      textEventFor(protocol, "\u0003AFTER_GARBLED"),
      ...finishEvents(protocol, NORMAL[protocol], "ok\u0001\u0002\u0003AFTER_GARBLED"),
    ];
    const r3 = captureLogs(() => run(ctx3, events3));
    const expected = protocol === "responses" ? "ok" + MARKER : "ok";
    assert.equal(joinedText(protocol, r3.value), expected, `${protocol} limit 3 truncated`);
    assert.ok(!JSON.stringify(r3.value).includes("AFTER_GARBLED"), `${protocol} later body dropped`);
    assert.ok(hasSignal(protocol, r3.value), `${protocol} signal on garbled cutoff`);
    assert.ok(hasEndFrame(protocol, r3.value), `${protocol} end frame kept`);
    assert.equal(r3.logs.length, 1, `${protocol} one garbled log`);
    assert.ok(r3.logs[0].includes("code=garbled") && !r3.logs[0].includes("AFTER_GARBLED"));
  }
});

test("repetition loop stops later body when loopMode=truncate for all four protocols", () => {
  const phrase = "This is a repeated sentence for the loop test. ";
  const base = phrase.repeat(2);
  const loopChunk = phrase + "AFTER_LOOP_SECRET";
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol, { options: { loopMode: "truncate" } });
    const events = [
      textEventFor(protocol, base),
      textEventFor(protocol, loopChunk),
      ...finishEvents(protocol, NORMAL[protocol], base + loopChunk),
    ];
    const { value: out, logs } = captureLogs(() => run(ctx, events, { model: ctx.model, stream: true, prompt: "PROMPT_SECRET" }));
    assert.ok(!JSON.stringify(out).includes("AFTER_LOOP_SECRET"), `${protocol} later body dropped`);
    assert.ok(hasSignal(protocol, out), `${protocol} loop signal`);
    assert.ok(hasEndFrame(protocol, out), `${protocol} loop end frame`);
    assert.equal(logs.length, 1, `${protocol} one loop log`);
    assert.ok(logs[0].includes("code=loop"));
    assert.ok(!logs[0].includes("AFTER_LOOP_SECRET") && !logs[0].includes("repeated") && !logs[0].includes("PROMPT_SECRET") && !logs[0].includes("\n"));
  }
});

test("reasoning text repetition loop is detected when loopMode=truncate for all four protocols", () => {
  const phrase = "Reasoning repeats the same long sentence over and over. ";
  const chunk = phrase.repeat(3);
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol, { options: { loopMode: "truncate" } });
    const events = [
      reasoningEventFor(protocol, chunk),
      textEventFor(protocol, "AFTER_REASONING_LOOP"),
      ...finishEvents(protocol, NORMAL[protocol], "AFTER_REASONING_LOOP"),
    ];
    const { value: out, logs } = captureLogs(() => run(ctx, events));
    assert.ok(!JSON.stringify(out).includes("AFTER_REASONING_LOOP"), `${protocol} reasoning loop later body dropped`);
    assert.ok(hasSignal(protocol, out), `${protocol} reasoning loop signal`);
    assert.ok(hasEndFrame(protocol, out), `${protocol} reasoning loop end frame`);
    assert.equal(logs.length, 1, `${protocol} reasoning loop one log`);
    assert.ok(logs[0].includes("code=loop") && !logs[0].includes("Reasoning repeats"));
  }
});

test("repetition loop is log-only by default and leaves output/finish untouched", () => {
  const phrase = "This is a repeated sentence for the loop test. ";
  const chunk = phrase.repeat(3) + "AFTER_LOOP_SECRET";
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = [
      textEventFor(protocol, chunk),
      ...finishEvents(protocol, NORMAL[protocol], chunk),
    ];
    const { value: out, logs } = captureLogs(() => run(ctx, events, { model: ctx.model, stream: true }));
    assert.ok(JSON.stringify(out).includes("AFTER_LOOP_SECRET"), `${protocol} loop text preserved`);
    assert.ok(!JSON.stringify(out).includes("content_filter"), `${protocol} no synthetic content_filter`);
    assert.equal(logs.length, 1, `${protocol} one loop log`);
    assert.ok(logs[0].includes("code=loop"));
  }
});

test("reasoning repetition loop is log-only by default", () => {
  const phrase = "Reasoning repeats the same long sentence over and over. ";
  const chunk = phrase.repeat(3);
  const protocol = "chat";
  const ctx = makeCtx(protocol);
  const events = [
    reasoningEventFor(protocol, chunk),
    textEventFor(protocol, "AFTER_REASONING_LOOP"),
    ...finishEvents(protocol, NORMAL[protocol], "AFTER_REASONING_LOOP"),
  ];
  const { value: out, logs } = captureLogs(() => run(ctx, events));
  assert.ok(JSON.stringify(out).includes("AFTER_REASONING_LOOP"));
  assert.ok(!JSON.stringify(out).includes("content_filter"));
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes("code=loop"));
});

test("normal stop with a valid tool call is accepted without bad_finish", () => {
  const ctx = makeCtx("chat");
  const body = {
    model: ctx.model,
    stream: true,
    tools: [{
      type: "function",
      function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    }],
  };
  const callEvent = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"x\"}" } }] } }] };
  const finishEvent = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  const { value: out, logs } = captureLogs(() => run(ctx, [callEvent, finishEvent], body));
  assert.ok(JSON.stringify(out).includes("\"name\":\"read\""));
  assert.equal(out[out.length - 1].choices[0].finish_reason, "stop");
  assert.equal(logs.length, 0);
});

test("anthropic normal end_turn with valid tool_use is accepted without bad_finish", () => {
  const ctx = makeCtx("anthropic");
  const body = {
    model: ctx.model,
    stream: true,
    tools: [{ name: "read", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
  };
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"path\":\"x\"}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
    { type: "message_stop" },
  ];
  const { value: out, logs } = captureLogs(() => run(ctx, events, body));
  assert.equal(logs.length, 0);
  assert.ok(out.some((ev) => ev.type === "message_delta" && ev.delta.stop_reason === "end_turn"));
});

test("silent_stop, max-tokens truncation and abnormal/bad finish per protocol", () => {
  for (const protocol of PROTOCOLS) {
    // Silent stop: normal stop reason with no visible text.
    {
      const ctx = makeCtx(protocol);
      const events = finishEvents(protocol, NORMAL[protocol], "");
      const { value: out, logs } = captureLogs(() => run(ctx, events));
      assert.ok(hasSignal(protocol, out), `${protocol} silent stop signal`);
      assert.ok(hasEndFrame(protocol, out), `${protocol} silent stop end frame`);
      assert.ok(logs.some((l) => l.includes("code=silent_stop")), `${protocol} silent stop log`);
    }
    // Max-tokens truncation keeps its existing non-stop reason.
    {
      const ctx = makeCtx(protocol);
      const reason = protocol === "chat" ? "length" : protocol === "anthropic" ? "max_tokens" : protocol === "responses" ? "incomplete" : "MAX_TOKENS";
      const events = [textEventFor(protocol, "partial"), ...finishEvents(protocol, reason, "partial")];
      const { value: out, logs } = captureLogs(() => run(ctx, events));
      assert.equal(joinedText(protocol, out), "partial", `${protocol} truncated text kept`);
      assert.ok(hasSignal(protocol, out), `${protocol} truncated signal`);
      assert.ok(hasEndFrame(protocol, out), `${protocol} truncated end frame`);
      assert.ok(logs.some((l) => l.includes("code=truncated")), `${protocol} truncated log`);
    }
    // Bad_finish / abnormal end.
    {
      const ctx = makeCtx(protocol);
      const events = protocol === "chat"
        ? [{ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]
        : protocol === "anthropic"
          ? [{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } }, { type: "message_stop" }]
          : protocol === "gemini"
            ? [{ candidates: [{ content: { role: "model", parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }] }]
            : [{ type: "response.failed", response: { id: "resp_1", object: "response", status: "failed", output: [], error: { code: "server_error" } } }];
      const { value: out, logs } = captureLogs(() => run(ctx, events));
      assert.ok(hasSignal(protocol, out), `${protocol} bad/abnormal signal`);
      assert.ok(hasEndFrame(protocol, out), `${protocol} bad/abnormal end frame`);
      assert.ok(logs.some((l) => l.includes("code=bad_finish") || l.includes("code=finish_error")), `${protocol} bad/abnormal log`);
    }
  }
});

test("clean streams pass through byte-identical per event for all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    const text = "Hello, world! A < b and <b>markup</b>";
    const events = [
      ... (protocol === "anthropic" ? [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }] : []),
      textEventFor(protocol, "Hello, world! "),
      textEventFor(protocol, "A < b and <b>markup</b>"),
      ...finishEvents(protocol, NORMAL[protocol], text),
    ];
    const before = events.map((ev) => JSON.stringify(ev));
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => {
      gateway.onRequest({ model: ctx.model, stream: true }, ctx);
      const outs = [];
      for (let i = 0; i < events.length; i++) {
        const r = gateway.onEvent(events[i], ctx);
        assert.equal(r, events[i], `${protocol} same event ref at ${i}`);
        assert.equal(JSON.stringify(r), before[i], `${protocol} bytes identical at ${i}`);
        if (r !== null && r !== undefined) outs.push(r);
      }
      return outs;
    });
    assert.equal(logs.length, 0, `${protocol} clean stream logs nothing`);
    assert.ok(!JSON.stringify(out).includes(MARKER), `${protocol} clean stream no marker`);
    assert.equal(hasSignal(protocol, out), false, `${protocol} clean stream normal end`);
  }
});

test("excluded non-chat model/provider still passes through unchanged", () => {
  const ev = textEventFor("responses", "x <|DSML|> y");
  const before = JSON.stringify(ev);
  const ctx = makeCtx("responses", { options: { excludeModels: ["test-model"] } });
  gateway.onRequest({}, ctx);
  const r = gateway.onEvent(ev, ctx);
  assert.equal(r, ev);
  assert.equal(JSON.stringify(ev), before);
});
