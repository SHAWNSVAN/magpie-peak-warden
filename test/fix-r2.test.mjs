import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const NORMAL = { anthropic: "end_turn", gemini: "STOP" };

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

function captureLogs(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    return { value: fn(), logs };
  } finally {
    console.log = original;
  }
}

function runEvents(ctx, events, body = { model: ctx.model, stream: true }) {
  gateway.onRequest(body, ctx);
  const out = [];
  for (const ev of events) {
    const r = gateway.onEvent(ev, ctx);
    if (r !== null && r !== undefined) out.push(r);
  }
  return out;
}

function runStep(ctx, event) {
  const r = gateway.onEvent(event, ctx);
  return r === undefined ? null : r;
}

function heldTails(ctx) {
  const out = [];
  for (const st of Object.values(ctx.state || {})) {
    if (!st || typeof st !== "object" || !st.choices) continue;
    for (const cs of Object.values(st.choices)) {
      if (!cs || typeof cs !== "object") continue;
      if (typeof cs.held === "string" && cs.held !== "") out.push(cs.held);
      if (typeof cs.rheld === "string" && cs.rheld !== "") out.push(cs.rheld);
    }
  }
  return out;
}

function geminiJoinedText(events) {
  let out = "";
  for (const ev of events) {
    for (const c of ev.candidates || []) {
      for (const p of (c && c.content && c.content.parts) || []) {
        if (p && p.thought !== true && typeof p.text === "string") out += p.text;
      }
    }
  }
  return out;
}

function geminiFinishReasons(events) {
  const reasons = [];
  for (const ev of events) {
    for (const c of ev.candidates || []) {
      if (c && c.finishReason) reasons.push(c.finishReason);
    }
  }
  return reasons;
}

function anthropicJoinedText(events) {
  let out = "";
  for (const ev of events) {
    if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
      out += ev.delta.text;
    }
  }
  return out;
}

test("(a) Gemini finish candidate with split DSML in same-event text parts truncates without leak or STOP", () => {
  const ctx = makeCtx("gemini");
  gateway.onRequest({ model: ctx.model, stream: true }, ctx);
  const first = runStep(ctx, { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Hello <DS" }] } }] });
  assert.equal(geminiJoinedText([first]), "Hello ");
  assert.equal(heldTails(ctx)[0], "<DS");
  const out = [first];
  const { value: finish, logs } = captureLogs(() =>
    runStep(ctx, {
      candidates: [
        {
          index: 0,
          content: { role: "model", parts: [{ text: "ML|>LEAK" }] },
          finishReason: "STOP",
        },
      ],
    }),
  );
  if (finish !== null) out.push(finish);
  const after = runStep(ctx, { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "AFTER" }] } }] });
  if (after !== null) out.push(after);
  assert.equal(geminiJoinedText(out), "Hello ", "leak point truncated, no fragment released");
  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes("DSML"), "no DSML leak");
  assert.ok(!serialized.includes("<DS"), "no tail fragment");
  assert.ok(!serialized.includes("LEAK"), "no leak body");
  assert.ok(!serialized.includes("AFTER"), "no later text");
  const reasons = geminiFinishReasons(out);
  assert.ok(reasons.length > 0, "finish reason present");
  assert.ok(reasons.every((r) => r !== NORMAL.gemini), "non-stop finish signal");
  assert.ok(reasons.includes("MAX_TOKENS"), "MAX_TOKENS truncation signal");
  assert.ok(logs.some((l) => l.includes("code=dsml_leak")), "leak summary logged");
  assert.deepEqual(heldTails(ctx), [], "no held tail remaining");
});

test("(a) Gemini clean same-event finish parts release tail intact with normal STOP", () => {
  const scenarios = [
    {
      label: "tail split across prior event and finish event part",
      first: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Hello <DS" }] } }] },
      finish: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: " tail" }] }, finishReason: "STOP" }] },
      expected: "Hello <DS tail",
    },
    {
      label: "clean tail entirely in finish event part",
      first: null,
      finish: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Hello <DS" }] }, finishReason: "STOP" }] },
      expected: "Hello <DS",
    },
  ];
  for (const s of scenarios) {
    const ctx = makeCtx("gemini");
    gateway.onRequest({ model: ctx.model, stream: true }, ctx);
    const out = [];
    if (s.first) {
      const r = runStep(ctx, s.first);
      if (r !== null) out.push(r);
    }
    const { value: r, logs } = captureLogs(() => runStep(ctx, s.finish));
    if (r !== null) out.push(r);
    assert.equal(geminiJoinedText(out), s.expected, `${s.label} full visible text`);
    assert.deepEqual(geminiFinishReasons(out), [NORMAL.gemini], `${s.label} normal STOP`);
    assert.equal(logs.length, 0, `${s.label} no detection logs`);
    assert.deepEqual(heldTails(ctx), [], `${s.label} no held tail`);
  }
});

