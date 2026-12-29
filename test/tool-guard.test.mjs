import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const PROTOCOLS = ["chat", "anthropic", "responses", "gemini"];
const DEFS_KEY = "peak-warden-tool-defs";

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

function requestFor(protocol) {
  if (protocol === "chat") {
    return {
      model: "test-model",
      stream: true,
      prompt: "PROMPT_SECRET",
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        },
      ],
    };
  }
  if (protocol === "anthropic") {
    return {
      model: "test-model",
      stream: true,
      prompt: "PROMPT_SECRET",
      tools: [
        {
          name: "read_file",
          description: "read a file",
          input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      ],
    };
  }
  if (protocol === "responses") {
    return {
      model: "test-model",
      stream: true,
      prompt: "PROMPT_SECRET",
      tools: [
        {
          type: "function",
          name: "read_file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      ],
    };
  }
  return {
    model: "test-model",
    stream: true,
    prompt: "PROMPT_SECRET",
    tools: [
      {
        functionDeclarations: [
          {
            name: "read_file",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        ],
      },
    ],
  };
}

function split2(s) {
  const mid = Math.floor(s.length / 2);
  return [s.slice(0, mid), s.slice(mid)];
}

function toolCallEvents(protocol, name, argsText) {
  if (protocol === "chat") {
    const [a, b] = split2(argsText);
    return [
      {
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: "" } }],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: b } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
  }
  if (protocol === "anthropic") {
    const chunks = split2(argsText);
    return [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [] } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
      ...chunks.map((c) => ({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: c },
      })),
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    const chunks = split2(argsText);
    return [
      { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", output: [] } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: "" },
      },
      ...chunks.map((c) => ({
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 0,
        delta: c,
      })),
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_1",
        output_index: 0,
        arguments: argsText,
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: argsText },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          object: "response",
          status: "completed",
          output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: argsText }],
        },
      },
    ];
  }
  let args = argsText;
  try {
    args = JSON.parse(argsText);
  } catch {}
  return [
    { candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] },
    { candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] },
  ];
}

function trailingContentEvent(protocol) {
  if (protocol === "chat") return { choices: [{ index: 0, delta: { content: "AFTER_BAD_TOOL_SECRET" } }] };
  if (protocol === "anthropic") {
    return { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "AFTER_BAD_TOOL_SECRET" } };
  }
  if (protocol === "responses") {
    return {
      type: "response.output_text.delta",
      item_id: "msg_2",
      output_index: 1,
      content_index: 0,
      delta: "AFTER_BAD_TOOL_SECRET",
    };
  }
  return { candidates: [{ content: { role: "model", parts: [{ text: "AFTER_BAD_TOOL_SECRET" }] } }] };
}

function hasEndFrame(protocol, events) {
  if (protocol === "chat") return events.some((ev) => (ev.choices || []).some((c) => c && c.finish_reason));
  if (protocol === "anthropic") return events.some((ev) => ev.type === "message_stop");
  if (protocol === "responses") {
    return events.some((ev) => ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.failed");
  }
  return events.some((ev) => (ev.candidates || []).some((c) => c && c.finishReason));
}

function capture(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.map(String).join(" "));
  try {
    return { value: fn(), logs };
  } finally {
    console.log = original;
  }
}

function runEvents(ctx, events, body = requestFor(ctx.protocol)) {
  gateway.onRequest(body, ctx);
  const out = [];
  for (const ev of events) {
    const r = gateway.onEvent(ev, ctx);
    if (r !== null && r !== undefined) out.push(r);
  }
  return out;
}

function assertSummaryLog(logs, code) {
  assert.equal(logs.length, 1);
  assert.equal(logs[0].split("\n").length, 1);
  assert.ok(logs[0].includes("code=" + code), logs[0]);
  assert.ok(logs[0].includes("model=test-model"), logs[0]);
  assert.ok(logs[0].includes("provider=test-provider"), logs[0]);
  assert.ok(logs[0].includes("account=test-account"), logs[0]);
  assert.ok(logs[0].includes("status=interrupted"), logs[0]);
  assert.ok(!logs[0].includes("SECRET"), logs[0]);
  assert.ok(!logs[0].includes("PROMPT_SECRET"), logs[0]);
}

