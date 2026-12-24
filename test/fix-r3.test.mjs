import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

function makeCtx(overrides = {}) {
  return {
    protocol: "anthropic",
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

function visibleText(events) {
  let out = "";
  for (const ev of events) {
    if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
      out += ev.delta.text;
    }
  }
  return out;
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

function assertNoBodyInLogs(logs, bodyValues) {
  for (const line of logs) {
    for (const value of bodyValues) {
      assert.ok(!line.includes(value), `log must not contain reply body ${JSON.stringify(value)}: ${line}`);
    }
  }
}

test("Anthropic held clean tail is withheld at content_block_stop with standard lifecycle and max_tokens", () => {
  const cases = [
    { input: "Hello <DS", expectedText: "Hello " },
    { input: "<DS", expectedText: "" },
  ];
  for (const c of cases) {
    const events = [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: c.input } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { input_tokens: 12, output_tokens: 7 },
      },
      { type: "message_stop" },
    ];
    const ctx = makeCtx();
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(visibleText(out), c.expectedText, `${JSON.stringify(c.input)} visible output`);
    assert.ok(!JSON.stringify(out).includes("<DS"), `${JSON.stringify(c.input)} no held tail fragment`);
    assert.ok(!JSON.stringify(out).includes("DSML"), `${JSON.stringify(c.input)} no DSML leak`);

    const types = out.map((ev) => ev.type);
    const startIdx = types.indexOf("content_block_start");
    const stopIdx = types.indexOf("content_block_stop");
    const messageDeltaIdx = types.indexOf("message_delta");
    const messageStopIdx = types.indexOf("message_stop");
    assert.ok(startIdx >= 0 && stopIdx > startIdx, `${JSON.stringify(c.input)} start before stop`);
    assert.ok(messageDeltaIdx > stopIdx, `${JSON.stringify(c.input)} stop before message_delta`);
    assert.ok(messageStopIdx > messageDeltaIdx, `${JSON.stringify(c.input)} message_delta before message_stop`);
    assert.ok(
      types.slice(startIdx + 1, stopIdx).every((t) => t === "content_block_delta"),
      `${JSON.stringify(c.input)} only deltas between start and stop`,
    );
    assert.equal(types.filter((t) => t === "content_block_stop").length, 1, `${JSON.stringify(c.input)} single stop frame`);
    assert.deepEqual(out[stopIdx], { type: "content_block_stop", index: 0 }, `${JSON.stringify(c.input)} stop frame intact`);
    assert.deepEqual(
      out[messageDeltaIdx],
      {
        type: "message_delta",
        delta: { stop_reason: "max_tokens", stop_sequence: null },
        usage: { input_tokens: 12, output_tokens: 7 },
      },
      `${JSON.stringify(c.input)} message_delta rewritten to max_tokens with usage preserved`,
    );
    assert.deepEqual(out[messageStopIdx], { type: "message_stop" }, `${JSON.stringify(c.input)} message_stop intact`);

    assert.ok(
      logs.some((l) => l.includes("anthropic_tail_truncated")),
      `${JSON.stringify(c.input)} anthropic_tail_truncated log present`,
    );
    assertNoBodyInLogs(logs, ["Hello", "<DS"]);
    assert.deepEqual(heldTails(ctx), [], `${JSON.stringify(c.input)} no held tail remaining`);
  }
});

test("Anthropic held tail is prepended into a later same-index content_block_delta", () => {
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, eventExtra: "keep1", delta: { type: "text_delta", text: "Hello <DS", deltaExtra: "keep1" } },
    { type: "content_block_delta", index: 0, eventExtra: "keep2", delta: { type: "text_delta", text: " tail", deltaExtra: "keep2" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { input_tokens: 12, output_tokens: 7 },
    },
    { type: "message_stop" },
  ];
  const ctx = makeCtx();
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(visibleText(out), "Hello <DS tail", "held tail released intact into later same-index delta");
  const deltas = out.filter((ev) => ev.type === "content_block_delta");
  assert.equal(deltas.length, 2, "no extra delta event emitted");
  assert.deepEqual(
    deltas[1],
    {
      type: "content_block_delta",
      index: 0,
      eventExtra: "keep2",
      delta: { type: "text_delta", text: "<DS tail", deltaExtra: "keep2" },
    },
    "later delta fields preserved with held tail prepended",
  );
  assert.ok(out.some((ev) => ev.type === "content_block_stop" && ev.index === 0), "content_block_stop preserved");
  const messageDelta = out.find((ev) => ev.type === "message_delta");
  assert.deepEqual(
    messageDelta,
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { input_tokens: 12, output_tokens: 7 },
    },
    "normal end_turn and usage unchanged when tail was released",
  );
  assert.ok(out.some((ev) => ev.type === "message_stop"), "message_stop preserved");
  assert.equal(logs.length, 0, "no truncation or detection logs");
  assert.deepEqual(heldTails(ctx), [], "no held tail remaining");
});

