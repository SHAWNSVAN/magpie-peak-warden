import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const MARKER = "[magpie-peak-warden: truncated]";
const PROTOCOLS = ["chat", "anthropic", "responses", "gemini"];

function makeCtx(protocol, overrides = {}) {
  return {
    protocol,
    model: "test-model",
    provider: "test-provider",
    account: "test-account",
    status: 200,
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

function bodyFor(protocol, parts, opts = {}) {
  const finish = opts.finish;
  if (protocol === "chat") {
    const msg = { role: "assistant" };
    const reason = parts.filter((p) => p.kind === "reasoning").map((p) => p.text).join("");
    const text = parts.filter((p) => p.kind === "text").map((p) => p.text).join("");
    if (parts.some((p) => p.kind === "reasoning")) msg.reasoning_content = reason;
    msg.content = text;
    if (opts.toolCalls) msg.tool_calls = opts.toolCalls.chat;
    return {
      id: "chatcmpl_1",
      object: "chat.completion",
      model: "test-model",
      choices: [
        {
          index: 0,
          message: msg,
          finish_reason: finish !== undefined ? finish : opts.toolCalls ? "tool_calls" : "stop",
        },
      ],
      usage: { total_tokens: 1 },
    };
  }
  if (protocol === "anthropic") {
    const content = parts.map((p) =>
      p.kind === "reasoning"
        ? { type: "thinking", thinking: p.text }
        : { type: "text", text: p.text },
    );
    if (opts.toolCalls) content.push(...opts.toolCalls.anthropic);
    return {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "test-model",
      content,
      stop_reason: finish !== undefined ? finish : opts.toolCalls ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: {},
    };
  }
  if (protocol === "responses") {
    const output = parts.map((p) =>
      p.kind === "reasoning"
        ? {
            type: "reasoning",
            id: "rs_1",
            summary: [{ type: "summary_text", text: p.text }],
          }
        : {
            type: "message",
            id: "msg_1",
            role: "assistant",
            content: [{ type: "output_text", text: p.text, annotations: [] }],
          },
    );
    if (opts.toolCalls) output.push(...opts.toolCalls.responses);
    const status = finish !== undefined ? finish : "completed";
    const body = {
      id: "resp_1",
      object: "response",
      status,
      output,
      usage: {},
    };
    if (status === "incomplete") body.incomplete_details = { reason: "max_output_tokens" };
    return body;
  }
  const gparts = parts.map((p) =>
    p.kind === "reasoning" ? { text: p.text, thought: true } : { text: p.text },
  );
  if (opts.toolCalls) gparts.push(...opts.toolCalls.gemini);
  return {
    candidates: [
      {
        content: { role: "model", parts: gparts },
        finishReason: finish !== undefined ? finish : "STOP",
        index: 0,
      },
    ],
    modelVersion: "test-model",
    usageMetadata: {},
  };
}

function cleanBody(protocol, text = "Hello, world!") {
  return bodyFor(protocol, [{ kind: "text", text }]);
}

function joinedText(protocol, body) {
  let out = "";
  if (protocol === "chat") {
    for (const c of body.choices || []) {
      const m = c && c.message;
      if (!m) continue;
      if (typeof m.content === "string") out += m.content;
      else if (Array.isArray(m.content)) {
        for (const p of m.content) if (p && typeof p.text === "string") out += p.text;
      }
    }
  } else if (protocol === "anthropic") {
    for (const b of body.content || []) {
      if (b && b.type === "text" && typeof b.text === "string") out += b.text;
    }
  } else if (protocol === "responses") {
    for (const item of body.output || []) {
      if (!item) continue;
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const p of item.content) {
          if (p && (p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
            out += p.text;
          }
        }
      }
    }
  } else {
    for (const c of body.candidates || []) {
      for (const p of (c && c.content && c.content.parts) || []) {
        if (p && p.thought !== true && typeof p.text === "string") out += p.text;
      }
    }
  }
  return out;
}

function joinedReasoning(protocol, body) {
  let out = "";
  if (protocol === "chat") {
    for (const c of body.choices || []) {
      const m = c && c.message;
      if (m && typeof m.reasoning_content === "string") out += m.reasoning_content;
    }
  } else if (protocol === "anthropic") {
    for (const b of body.content || []) {
      if (b && b.type === "thinking" && typeof b.thinking === "string") out += b.thinking;
    }
  } else if (protocol === "responses") {
    for (const item of body.output || []) {
      if (item && item.type === "reasoning") {
        for (const p of item.summary || []) if (p && typeof p.text === "string") out += p.text;
      }
    }
  } else {
    for (const c of body.candidates || []) {
      for (const p of (c && c.content && c.content.parts) || []) {
        if (p && p.thought === true && typeof p.text === "string") out += p.text;
      }
    }
  }
  return out;
}

function finishOf(protocol, body) {
  if (protocol === "chat") {
    return body.choices && body.choices[0] && body.choices[0].finish_reason;
  }
  if (protocol === "anthropic") return body.stop_reason;
  if (protocol === "responses") return body.status;
  return body.candidates && body.candidates[0] && body.candidates[0].finishReason;
}

function hasTruncationSignal(protocol, body) {
  if (JSON.stringify(body).includes(MARKER)) return true;
  if (protocol === "chat") {
    return (body.choices || []).some((c) => c && c.finish_reason && c.finish_reason !== "stop");
  }
  if (protocol === "anthropic") {
    return (
      body.stop_reason &&
      body.stop_reason !== "end_turn" &&
      body.stop_reason !== "stop_sequence"
    );
  }
  if (protocol === "responses") {
    return (
      body.status !== "completed" &&
      body.status !== undefined &&
      body.status !== null &&
      body.status !== "" &&
      !!body.incomplete_details
    );
  }
  return (body.candidates || []).some((c) => c && c.finishReason && c.finishReason !== "STOP");
}

function toolDefRequest(protocol, schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"] }) {
  if (protocol === "chat") {
    return {
      model: "test-model",
      stream: false,
      tools: [{ type: "function", function: { name: "knownTool", parameters: schema } }],
    };
  }
  if (protocol === "anthropic") {
    return {
      model: "test-model",
      stream: false,
      tools: [{ name: "knownTool", input_schema: schema }],
    };
  }
  if (protocol === "responses") {
    return {
      model: "test-model",
      stream: false,
      tools: [{ type: "function", name: "knownTool", parameters: schema }],
    };
  }
  return {
    model: "test-model",
    stream: false,
    tools: [{ functionDeclarations: [{ name: "knownTool", parameters: schema }] }],
  };
}

function toolCallsFor(protocol, { name = "knownTool", args = { path: "ok" }, rawArgs } = {}) {
  const argString = rawArgs !== undefined ? rawArgs : JSON.stringify(args);
  if (protocol === "chat") {
    return {
      chat: [
        { id: "call_1", type: "function", function: { name, arguments: argString } },
      ],
    };
  }
  if (protocol === "anthropic") {
    return {
      anthropic: [
        { type: "tool_use", id: "toolu_1", name, input: rawArgs !== undefined ? rawArgs : args },
      ],
    };
  }
  if (protocol === "responses") {
    return {
      responses: [
        { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: argString },
      ],
    };
  }
  return {
    gemini: [{ functionCall: { name, args: rawArgs !== undefined ? rawArgs : args } }],
  };
}

function assertSummaryLog(line, code) {
  assert.ok(line.includes(`code=${code}`), `log has code=${code}: ${line}`);
  for (const field of ["model=", "provider=", "account=", "status="]) {
    assert.ok(line.includes(field), `log has ${field}: ${line}`);
  }
  assert.ok(!line.includes("\n"), "log is single line");
}

test("clean non-stream replies pass through strictly unchanged for all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(
      protocol,
      [
        { kind: "reasoning", text: "thinking about < b and <b>markup</b>" },
        { kind: "text", text: "Hello, world! A < b and <b>markup</b>" },
      ],
      { finish: protocol === "chat" ? "stop" : protocol === "anthropic" ? "end_turn" : protocol === "responses" ? "completed" : "STOP" },
    );
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} same body reference`);
    assert.equal(JSON.stringify(body), before, `${protocol} input unchanged`);
    assert.equal(JSON.stringify(out), before, `${protocol} output unchanged`);
    assert.equal(logs.length, 0, `${protocol} clean logs nothing`);
    assert.ok(!JSON.stringify(out).includes(MARKER), `${protocol} no marker`);
    assert.equal(finishOf(protocol, out), finishOf(protocol, body), `${protocol} finish unchanged`);
  }
});

test("DSML leak is truncated with non-stop signal and summary log for all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [
      { kind: "text", text: "Hello <|DSML|>tool_calls LEAK_AFTER_SECRET" },
    ]);
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.notEqual(out, body, `${protocol} returns new body`);
    assert.equal(JSON.stringify(body), before, `${protocol} does not mutate input`);
    assert.equal(joinedText(protocol, out), "Hello ", `${protocol} truncated text`);
    assert.ok(!JSON.stringify(out).includes("DSML"), `${protocol} no DSML tag`);
    assert.ok(!JSON.stringify(out).includes("LEAK_AFTER_SECRET"), `${protocol} later text removed`);
    assert.ok(hasTruncationSignal(protocol, out), `${protocol} visible truncation signal`);
    const normal = { chat: "stop", anthropic: "end_turn", responses: "completed", gemini: "STOP" }[protocol];
    assert.notEqual(finishOf(protocol, out), normal, `${protocol} not normal stop`);
    assert.equal(logs.length, 1, `${protocol} one log`);
    assertSummaryLog(logs[0], "nonstream_dsml_leak");
    assert.ok(!logs[0].includes("Hello") && !logs[0].includes("LEAK_AFTER_SECRET"));
  }
});

test("DSML leak inside reasoning/thinking truncates later text and signals for all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [
      { kind: "reasoning", text: "plan <|DSML|> secret_tail" },
      { kind: "text", text: "ANSWER_AFTER_SECRET" },
    ]);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(joinedReasoning(protocol, out), "plan ", `${protocol} reasoning truncated`);
    assert.equal(joinedText(protocol, out), "", `${protocol} later text dropped`);
    assert.ok(!JSON.stringify(out).includes("DSML"), `${protocol} no DSML`);
    assert.ok(!JSON.stringify(out).includes("secret_tail"));
    assert.ok(!JSON.stringify(out).includes("ANSWER_AFTER_SECRET"));
    assert.ok(hasTruncationSignal(protocol, out), `${protocol} signal`);
    assert.equal(logs.length, 1);
    assertSummaryLog(logs[0], "nonstream_dsml_leak");
  }
});

test("control characters are deleted under limit for text and reasoning, without signal or log", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [
      { kind: "reasoning", text: "thin\u0001king" },
      { kind: "text", text: "A\u0001B C" },
    ]);
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.notEqual(out, body, `${protocol} new body on deletion`);
    assert.equal(JSON.stringify(body), before, `${protocol} input unmutated`);
    assert.equal(joinedReasoning(protocol, out), "thinking", `${protocol} reasoning cleaned`);
    assert.equal(joinedText(protocol, out), "AB C", `${protocol} text cleaned`);
    assert.ok(!JSON.stringify(out).includes("\u0001"));
    assert.ok(!JSON.stringify(out).includes("\uFFFD"));
    assert.equal(hasTruncationSignal(protocol, out), false, `${protocol} no signal under limit`);
    assert.equal(finishOf(protocol, out), finishOf(protocol, body), `${protocol} finish unchanged`);
    assert.equal(logs.length, 0, `${protocol} no log under limit`);
  }
});

test("garbled count over garbledLimit truncates with visible signal and log across protocols", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [
      { kind: "text", text: "ok\u0001\u0002\u0003AFTER_GARBLED_SECRET" },
    ]);
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(JSON.stringify(body), before, `${protocol} input unmutated`);
    assert.equal(joinedText(protocol, out), "ok", `${protocol} truncated at garbled char`);
    assert.ok(!JSON.stringify(out).includes("AFTER_GARBLED_SECRET"));
    assert.ok(hasTruncationSignal(protocol, out), `${protocol} signal`);
    assert.equal(logs.length, 1, `${protocol} one log`);
    assertSummaryLog(logs[0], "garbled");
    assert.ok(!logs[0].includes("AFTER_GARBLED_SECRET"));
  }
});

test("garbledLimit option boundary 0/1 is respected", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [{ kind: "text", text: "a\u0001b" }]);
    const ctx = makeCtx(protocol, { options: { garbledLimit: 0 } });
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(joinedText(protocol, out), "a", `${protocol} cut at first garbled char`);
    assert.ok(hasTruncationSignal(protocol, out));
    assert.ok(logs.some((l) => l.includes("code=garbled")));
  }
});

test("repetition loop is only logged and response stays strictly unchanged across protocols", () => {
  const phrase = "This is a repeated sentence for the loop test. ";
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [{ kind: "text", text: phrase.repeat(3) + "AFTER_LOOP_SECRET" }]);
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} same body`);
    assert.equal(JSON.stringify(body), before, `${protocol} byte-identical`);
    assert.equal(finishOf(protocol, out), finishOf(protocol, body));
    assert.equal(logs.length, 1, `${protocol} one log`);
    assertSummaryLog(logs[0], "loop");
    assert.ok(!logs[0].includes("repeated") && !logs[0].includes("AFTER_LOOP_SECRET"));
  }
});