test("onRequest extracts tool definitions for all four protocols and leaves request untouched", () => {
  const bodies = {
    chat: {
      tools: [
        { type: "function", function: { name: "read_file", parameters: { required: ["path"] } } },
        { type: "function", function: { name: "ping", parameters: {} } },
      ],
    },
    anthropic: {
      tools: [
        { name: "read_file", input_schema: { required: ["path", "mode"] } },
        { name: "ping", input_schema: {} },
      ],
    },
    responses: {
      tools: [
        { type: "function", name: "read_file", parameters: { required: ["path"] } },
        { type: "function", function: { name: "list_files", parameters: { required: [] } } },
      ],
    },
    gemini: {
      tools: [
        { functionDeclarations: [{ name: "read_file", parameters: { required: ["path"] } }] },
        { function_declarations: [{ name: "list_files", parameters: { required: ["dir"] } }] },
      ],
    },
  };
  const expected = {
    chat: { read_file: { required: ["path"] }, ping: { required: [] } },
    anthropic: { read_file: { required: ["path", "mode"] }, ping: { required: [] } },
    responses: { read_file: { required: ["path"] }, list_files: { required: [] } },
    gemini: { read_file: { required: ["path"] }, list_files: { required: ["dir"] } },
  };
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const body = bodies[protocol];
    const before = JSON.stringify(body);
    assert.equal(gateway.onRequest(body, ctx), body);
    assert.equal(JSON.stringify(body), before);
    assert.deepEqual(ctx.state[DEFS_KEY], expected[protocol], protocol);
  }
});

test("valid tool calls pass through byte-identical per event for all four protocols", () => {
  const args = JSON.stringify({ path: "/tmp/SECRET_ARG_VALUE.txt" });
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = toolCallEvents(protocol, "read_file", args);
    const before = events.map((e) => JSON.stringify(e));
    const { value: out, logs } = capture(() => runEvents(ctx, events));
    assert.equal(out.length, events.length, protocol);
    for (let i = 0; i < events.length; i++) {
      assert.equal(out[i], events[i], `${protocol} event ${i} identity`);
      assert.equal(JSON.stringify(out[i]), before[i], `${protocol} event ${i} bytes`);
    }
    assert.equal(logs.length, 0, protocol);
  }
});

for (const [label, code, name, args] of [
  ["bad JSON", "tool_bad_json", "read_file", '{"path":"SECRET_ARG_VALUE"'],
  ["unknown tool", "tool_unknown", "not_in_request", '{"path":"SECRET_ARG_VALUE"}'],
  ["missing required", "tool_missing_required", "read_file", '{"other":"SECRET_ARG_VALUE"}'],
]) {
  test(`${label} interrupts stream and drops finish/end frames for all four protocols`, () => {
    for (const protocol of PROTOCOLS) {
      const ctx = makeCtx(protocol);
      const events = [...toolCallEvents(protocol, name, args), trailingContentEvent(protocol)];
      const { value: out, logs } = capture(() => runEvents(ctx, events));
      assert.equal(hasEndFrame(protocol, out), false, `${protocol} end frame dropped`);
      assert.ok(!JSON.stringify(out).includes("AFTER_BAD_TOOL_SECRET"), `${protocol} later content dropped`);
      assertSummaryLog(logs, code);
    }
  });
}

test("required field present as null also counts as missing", () => {
  const ctx = makeCtx("chat");
  const events = toolCallEvents("chat", "read_file", '{"path":null}');
  const { value: out, logs } = capture(() => runEvents(ctx, events));
  assert.equal(hasEndFrame("chat", out), false);
  assertSummaryLog(logs, "tool_missing_required");
});

function requestWithSchema(protocol, name, schema) {
  if (protocol === "chat") {
    return { model: "test-model", stream: true, tools: [{ type: "function", function: { name, parameters: schema } }] };
  }
  if (protocol === "anthropic") {
    return { model: "test-model", stream: true, tools: [{ name, input_schema: schema }] };
  }
  if (protocol === "responses") {
    return { model: "test-model", stream: true, tools: [{ type: "function", name, parameters: schema }] };
  }
  return { model: "test-model", stream: true, tools: [{ functionDeclarations: [{ name, parameters: schema }] }] };
}

test("optional fields explicitly null pass for all protocols even when not nullable", () => {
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
  const args = JSON.stringify({ path: "/tmp/SECRET_ARG_VALUE.txt", offset: null, limit: null, timeout: null });
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = toolCallEvents(protocol, "read", args);
    const { value: out, logs } = capture(() => runEvents(ctx, events, requestWithSchema(protocol, "read", schema)));
    assert.equal(out.length, events.length, protocol);
    assert.equal(logs.length, 0, protocol);
  }
});