test("Anthropic non-stop terminal reason is preserved when held tail is withheld", () => {
  for (const reason of ["max_tokens", "content_filter", "model_context_window_exceeded"]) {
    const events = [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello <DS" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: reason, stop_sequence: null },
        usage: { input_tokens: 5, output_tokens: 9 },
      },
      { type: "message_stop" },
    ];
    const ctx = makeCtx();
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(visibleText(out), "Hello ", `${reason} ambiguous suffix withheld`);
    assert.ok(out.some((ev) => ev.type === "content_block_stop" && ev.index === 0), `${reason} stop frame preserved`);
    const messageDelta = out.find((ev) => ev.type === "message_delta");
    assert.deepEqual(
      messageDelta,
      {
        type: "message_delta",
        delta: { stop_reason: reason, stop_sequence: null },
        usage: { input_tokens: 5, output_tokens: 9 },
      },
      `${reason} non-stop reason, usage and fields unchanged`,
    );
    assert.ok(out.some((ev) => ev.type === "message_stop"), `${reason} message_stop preserved`);
    assertNoBodyInLogs(logs, ["Hello", "<DS"]);
    assert.deepEqual(heldTails(ctx), [], `${reason} no held tail remaining`);
  }
});

test("Anthropic clean stream without held suffix passes through byte-identical per event", () => {
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " world" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { input_tokens: 12, output_tokens: 7 },
    },
    { type: "message_stop" },
  ];
  const ctx = makeCtx();
  gateway.onRequest({ model: ctx.model, stream: true }, ctx);
  const before = events.map((ev) => JSON.stringify(ev));
  const { value: out, logs } = captureLogs(() => {
    const outs = [];
    for (let i = 0; i < events.length; i++) {
      const r = gateway.onEvent(events[i], ctx);
      assert.equal(r, events[i], `same event reference at ${i}`);
      assert.equal(JSON.stringify(r), before[i], `byte-identical event at ${i}`);
      outs.push(r);
    }
    return outs;
  });
  assert.equal(visibleText(out), "Hello world");
  assert.equal(logs.length, 0, "clean stream logs nothing");
  assert.deepEqual(heldTails(ctx), [], "clean stream holds nothing");
});

test("Anthropic real split DSML leak still truncates with stop lifecycle, dsml_leak log and non-stop signal", () => {
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello <|DS" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ML|>LEAK_AFTER" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { input_tokens: 3, output_tokens: 4 },
    },
    { type: "message_stop" },
  ];
  const ctx = makeCtx();
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(visibleText(out), "Hello ", "leak truncated at leak point");
  assert.ok(!JSON.stringify(out).includes("DSML"), "no DSML leak");
  assert.ok(!JSON.stringify(out).includes("LEAK_AFTER"), "later text dropped");
  assert.ok(out.some((ev) => ev.type === "content_block_stop" && ev.index === 0), "content_block_stop preserved");
  const messageDelta = out.find((ev) => ev.type === "message_delta");
  assert.equal(messageDelta.delta.stop_reason, "max_tokens", "non-stop signal on message_delta");
  assert.deepEqual(messageDelta.usage, { input_tokens: 3, output_tokens: 4 }, "usage preserved");
  assert.ok(out.some((ev) => ev.type === "message_stop"), "message_stop preserved");
  assert.ok(logs.some((l) => l.includes("code=dsml_leak")), "dsml_leak log present");
  assertNoBodyInLogs(logs, ["Hello", "<|DS", "LEAK_AFTER"]);
  assert.deepEqual(heldTails(ctx), [], "no held tail remaining");
});
