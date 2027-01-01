import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const TARGET = "D" + "S" + "M" + "L";
const ZW = "\u200B";
const SPLIT_TARGET = TARGET[0] + ZW + TARGET[1] + ZW + TARGET[2] + ZW + TARGET[3];
const PROTOCOLS = ["chat", "anthropic", "responses", "gemini"];
const NORMAL = { chat: "stop", anthropic: "end_turn", responses: "completed", gemini: "STOP" };
const TRUNCATED = "[magpie-peak-warden: truncated]";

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

function textEventFor(protocol, text) {
  if (protocol === "chat") return { choices: [{ index: 0, delta: { content: text } }] };
  if (protocol === "anthropic") return { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
  if (protocol === "responses") {
    return { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text };
  }
  const parts = text === "" ? [] : [{ text }];
  return { candidates: [{ index: 0, content: { role: "model", parts } }] };
}

function finishEventsFor(protocol, reason = NORMAL[protocol], fullText = "") {
  if (protocol === "chat") return [{ choices: [{ index: 0, delta: {}, finish_reason: reason }] }];
  if (protocol === "anthropic") {
    return [
      { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    const response = {
      id: "resp_1",
      object: "response",
      status: reason,
      output: fullText
        ? [{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: fullText }] }]
        : [],
    };
    return [{ type: reason === "failed" ? "response.failed" : "response.completed", response }];
  }
  return [{ candidates: [{ index: 0, content: { role: "model", parts: [] }, finishReason: reason }] }];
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

function finishReasons(protocol, events) {
  const reasons = [];
  for (const ev of events) {
    if (protocol === "chat") {
      for (const c of ev.choices || []) if (c && c.finish_reason) reasons.push(c.finish_reason);
    } else if (protocol === "anthropic") {
      if (ev.type === "message_delta" && ev.delta && ev.delta.stop_reason) reasons.push(ev.delta.stop_reason);
    } else if (protocol === "responses") {
      if (ev.response && ev.response.status) reasons.push(ev.response.status);
    } else {
      for (const c of ev.candidates || []) if (c && c.finishReason) reasons.push(c.finishReason);
    }
  }
  return reasons;
}

function hasNonStopSignal(protocol, events) {
  const reasons = finishReasons(protocol, events);
  if (protocol === "anthropic") return reasons.some((r) => r !== NORMAL.anthropic && r !== "stop_sequence");
  return reasons.some((r) => r !== NORMAL[protocol]);
}

function bodyFor(protocol, text) {
  if (protocol === "chat") {
    return {
      id: "chatcmpl_1",
      object: "chat.completion",
      model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    };
  }
  if (protocol === "anthropic") {
    return {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "test-model",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
    };
  }
  if (protocol === "responses") {
    return {
      id: "resp_1",
      object: "response",
      status: "completed",
      output: [
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
    };
  }
  return {
    candidates: [
      {
        index: 0,
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP",
      },
    ],
  };
}

function nonstreamJoinedText(protocol, body) {
  if (protocol === "chat") {
    const m = body.choices && body.choices[0] && body.choices[0].message;
    return (m && typeof m.content === "string" && m.content) || "";
  }
  if (protocol === "anthropic") {
    return (body.content || [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
  }
  if (protocol === "responses") {
    let out = "";
    for (const item of body.output || []) {
      if (!item || item.type !== "message") continue;
      for (const p of item.content || []) {
        if (p && typeof p.text === "string") out += p.text;
      }
    }
    return out;
  }
  return ((body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts) || [])
    .filter((p) => p && p.thought !== true && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}

function nonstreamFinish(protocol, body) {
  if (protocol === "chat") return body.choices && body.choices[0] && body.choices[0].finish_reason;
  if (protocol === "anthropic") return body.stop_reason;
  if (protocol === "responses") return body.status;
  return body.candidates && body.candidates[0] && body.candidates[0].finishReason;
}

function splitMarkerSamples() {
  return [
    "<|" + SPLIT_TARGET + "|>tool_calls",
    "<" + ZW + "\uFF5C" + SPLIT_TARGET + ">secret",
    "</" + SPLIT_TARGET + ">",
    "< " + SPLIT_TARGET + ">",
    "<|" + SPLIT_TARGET.toLowerCase() + "|>SECRET",
  ];
}

test("zero-width inside target word is truncated at every split position for all protocols", () => {
  const leak = "<|" + SPLIT_TARGET + "|>tool_calls LEAK_AFTER";
  for (const protocol of PROTOCOLS) {
    for (let k = 0; k <= leak.length; k++) {
      const ctx = makeCtx(protocol);
      const events = [
        textEventFor(protocol, "Hello " + leak.slice(0, k)),
        textEventFor(protocol, leak.slice(k)),
        ...finishEventsFor(protocol),
      ];
      const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
      const expected = protocol === "responses" ? "Hello " + TRUNCATED : "Hello ";
      assert.equal(joinedText(protocol, out), expected, `${protocol} split ${k} text`);
      assert.ok(!JSON.stringify(out).includes(TARGET), `${protocol} split ${k} no target leak`);
      assert.ok(!JSON.stringify(out).includes("LEAK_AFTER"), `${protocol} split ${k} no later body`);
      assert.ok(hasNonStopSignal(protocol, out), `${protocol} split ${k} non-stop signal`);
      assert.ok(logs.some((l) => l.includes("code=dsml_leak")), `${protocol} split ${k} leak log`);
    }
  }
});

test("non-stream path shares one matcher and agrees with stream on zero-width samples", () => {
  for (const protocol of PROTOCOLS) {
    for (const marker of splitMarkerSamples()) {
      const sample = "Hello " + marker + " LEAK_AFTER";
      const ctx = makeCtx(protocol);
      const leak = marker;
      const streamEvents = [
        textEventFor(protocol, "Hello " + leak.slice(0, leak.length - 1)),
        textEventFor(protocol, leak.slice(leak.length - 1)),
        ...finishEventsFor(protocol),
      ];
      const streamed = captureLogs(() => runEvents(ctx, streamEvents)).value;
      const streamExpected = protocol === "responses" ? "Hello " + TRUNCATED : "Hello ";
      assert.equal(joinedText(protocol, streamed), streamExpected, `${protocol} stream ${JSON.stringify(marker)}`);
      assert.ok(hasNonStopSignal(protocol, streamed), `${protocol} stream ${JSON.stringify(marker)} signal`);
      assert.ok(!JSON.stringify(streamed).includes(TARGET), `${protocol} stream ${JSON.stringify(marker)} no leak`);

      const body = bodyFor(protocol, sample);
      const before = JSON.stringify(body);
      const nonstreamCtx = makeCtx(protocol, { stream: false });
      const { value: out, logs } = captureLogs(() => gateway.onResponse(body, nonstreamCtx));
      assert.equal(JSON.stringify(body), before, `${protocol} non-stream input unmutated`);
      assert.equal(nonstreamJoinedText(protocol, out), "Hello ", `${protocol} non-stream ${JSON.stringify(marker)} text`);
      assert.ok(!JSON.stringify(out).includes(TARGET), `${protocol} non-stream ${JSON.stringify(marker)} no leak`);
      assert.ok(!JSON.stringify(out).includes("LEAK_AFTER"), `${protocol} non-stream ${JSON.stringify(marker)} no later body`);
      const finish = nonstreamFinish(protocol, out);
      const truncated =
        protocol === "chat"
          ? finish !== "stop"
          : protocol === "anthropic"
            ? finish !== "end_turn" && finish !== "stop_sequence"
            : protocol === "responses"
              ? finish !== "completed"
              : finish !== "STOP";
      assert.ok(truncated, `${protocol} non-stream ${JSON.stringify(marker)} truncated signal (${finish})`);
      assert.ok(logs.some((l) => l.includes("code=nonstream_dsml_leak")), `${protocol} non-stream leak log`);
    }
  }
});

test("normal less-than text passes through in the same event without signals", () => {
  const samples = ["a < b", "x<y", "<div>hello", "1 < 2 且 3 < 4"];
  for (const protocol of PROTOCOLS) {
    for (const text of samples) {
      const ctx = makeCtx(protocol);
      gateway.onRequest({ model: ctx.model, stream: true }, ctx);
      const { value: first, logs } = captureLogs(() => gateway.onEvent(textEventFor(protocol, text), ctx));
      assert.notEqual(first, null, `${protocol} ${JSON.stringify(text)} not suppressed`);
      assert.equal(joinedText(protocol, [first]), text, `${protocol} ${JSON.stringify(text)} emitted in same event`);
      const finishOut = finishEventsFor(protocol).map((ev) => gateway.onEvent(ev, ctx)).filter((v) => v != null);
      assert.equal(joinedText(protocol, [first, ...finishOut]), text, `${protocol} ${JSON.stringify(text)} final text intact`);
      assert.ok(!hasNonStopSignal(protocol, finishOut), `${protocol} ${JSON.stringify(text)} no truncation signal`);
      assert.equal(logs.length, 0, `${protocol} ${JSON.stringify(text)} no logs`);
      assert.ok(!JSON.stringify([first, ...finishOut]).includes(TRUNCATED), `${protocol} ${JSON.stringify(text)} no marker`);

      const body = bodyFor(protocol, text);
      const before = JSON.stringify(body);
      const nonstreamCtx = makeCtx(protocol, { stream: false });
      const nonstream = captureLogs(() => gateway.onResponse(body, nonstreamCtx));
      assert.equal(nonstream.value, body, `${protocol} ${JSON.stringify(text)} non-stream pass-through identity`);
      assert.equal(JSON.stringify(body), before, `${protocol} ${JSON.stringify(text)} non-stream unmutated`);
      assert.equal(nonstream.logs.length, 0, `${protocol} ${JSON.stringify(text)} non-stream no logs`);
    }
  }
});

test("long whitespace and zero-width tails are bounded, released, and not treated as leaks", () => {
  const cases = [
    { label: "whitespace", fill: " ", heldPrefix: 20 },
    { label: "zero-width", fill: ZW, heldPrefix: 20 },
  ];
  for (const protocol of PROTOCOLS) {
    for (const c of cases) {
      const ctx = makeCtx(protocol);
      gateway.onRequest({ model: ctx.model, stream: true }, ctx);
      const firstPart = "x<" + c.fill.repeat(c.heldPrefix);
      const secondPart = c.fill.repeat(20) + "ordinary";
      const { value: out, logs } = captureLogs(() => {
        const events = [textEventFor(protocol, firstPart), textEventFor(protocol, secondPart), ...finishEventsFor(protocol)];
        const outs = [];
        for (const ev of events) {
          const r = gateway.onEvent(ev, ctx);
          if (r !== null && r !== undefined) outs.push(r);
        }
        return outs;
      });
      assert.equal(
        joinedText(protocol, out),
        firstPart + secondPart,
        `${protocol} ${c.label} full text released`,
      );
      assert.ok(!hasNonStopSignal(protocol, out), `${protocol} ${c.label} no truncation signal`);
      assert.equal(logs.length, 0, `${protocol} ${c.label} no logs`);

      const oneEventCtx = makeCtx(protocol);
      gateway.onRequest({ model: oneEventCtx.model, stream: true }, oneEventCtx);
      const whole = "x<" + c.fill.repeat(200) + "ordinary";
      const one = gateway.onEvent(textEventFor(protocol, whole), oneEventCtx);
      assert.notEqual(one, null, `${protocol} ${c.label} long run emitted`);
      assert.equal(joinedText(protocol, [one]), whole, `${protocol} ${c.label} long run released in same event`);
    }
  }
});