test("required nullable fields accept null while non-nullable required null still interrupts", () => {
  const schema = {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: ["number", "null"] },
      limit: { anyOf: [{ type: "number" }, { type: "null" }] },
      timeout: { type: "number", nullable: true },
      workdir: { oneOf: [{ type: "string" }, { type: "null" }] },
      mode: { type: "string", enum: ["a", null] },
    },
    required: ["path", "offset", "limit", "timeout", "workdir", "mode"],
  };
  const schemaCtx = makeCtx("chat");
  gateway.onRequest(requestWithSchema("chat", "read", schema), schemaCtx);
  assert.deepEqual(schemaCtx.state[DEFS_KEY].read, {
    required: ["path", "offset", "limit", "timeout", "workdir", "mode"],
    nullable: ["offset", "limit", "timeout", "workdir", "mode"],
  });

  const nullableArgs = JSON.stringify({ path: "x", offset: null, limit: null, timeout: null, workdir: null, mode: null });
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = toolCallEvents(protocol, "read", nullableArgs);
    const { value: out, logs } = capture(() => runEvents(ctx, events, requestWithSchema(protocol, "read", schema)));
    assert.equal(out.length, events.length, protocol);
    assert.equal(logs.length, 0, protocol);
  }

  const nonNullableArgs = JSON.stringify({ path: null, offset: null, limit: null, timeout: null, workdir: null, mode: null });
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = toolCallEvents(protocol, "read", nonNullableArgs);
    const { value: out, logs } = capture(() => runEvents(ctx, events, requestWithSchema(protocol, "read", schema)));
    assert.equal(hasEndFrame(protocol, out), false, protocol);
    assertSummaryLog(logs, "tool_missing_required");
  }
});

test("required fields missing or undefined still interrupt", () => {
  const schema = {
    type: "object",
    properties: { path: { type: "string" }, offset: { type: ["number", "null"] } },
    required: ["path", "offset"],
  };
  const missingCtx = makeCtx("chat");
  const missingEvents = toolCallEvents("chat", "read", JSON.stringify({ offset: null }));
  const missing = capture(() => runEvents(missingCtx, missingEvents, requestWithSchema("chat", "read", schema)));
  assert.equal(hasEndFrame("chat", missing.value), false);
  assertSummaryLog(missing.logs, "tool_missing_required");

  const undefinedCtx = makeCtx("gemini");
  const undefinedEvents = [
    { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "read", args: { path: "x", offset: undefined } } }] } }] },
    { candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] },
  ];
  const undefinedResult = capture(() => runEvents(undefinedCtx, undefinedEvents, requestWithSchema("gemini", "read", schema)));
  assert.equal(hasEndFrame("gemini", undefinedResult.value), false);
  assertSummaryLog(undefinedResult.logs, "tool_missing_required");
});

test("without request tool definitions unknown tool is not judged, bad JSON still is", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const noTools = { model: "test-model", stream: true };
    const okEvents = toolCallEvents(protocol, "not_in_request", '{"path":"x"}');
    const ok = capture(() => runEvents(ctx, okEvents, noTools));
    assert.equal(ok.value.length, okEvents.length, `${protocol} unknown passes without defs`);
    assert.equal(ok.logs.length, 0, protocol);

    const ctxBad = makeCtx(protocol);
    const badEvents = toolCallEvents(protocol, "not_in_request", '{"path":');
    const bad = capture(() => runEvents(ctxBad, badEvents, noTools));
    assert.equal(hasEndFrame(protocol, bad.value), false, `${protocol} bad json still interrupted`);
    assertSummaryLog(bad.logs, "tool_bad_json");
  }
});

test("excluded model/provider bypass tool validation unchanged", () => {
  const events = toolCallEvents("chat", "not_in_request", "{bad");
  for (const options of [{ excludeModels: ["test-model"] }, { excludeProviders: ["test-provider"] }]) {
    const ctx = makeCtx("chat", { options });
    const { value: out, logs } = capture(() => runEvents(ctx, events));
    assert.equal(out.length, events.length);
    for (let i = 0; i < events.length; i++) assert.equal(out[i], events[i]);
    assert.equal(logs.length, 0);
  }
});

test("chat fragmented tool name and arguments accumulate across chunks", () => {
  const ctx = makeCtx("chat");
  const events = [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"pa' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "_file", arguments: 'th":"/a"}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
  const { value: out, logs } = capture(() => runEvents(ctx, events));
  assert.equal(out.length, events.length);
  for (let i = 0; i < events.length; i++) assert.equal(out[i], events[i]);
  assert.equal(logs.length, 0);
});

test("parallel and fragmented tool calls are tracked independently", () => {
  const valid = [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: '{"pa' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":"/b"}' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/a"}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
  const ctx = makeCtx("chat");
  const { value: out, logs } = capture(() => runEvents(ctx, valid));
  assert.equal(out.length, valid.length);
  for (let i = 0; i < valid.length; i++) assert.equal(out[i], valid[i]);
  assert.equal(logs.length, 0);

  const invalid = [
    valid[0],
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    valid[2],
    valid[3],
  ];
  const ctxBad = makeCtx("chat");
  const bad = capture(() => runEvents(ctxBad, invalid));
  assert.equal(hasEndFrame("chat", bad.value), false);
  assertSummaryLog(bad.logs, "tool_bad_json");
});