test("reasoning loop is logged and response unchanged across protocols", () => {
  const phrase = "Reasoning repeats the same long sentence over and over. ";
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [
      { kind: "reasoning", text: phrase.repeat(3) },
      { kind: "text", text: "answer" },
    ]);
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(JSON.stringify(body), before);
    assert.ok(logs.some((l) => l.includes("code=loop")), `${protocol} loop log`);
    assert.ok(!logs[0].includes("Reasoning repeats"));
  }
});

test("silent stop is logged without rewriting the response across protocols", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [], {
      finish: protocol === "chat" ? "stop" : protocol === "anthropic" ? "end_turn" : protocol === "responses" ? "completed" : "STOP",
    });
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(JSON.stringify(body), before);
    assert.equal(finishOf(protocol, out), finishOf(protocol, body));
    assert.equal(logs.length, 1);
    assertSummaryLog(logs[0], "silent_stop");
  }
});

test("max-token truncation is logged without rewriting the response across protocols", () => {
  const reasons = { chat: "length", anthropic: "max_tokens", responses: "incomplete", gemini: "MAX_TOKENS" };
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [{ kind: "text", text: "partial answer" }], {
      finish: reasons[protocol],
    });
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(JSON.stringify(body), before);
    assert.equal(logs.length, 1);
    assertSummaryLog(logs[0], "truncated");
  }
});

