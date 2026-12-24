import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";
import * as toolGuard from "../lib/tool-guard.js";
import * as nonstreamGuard from "../lib/nonstream-guard.js";
import * as sharedToolDefs from "../lib/tool-defs.js";

const PROTOCOLS = ["chat", "anthropic", "responses", "gemini"];
const NORMAL = { chat: "stop", anthropic: "end_turn", responses: "completed", gemini: "STOP" };
const DEFS_KEY = "peak-warden-tool-defs";
const MARKER = "[magpie-peak-warden: truncated]";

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
  return { candidates: [{ content: { role: "model", parts: [{ text }] } }] };
}

function finishEventsFor(protocol) {
  if (protocol === "chat") return [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];
  if (protocol === "anthropic") {
    return [
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    return [
      {
        type: "response.completed",
        response: { id: "resp_1", object: "response", status: "completed", output: [] },
      },
    ];
  }
  return [{ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] }];
}

function cleanTailEvents(protocol, input) {
  if (protocol === "responses") {
    return [
      textEventFor(protocol, input),
      {
        type: "response.output_text.done",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        text: input,
      },
      ...finishEventsFor(protocol),
    ];
  }
  if (protocol === "anthropic") {
    return [
      textEventFor(protocol, input),
      { type: "content_block_stop", index: 0 },
      ...finishEventsFor(protocol),
    ];
  }
  return [textEventFor(protocol, input), ...finishEventsFor(protocol)];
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
      if (ev.type === "message_stop") {
        const r = ev.stop_reason || (ev.delta && ev.delta.stop_reason);
        if (r) reasons.push(r);
      }
    } else if (protocol === "responses") {
      if (ev.type === "response.completed" || ev.type === "response.incomplete") {
        if (ev.response && ev.response.status) reasons.push(ev.response.status);
      }
    } else {
      for (const c of ev.candidates || []) if (c && c.finishReason) reasons.push(c.finishReason);
    }
  }
  return reasons;
}

function hasEndFrame(protocol, events) {
  if (protocol === "chat") return events.some((ev) => (ev.choices || []).some((c) => c && c.finish_reason));
  if (protocol === "anthropic") return events.some((ev) => ev.type === "message_stop");
  if (protocol === "responses") {
    return events.some((ev) => ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.failed");
  }
  return events.some((ev) => (ev.candidates || []).some((c) => c && c.finishReason));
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

test("clean held-tail streams keep full text and normal finish for all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    for (const input of ["Hello <DS", "<DS"]) {
      const ctx = makeCtx(protocol);
      const events = cleanTailEvents(protocol, input);
      const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
      assert.ok(hasEndFrame(protocol, out), `${protocol} ${JSON.stringify(input)} end frame kept`);
      if (protocol === "anthropic") {
        const expected = input === "Hello <DS" ? "Hello " : "";
        assert.equal(joinedText(protocol, out), expected, `${protocol} ${JSON.stringify(input)} ambiguous tail withheld`);
        assert.ok(logs.some((l) => l.includes("anthropic_tail_truncated")), `${protocol} ${JSON.stringify(input)} tail truncated log`);
        assert.ok(out.some((ev) => ev.type === "content_block_stop" && ev.index === 0), `${protocol} ${JSON.stringify(input)} stop frame preserved`);
        const reasons = finishReasons(protocol, out);
        assert.ok(reasons.length > 0, `${protocol} ${JSON.stringify(input)} finish reason present`);
        for (const r of reasons) assert.equal(r, "max_tokens", `${protocol} ${JSON.stringify(input)} non-stop finish`);
        assert.deepEqual(heldTails(ctx), [], `${protocol} ${JSON.stringify(input)} tail cleared`);
        assert.ok(!JSON.stringify(out).includes("DSML"), `${protocol} ${JSON.stringify(input)} no leak`);
        continue;
      }
      assert.equal(joinedText(protocol, out), input, `${protocol} ${JSON.stringify(input)} full visible text`);
      assert.equal(logs.length, 0, `${protocol} ${JSON.stringify(input)} no detection logs`);
      const reasons = finishReasons(protocol, out);
      assert.ok(reasons.length > 0, `${protocol} ${JSON.stringify(input)} finish reason present`);
      for (const r of reasons) assert.equal(r, NORMAL[protocol], `${protocol} ${JSON.stringify(input)} normal finish`);
      assert.deepEqual(heldTails(ctx), [], `${protocol} ${JSON.stringify(input)} tail released`);
      assert.ok(!JSON.stringify(out).includes("DSML"), `${protocol} ${JSON.stringify(input)} no leak`);
    }
  }
});

