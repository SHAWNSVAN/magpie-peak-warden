import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as gateway from "../magpie-peak-warden.gateway.js";

const encoder = new TextEncoder();
const byteLength = (s) => encoder.encode(s).length;
const codePoints = (s) => {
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
};

function makeCtx(overrides = {}) {
  return {
    protocol: "chat",
    stream: true,
    model: "test-model",
    provider: "test-provider",
    account: "test-account",
    options: {},
    state: {},
    ...overrides,
  };
}

function textEvent(content, extra = {}) {
  return { choices: [{ index: 0, delta: { content }, ...extra }] };
}

function finishEvent(reason = "stop") {
  return { choices: [{ index: 0, delta: {}, finish_reason: reason }] };
}

function run(ctx, events, requestBody = { model: ctx.model, stream: true }) {
  gateway.onRequest(requestBody, ctx);
  const out = [];
  for (const ev of events) {
    const r = gateway.onEvent(ev, ctx);
    if (r !== null && r !== undefined) out.push(r);
  }
  return out;
}

function joinedContent(events) {
  let out = "";
  for (const ev of events) {
    for (const c of ev.choices || []) {
      if (c && c.delta && typeof c.delta.content === "string") out += c.delta.content;
    }
  }
  return out;
}

function finishReasons(events) {
  const reasons = [];
  for (const ev of events) {
    for (const c of ev.choices || []) {
      if (c && c.finish_reason) reasons.push(c.finish_reason);
    }
  }
  return reasons;
}

function heldTail(ctx) {
  const st = ctx.state && ctx.state.peakWarden;
  if (!st || !st.choices) return "";
  const cs = st.choices["0"] || st.choices[0];
  return cs && typeof cs.held === "string" ? cs.held : "";
}

test("package.json declares the gateway entry and node test runner", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.name, "@shawn-svan/magpie-peak-warden");
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.magpie.gateway, "./magpie-peak-warden.gateway.js");
  assert.equal(pkg.scripts.test, "node --test");
});

test("onRequest initializes per-request state and never rejects", () => {
  const ctx = makeCtx({
    reject() {
      throw new Error("must not reject");
    },
  });
  const body = { model: "test-model", stream: true, messages: [] };
  const result = gateway.onRequest(body, ctx);
  assert.equal(result, body);
  assert.ok(ctx.state && typeof ctx.state === "object");
});

test("DSML leak split at every point of a Chat stream is truncated without fragments", () => {
  const leaks = ["<|DSML|>tool_calls", "<\u200B\uFF5CDSML>secret", "</DSML>"];
  for (const leak of leaks) {
    for (let k = 0; k <= leak.length; k++) {
      const ctx = makeCtx();
      const events = [
        textEvent("Hello " + leak.slice(0, k)),
        textEvent(leak.slice(k) + " LEAK_AFTER"),
        finishEvent("stop"),
      ];
      const out = run(ctx, events);
      const text = joinedContent(out);
      assert.equal(text, "Hello ", `split ${k} of ${JSON.stringify(leak)}`);
      assert.ok(!text.includes("<"), `no tag fragment at split ${k}`);
      assert.ok(!JSON.stringify(out).includes("DSML"), `no DSML at split ${k}`);
      const reasons = finishReasons(out);
      assert.ok(reasons.length > 0, "finish frame survives");
      assert.ok(
        reasons.every((r) => r !== "stop"),
        `non-stop finish_reason required at split ${k}, got ${JSON.stringify(reasons)}`,
      );
      const held = heldTail(ctx);
      assert.ok(codePoints(held) <= 24, "held tail at most 24 characters");
      assert.ok(byteLength(held) <= 96, "held tail at most 96 UTF-8 bytes");
    }
  }
});

test("DSML leak split across many events is still caught", () => {
  const ctx = makeCtx();
  const leak = "<|DSML|>leak";
  const events = [textEvent("Hi ")];
  for (const ch of leak) events.push(textEvent(ch));
  events.push(textEvent(" trailing"));
  events.push(finishEvent("stop"));
  const out = run(ctx, events);
  assert.equal(joinedContent(out), "Hi ");
  assert.ok(!JSON.stringify(out).includes("DSML"));
  assert.deepEqual(finishReasons(out), ["content_filter"]);
});

test("after a leak, later text content is not forwarded and finish is non-stop", () => {
  const ctx = makeCtx();
  const events = [
    textEvent("before <|DS"),
    textEvent("ML|>bad"),
    textEvent(" more hidden text"),
    textEvent(" even more"),
    finishEvent("stop"),
  ];
  const out = run(ctx, events);
  assert.equal(joinedContent(out), "before ");
  assert.ok(!JSON.stringify(out).includes("DSML"));
  assert.ok(!joinedContent(out).includes("hidden"));
  assert.deepEqual(finishReasons(out), ["content_filter"]);
});