test("abnormal or missing finish is logged as bad_finish without rewriting across protocols", () => {
  const bodies = {
    chat: bodyFor("chat", [{ kind: "text", text: "x" }], { finish: "error" }),
    anthropic: bodyFor("anthropic", [{ kind: "text", text: "x" }], { finish: "error" }),
    responses: bodyFor("responses", [{ kind: "text", text: "x" }], { finish: "failed" }),
    gemini: bodyFor("gemini", [{ kind: "text", text: "x" }], { finish: "MALFORMED_FUNCTION_CALL" }),
  };
  for (const protocol of PROTOCOLS) {
    const body = bodies[protocol];
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(JSON.stringify(body), before);
    assert.equal(logs.length, 1);
    assertSummaryLog(logs[0], "bad_finish");
  }
});

test("valid tool calls pass unchanged for all four protocols with request tool definitions", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const req = toolDefRequest(protocol);
    const reqBefore = JSON.stringify(req);
    assert.equal(gateway.onRequest(req, ctx), req, `${protocol} onRequest returns body`);
    assert.equal(JSON.stringify(req), reqBefore, `${protocol} request unmutated`);
    const body = bodyFor(protocol, [], { toolCalls: toolCallsFor(protocol) });
    const before = JSON.stringify(body);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} valid tool body unchanged`);
    assert.equal(JSON.stringify(body), before);
    assert.equal(logs.length, 0, `${protocol} valid tool logs nothing`);
  }
});

test("bad tool JSON is logged without rewriting response for all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    gateway.onRequest(toolDefRequest(protocol), ctx);
    const body = bodyFor(protocol, [], {
      toolCalls: toolCallsFor(protocol, { rawArgs: '{"path": SECRET_BAD_JSON' }),
    });
    const before = JSON.stringify(body);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(JSON.stringify(body), before, `${protocol} byte-identical`);
    assert.equal(logs.length, 1);
    assertSummaryLog(logs[0], "tool_bad_json");
    assert.ok(!logs[0].includes("SECRET_BAD_JSON"));
  }
});

test("unknown tool is logged only when request tool definitions exist", () => {
  for (const protocol of PROTOCOLS) {
    {
      const ctx = makeCtx(protocol);
      gateway.onRequest(toolDefRequest(protocol), ctx);
      const body = bodyFor(protocol, [], {
        toolCalls: toolCallsFor(protocol, { name: "unknownTool" }),
      });
      const before = JSON.stringify(body);
      const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
      assert.equal(out, body, `${protocol} unchanged`);
      assert.equal(JSON.stringify(body), before);
      assert.equal(logs.length, 1);
      assertSummaryLog(logs[0], "tool_unknown");
    }
    {
      const ctx = makeCtx(protocol);
      gateway.onRequest({ model: "test-model", stream: false }, ctx);
      const body = bodyFor(protocol, [], {
        toolCalls: toolCallsFor(protocol, { name: "unknownTool" }),
      });
      const before = JSON.stringify(body);
      const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
      assert.equal(out, body, `${protocol} no defs unchanged`);
      assert.equal(JSON.stringify(body), before);
      assert.equal(logs.length, 0, `${protocol} no defs no unknown log`);
    }
  }
});

test("missing required tool fields are logged without rewriting response", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    gateway.onRequest(toolDefRequest(protocol), ctx);
    const body = bodyFor(protocol, [], {
      toolCalls: toolCallsFor(protocol, { name: "knownTool", args: {} }),
    });
    const before = JSON.stringify(body);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(JSON.stringify(body), before);
    assert.equal(logs.length, 1);
    assertSummaryLog(logs[0], "tool_missing_required");
  }
});

test("non-stream optional fields explicitly null log nothing for all four protocols", () => {
  const schema = {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: "number" },
      limit: { type: "number" },
      timeout: { type: "number" },
    },
    required: ["path"],
  };
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    gateway.onRequest(toolDefRequest(protocol, schema), ctx);
    const body = bodyFor(protocol, [], {
      toolCalls: toolCallsFor(protocol, {
        name: "knownTool",
        args: { path: "ok", offset: null, limit: null, timeout: null },
      }),
    });
    const before = JSON.stringify(body);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(JSON.stringify(body), before);
    assert.equal(logs.length, 0, `${protocol} optional null logs nothing`);
  }
});

test("non-stream required nullable null logs nothing while non-nullable required null logs missing", () => {
  const schema = {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: ["number", "null"] },
      limit: { anyOf: [{ type: "number" }, { type: "null" }] },
      timeout: { type: "number", nullable: true },
    },
    required: ["path", "offset", "limit", "timeout"],
  };
  for (const protocol of PROTOCOLS) {
    const okCtx = makeCtx(protocol);
    gateway.onRequest(toolDefRequest(protocol, schema), okCtx);
    const okBody = bodyFor(protocol, [], {
      toolCalls: toolCallsFor(protocol, {
        name: "knownTool",
        args: { path: "ok", offset: null, limit: null, timeout: null },
      }),
    });
    const ok = captureLogs(() => gateway.onResponse(okBody, okCtx));
    assert.equal(ok.value, okBody, `${protocol} nullable body unchanged`);
    assert.equal(ok.logs.length, 0, `${protocol} nullable required null logs nothing`);

    const badCtx = makeCtx(protocol);
    gateway.onRequest(toolDefRequest(protocol, schema), badCtx);
    const badBody = bodyFor(protocol, [], {
      toolCalls: toolCallsFor(protocol, {
        name: "knownTool",
        args: { path: null, offset: null, limit: null, timeout: null },
      }),
    });
    const before = JSON.stringify(badBody);
    const bad = captureLogs(() => gateway.onResponse(badBody, badCtx));
    assert.equal(bad.value, badBody, `${protocol} non-nullable body unchanged`);
    assert.equal(JSON.stringify(badBody), before);
    assert.equal(bad.logs.length, 1);
    assertSummaryLog(bad.logs[0], "tool_missing_required");
  }
});

test("non-stream required field undefined still logs missing", () => {
  const schema = {
    type: "object",
    properties: { path: { type: "string" }, offset: { type: ["number", "null"] } },
    required: ["path", "offset"],
  };
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    gateway.onRequest(toolDefRequest(protocol, schema), ctx);
    const body = bodyFor(protocol, [], {
      toolCalls: toolCallsFor(protocol, {
        name: "knownTool",
        args: { path: "ok", offset: undefined },
      }),
    });
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
    assert.equal(out, body, `${protocol} unchanged`);
    assert.equal(logs.length, 1);
    assertSummaryLog(logs[0], "tool_missing_required");
  }
});

test("each detection code is logged at most once per response", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const multi =
      protocol === "gemini"
        ? bodyFor(protocol, [], {
            toolCalls: {
              gemini: [
                { functionCall: { name: "t", args: "{bad" } },
                { functionCall: { name: "t2", args: "{worse" } },
              ],
            },
          })
        : protocol === "chat"
          ? bodyFor(protocol, [], {
              toolCalls: {
                chat: [
                  { id: "c1", type: "function", function: { name: "t", arguments: "{bad" } },
                  { id: "c2", type: "function", function: { name: "t2", arguments: "{worse" } },
                ],
              },
            })
          : protocol === "anthropic"
            ? bodyFor(protocol, [], {
                toolCalls: {
                  anthropic: [
                    { type: "tool_use", id: "t1", name: "t", input: "{bad" },
                    { type: "tool_use", id: "t2", name: "t2", input: "{worse" },
                  ],
                },
              })
            : bodyFor(protocol, [], {
                toolCalls: {
                  responses: [
                    { type: "function_call", id: "f1", call_id: "c1", name: "t", arguments: "{bad" },
                    { type: "function_call", id: "f2", call_id: "c2", name: "t2", arguments: "{worse" },
                  ],
                },
              });
    const { logs } = captureLogs(() => gateway.onResponse(multi, ctx));
    assert.equal(logs.filter((l) => l.includes("code=tool_bad_json")).length, 1, `${protocol} single bad json log`);
  }
});

test("excludeProviders and excludeModels return excluded responses untouched with no logs", () => {
  for (const protocol of PROTOCOLS) {
    const body = bodyFor(protocol, [{ kind: "text", text: "Hello <|DSML|>SECRET" }]);
    const before = JSON.stringify(body);
    {
      const ctx = makeCtx(protocol, { options: { excludeModels: ["test-model"] } });
      const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
      assert.equal(out, body, `${protocol} excluded model same body`);
      assert.equal(JSON.stringify(body), before);
      assert.equal(logs.length, 0);
    }
    {
      const ctx = makeCtx(protocol, { options: { excludeProviders: ["test-provider"] } });
      const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));
      assert.equal(out, body, `${protocol} excluded provider same body`);
      assert.equal(JSON.stringify(body), before);
      assert.equal(logs.length, 0);
    }
  }
});

test("onResponse handles missing ctx or unknown protocol without throwing", () => {
  const body = cleanBody("chat");
  assert.equal(gateway.onResponse(body, undefined), body);
  assert.equal(gateway.onResponse(body, { protocol: "unknown" }), body);
  assert.equal(gateway.onResponse(null, makeCtx("chat")), undefined);
});