test("real split DSML leaks still truncate with non-stop signals on all protocols", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = [
      textEventFor(protocol, "Hello <|DS"),
      textEventFor(protocol, "ML|>LEAK_AFTER"),
      ...finishEventsFor(protocol),
    ];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    const expected = protocol === "responses" ? "Hello " + MARKER : "Hello ";
    assert.equal(joinedText(protocol, out), expected, `${protocol} leak truncated`);
    assert.ok(!JSON.stringify(out).includes("DSML"), `${protocol} no DSML`);
    assert.ok(!JSON.stringify(out).includes("LEAK_AFTER"), `${protocol} later text dropped`);
    assert.ok(hasEndFrame(protocol, out), `${protocol} end frame kept`);
    const reasons = finishReasons(protocol, out);
    assert.ok(reasons.some((r) => r !== NORMAL[protocol]), `${protocol} non-stop signal`);
    assert.ok(logs.some((l) => l.includes("code=dsml_leak")), `${protocol} leak log`);
  }
});

test("anthropic multi-channel clean tails truncate with non-stop signal, never silent normal stop", () => {
  const scenarios = [
    {
      label: "multi index text+reasoning",
      events: [
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Think <DS" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello <DS" } },
      ],
    },
    {
      label: "same index held+rheld",
      events: [
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Think <DS" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello <DS" } },
      ],
    },
  ];
  for (const s of scenarios) {
    const ctx = makeCtx("anthropic");
    const { value: out, logs } = captureLogs(() =>
      runEvents(ctx, [...s.events, ...finishEventsFor("anthropic")]),
    );
    assert.ok(hasEndFrame("anthropic", out), `${s.label} end frame kept`);
    const reasons = finishReasons("anthropic", out);
    assert.ok(reasons.length > 0, `${s.label} finish reason present`);
    assert.ok(reasons.some((r) => r !== NORMAL.anthropic), `${s.label} non-stop signal`);
    assert.ok(!reasons.includes(NORMAL.anthropic), `${s.label} no normal end_turn`);
    assert.ok(logs.some((l) => l.includes("anthropic_tail_truncated")), `${s.label} tail truncated log`);
    assert.deepEqual(heldTails(ctx), [], `${s.label} tails cleared`);
    assert.ok(!JSON.stringify(out).includes("DSML"), `${s.label} no DSML`);
    assert.ok(!JSON.stringify(out).includes("<DS"), `${s.label} no tail fragment`);
  }
});

test("shared tool-def module supplies one extractor and one key to both guards", () => {
  assert.equal(toolGuard.extractToolDefs, sharedToolDefs.extractToolDefs);
  assert.equal(nonstreamGuard.extractToolDefs, sharedToolDefs.extractToolDefs);
  assert.equal(toolGuard.TOOL_DEFS_KEY, sharedToolDefs.TOOL_DEFS_KEY);
  assert.equal(nonstreamGuard.TOOL_DEFS_KEY, sharedToolDefs.TOOL_DEFS_KEY);
  assert.equal(sharedToolDefs.TOOL_DEFS_KEY, DEFS_KEY);
});

test("schema key aliases and body.functions extract equally for stream and non-stream", () => {
  const cases = [
    {
      protocol: "chat",
      body: {
        tools: [
          { type: "function", function: { name: "a", parameters: { required: ["p"] } } },
          { type: "function", function: { name: "b", parametersJsonSchema: { required: ["q"] } } },
          { name: "c", parameters_json_schema: { required: ["r"] } },
          { name: "d", schema: { required: ["s"] } },
        ],
        functions: [{ name: "e", parametersJsonSchema: { required: ["t"] } }],
      },
      expected: {
        a: { required: ["p"] },
        b: { required: ["q"] },
        c: { required: ["r"] },
        d: { required: ["s"] },
        e: { required: ["t"] },
      },
    },
    {
      protocol: "anthropic",
      body: {
        tools: [
          { name: "a", input_schema: { required: ["p", "p"] } },
          { name: "b", schema: { required: ["q"] } },
        ],
      },
      expected: { a: { required: ["p"] }, b: { required: ["q"] } },
    },
    {
      protocol: "responses",
      body: {
        tools: [
          { type: "function", name: "a", parametersJsonSchema: { required: ["p"] } },
          { type: "function", function: { name: "b", schema: { required: ["q"] } } },
        ],
      },
      expected: { a: { required: ["p"] }, b: { required: ["q"] } },
    },
    {
      protocol: "gemini",
      body: {
        tools: [
          { functionDeclarations: [{ name: "a", parametersJsonSchema: { required: ["p"] } }] },
          { function_declarations: [{ name: "b", schema: { required: ["q"] } }] },
        ],
      },
      expected: { a: { required: ["p"] }, b: { required: ["q"] } },
    },
  ];
  for (const item of cases) {
    const streamCtx = makeCtx(item.protocol);
    const responseCtx = makeCtx(item.protocol, { stream: false });
    gateway.onRequest(item.body, streamCtx);
    gateway.onRequest(item.body, responseCtx);
    assert.deepEqual(streamCtx.state[DEFS_KEY], item.expected, `${item.protocol} stream defs`);
    assert.deepEqual(responseCtx.state[DEFS_KEY], item.expected, `${item.protocol} response defs`);
    assert.deepEqual(streamCtx.state[DEFS_KEY], responseCtx.state[DEFS_KEY], `${item.protocol} parity`);
  }
});