test("holdback is bounded and forwards long clean text immediately", () => {
  const ctx = makeCtx();
  const prefix = "A".repeat(300);
  gateway.onRequest({ model: ctx.model, stream: true }, ctx);
  const first = gateway.onEvent(textEvent(prefix + "<DS"), ctx);
  assert.notEqual(first, null);
  assert.equal(first.choices[0].delta.content, prefix);
  const held = heldTail(ctx);
  assert.equal(held, "<DS");
  assert.ok(codePoints(held) <= 24);
  assert.ok(byteLength(held) <= 96);
  const second = gateway.onEvent(textEvent("ML|>leak"), ctx);
  assert.equal(second, null);
  const finish = gateway.onEvent(finishEvent("stop"), ctx);
  assert.deepEqual(finishReasons([finish]), ["content_filter"]);
});

test("holdback with multi-byte marker prefix stays under 24 chars and 96 UTF-8 bytes", () => {
  const ctx = makeCtx();
  const partial = "<" + "\u200B".repeat(23);
  gateway.onRequest({ model: ctx.model, stream: true }, ctx);
  const out = gateway.onEvent(textEvent("x" + partial), ctx);
  assert.equal(out.choices[0].delta.content, "x");
  const held = heldTail(ctx);
  assert.equal(held, partial);
  assert.ok(codePoints(held) <= 24);
  assert.ok(byteLength(held) <= 96);
  const leak = gateway.onEvent(textEvent("DSML>leaked"), ctx);
  assert.equal(leak, null);
});

test("clean Chat stream passes through byte-identical per event", () => {
  const ctx = makeCtx();
  const events = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "Hello" } }] },
    textEvent(", world"),
    textEvent("! a < b and <b>markup</b>"),
    finishEvent("stop"),
  ];
  const before = events.map((ev) => JSON.stringify(ev));
  gateway.onRequest({ model: ctx.model, stream: true }, ctx);
  for (let i = 0; i < events.length; i++) {
    const r = gateway.onEvent(events[i], ctx);
    assert.notEqual(r, null);
    assert.equal(r, events[i]);
    assert.equal(JSON.stringify(r), before[i]);
  }
  assert.equal(heldTail(ctx), "");
});

test("non-stop finish reason already present is preserved", () => {
  const ctx = makeCtx();
  const out = run(ctx, [textEvent("ok <|DSML"), textEvent("tail"), finishEvent("length")]);
  assert.equal(joinedContent(out), "ok ");
  assert.deepEqual(finishReasons(out), ["length"]);
});

test("logs containment: summary log without reply body or prompt", () => {
  const logs = [];
  const original = console.log;
  console.log = (...args) => {
    logs.push(args.join(" "));
  };
  try {
    const ctx = makeCtx({ model: "m-secret-model", provider: "p-secret-provider", account: "a-secret-account" });
    const secret = "TOP_SECRET_REPLY_BODY_98765";
    run(ctx, [
      textEvent(secret),
      textEvent(" <|DS"),
      textEvent("ML|>hidden"),
      finishEvent("stop"),
    ]);
    assert.equal(logs.length, 1, "one summary log per leak");
    assert.ok(logs[0].includes("code=dsml_leak"));
    assert.ok(logs[0].includes("model=m-secret-model"));
    assert.ok(logs[0].includes("provider=p-secret-provider"));
    assert.ok(logs[0].includes("account=a-secret-account"));
    assert.ok(!logs[0].includes(secret));
    assert.ok(!logs[0].includes("\n"));
  } finally {
    console.log = original;
  }
});

test("non-chat protocols and excluded models/providers pass through unchanged", () => {
  const anthropicEv = textEvent("x <|DSML|> y");
  anthropicEv.type = "content_block_delta";
  const anthropicBefore = JSON.stringify(anthropicEv);
  const ctxAnthropic = makeCtx({ protocol: "anthropic" });
  gateway.onRequest({}, ctxAnthropic);
  const rAnthropic = gateway.onEvent(anthropicEv, ctxAnthropic);
  assert.equal(rAnthropic, anthropicEv);
  assert.equal(JSON.stringify(anthropicEv), anthropicBefore);

  const modelEv = textEvent("x <|DSML|> y");
  const modelBefore = JSON.stringify(modelEv);
  const ctxModel = makeCtx({ options: { excludeModels: ["test-model"] } });
  gateway.onRequest({}, ctxModel);
  const rModel = gateway.onEvent(modelEv, ctxModel);
  assert.equal(rModel, modelEv);
  assert.equal(JSON.stringify(modelEv), modelBefore);

  const providerEv = textEvent("x <|DSML|> y");
  const providerBefore = JSON.stringify(providerEv);
  const ctxProvider = makeCtx({ options: { excludeProviders: ["test-provider"] } });
  gateway.onRequest({}, ctxProvider);
  const rProvider = gateway.onEvent(providerEv, ctxProvider);
  assert.equal(rProvider, providerEv);
  assert.equal(JSON.stringify(providerEv), providerBefore);
});