test("(b) Anthropic clean tail is withheld at content_block_stop with standard lifecycle and max_tokens", () => {
  const messageDelta = {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { input_tokens: 12, output_tokens: 7 },
  };
  const messageStop = { type: "message_stop" };
  const events = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [] } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello <DS" } },
    { type: "content_block_stop", index: 0 },
    messageDelta,
    messageStop,
  ];
  const ctx = makeCtx("anthropic");
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(anthropicJoinedText(out), "Hello ", "ambiguous clean tail withheld, no fragment leaked");
  assert.ok(out.some((ev) => ev.type === "content_block_stop" && ev.index === 0), "content_block_stop preserved");
  const deltas = out.filter((ev) => ev.type === "message_delta");
  assert.equal(deltas.length, 1, "single message_delta");
  assert.equal(deltas[0].delta.stop_reason, "max_tokens", "normal stop rewritten to non-stop");
  assert.equal(deltas[0].delta.stop_sequence, null, "other delta fields intact");
  assert.deepEqual(deltas[0].usage, { input_tokens: 12, output_tokens: 7 });
  const stops = out.filter((ev) => ev.type === "message_stop");
  assert.equal(stops.length, 1, "single message_stop");
  assert.deepEqual(stops[0], messageStop, "message_stop intact");
  const blockDeltas = out.filter((ev) => ev.type === "content_block_delta");
  assert.equal(blockDeltas.length, 1, "no extra content_block_delta emitted");
  assert.equal(blockDeltas[0].delta.text, "Hello ", "original delta carries visible prefix only");
  assert.ok(logs.some((l) => l.includes("anthropic_tail_truncated")), "tail truncated log present");
  for (const line of logs) {
    assert.ok(!line.includes("Hello"), "log excludes reply body");
    assert.ok(!line.includes("<DS"), "log excludes tail body");
  }
  assert.deepEqual(heldTails(ctx), [], "no held tail remaining");
  assert.ok(!JSON.stringify(out).includes("DSML"), "no DSML leak");
});

test("(c) Anthropic real split DSML still yields non-stop signal and log with content_block_stop lifecycle", () => {
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello <|DS" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ML|>LEAK_AFTER" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 3, output_tokens: 4 } },
    { type: "message_stop" },
  ];
  const ctx = makeCtx("anthropic");
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(anthropicJoinedText(out), "Hello ", "leak truncated");
  assert.ok(!JSON.stringify(out).includes("DSML"), "no DSML leak");
  assert.ok(!JSON.stringify(out).includes("LEAK_AFTER"), "later text dropped");
  const deltas = out.filter((ev) => ev.type === "message_delta");
  assert.equal(deltas.length, 1, "message_delta kept");
  assert.equal(deltas[0].delta.stop_reason, "max_tokens", "non-stop signal on message_delta");
  assert.deepEqual(deltas[0].usage, { input_tokens: 3, output_tokens: 4 }, "usage preserved on rewritten message_delta");
  assert.ok(out.some((ev) => ev.type === "message_stop"), "message_stop kept");
  assert.ok(logs.some((l) => l.includes("code=dsml_leak")), "leak log present");
  assert.deepEqual(heldTails(ctx), [], "no held tail remaining");
});

test("(c) Anthropic multi-channel held tails never end as a silent normal stop", () => {
  const scenarios = [
    {
      label: "multi index without stop frames",
      events: [
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Think <DS" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello <DS" } },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
        { type: "message_stop" },
      ],
    },
    {
      label: "same index held+rheld with content_block_stop",
      events: [
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Think <DS" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello <DS" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
        { type: "message_stop" },
      ],
    },
  ];
  for (const s of scenarios) {
    const ctx = makeCtx("anthropic");
    const { value: out, logs } = captureLogs(() => runEvents(ctx, s.events));
    const reasons = out
      .filter((ev) => ev.type === "message_delta")
      .map((ev) => ev.delta && ev.delta.stop_reason)
      .filter(Boolean);
    assert.ok(reasons.length > 0, `${s.label} finish reason present`);
    assert.ok(reasons.some((r) => r !== NORMAL.anthropic), `${s.label} non-stop signal`);
    assert.ok(!reasons.includes(NORMAL.anthropic), `${s.label} never normal end_turn`);
    assert.ok(out.some((ev) => ev.type === "message_stop"), `${s.label} end frame kept`);
    assert.ok(logs.some((l) => l.includes("anthropic_tail_truncated")), `${s.label} tail truncated log`);
    assert.ok(!JSON.stringify(out).includes("DSML"), `${s.label} no DSML leak`);
    assert.deepEqual(heldTails(ctx), [], `${s.label} tails cleared`);
  }
});