function toolRequest(protocol) {
  const schema = { type: "object", required: ["path"] };
  if (protocol === "chat") {
    return { tools: [{ type: "function", function: { name: "knownTool", parameters: schema } }] };
  }
  if (protocol === "anthropic") {
    return { tools: [{ name: "knownTool", input_schema: schema }] };
  }
  if (protocol === "responses") {
    return { tools: [{ type: "function", function: { name: "knownTool", schema } }] };
  }
  return { tools: [{ functionDeclarations: [{ name: "knownTool", schema }] }] };
}

function streamToolEvents(protocol, name, argText) {
  if (protocol === "chat") {
    return [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name, arguments: argText } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
  }
  if (protocol === "anthropic") {
    return [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name, input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: argText } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    return [
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "c1", name, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc1", output_index: 0, delta: argText },
      { type: "response.function_call_arguments.done", item_id: "fc1", output_index: 0, arguments: argText },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "c1", name, arguments: argText } },
      {
        type: "response.completed",
        response: {
          id: "r1",
          object: "response",
          status: "completed",
          output: [{ type: "function_call", id: "fc1", call_id: "c1", name, arguments: argText }],
        },
      },
    ];
  }
  return [
    { candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: argText } }] } }] },
    { candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] },
  ];
}

function nonstreamToolBody(protocol, name, rawArgText, parsedArgs) {
  if (protocol === "chat") {
    return {
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{ id: "c1", type: "function", function: { name, arguments: rawArgText } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
  }
  if (protocol === "anthropic") {
    let input = parsedArgs;
    if (parsedArgs === "RAW") input = rawArgText;
    return {
      type: "message",
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name, input }],
      stop_reason: "tool_use",
    };
  }
  if (protocol === "responses") {
    return {
      id: "r1",
      object: "response",
      status: "completed",
      output: [{ type: "function_call", id: "fc1", call_id: "c1", name, arguments: rawArgText }],
    };
  }
  return {
    candidates: [
      {
        content: { role: "model", parts: [{ functionCall: { name, args: parsedArgs === "RAW" ? rawArgText : parsedArgs } }] },
        finishReason: "STOP",
      },
    ],
  };
}

test("bad JSON, unknown tool, missing required parity between stream and non-stream", () => {
  const cases = [
    { label: "bad JSON", name: "knownTool", raw: '{"path":', code: "tool_bad_json" },
    { label: "unknown tool", name: "nope", raw: '{"path":"x"}', code: "tool_unknown" },
    { label: "missing required", name: "knownTool", raw: "{}", code: "tool_missing_required" },
    { label: "null required", name: "knownTool", raw: '{"path":null}', code: "tool_missing_required" },
  ];
  for (const protocol of PROTOCOLS) {
    for (const c of cases) {
      const parsed = (() => {
        try {
          return JSON.parse(c.raw);
        } catch {
          return "RAW";
        }
      })();
      const req = toolRequest(protocol);
      const streamCtx = makeCtx(protocol);
      const streamRes = captureLogs(() =>
        runEvents(streamCtx, streamToolEvents(protocol, c.name, c.raw), req),
      );
      assert.ok(streamRes.logs.some((l) => l.includes(`code=${c.code}`)), `${protocol} ${c.label} stream log`);
      const responseCtx = makeCtx(protocol, { stream: false, status: 200 });
      gateway.onRequest(req, responseCtx);
      const responseRes = captureLogs(() =>
        gateway.onResponse(
          nonstreamToolBody(protocol, c.name, c.raw, protocol === "gemini" || protocol === "anthropic" ? parsed : parsed),
          responseCtx,
        ),
      );
      assert.ok(responseRes.logs.some((l) => l.includes(`code=${c.code}`)), `${protocol} ${c.label} response log`);
    }
  }
});

test("valid tool calls pass both stream and non-stream paths with identical defs", () => {
  for (const protocol of PROTOCOLS) {
    const req = toolRequest(protocol);
    const streamCtx = makeCtx(protocol);
    const streamRes = captureLogs(() =>
      runEvents(streamCtx, streamToolEvents(protocol, "knownTool", '{"path":"ok"}'), req),
    );
    assert.equal(streamRes.logs.length, 0, `${protocol} valid stream no log`);

    const responseCtx = makeCtx(protocol, { stream: false, status: 200 });
    gateway.onRequest(req, responseCtx);
    const responseRes = captureLogs(() =>
      gateway.onResponse(nonstreamToolBody(protocol, "knownTool", '{"path":"ok"}', { path: "ok" }), responseCtx),
    );
    assert.equal(responseRes.logs.length, 0, `${protocol} valid response no log`);
    assert.deepEqual(streamCtx.state[DEFS_KEY], responseCtx.state[DEFS_KEY], `${protocol} same defs state`);
  }
});
