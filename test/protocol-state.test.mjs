import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const PROTOCOLS = ["chat", "anthropic", "responses", "gemini"];
const MARK = "DS" + "ML";
const LEAK = "<|" + MARK + "|>" + "tool_calls";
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

function requestFor(protocol) {
  if (protocol === "chat") {
    return {
      model: "test-model",
      stream: true,
      tools: [{ type: "function", function: { name: "read_file", parameters: { required: ["path"] } } }],
    };
  }
  if (protocol === "anthropic") {
    return {
      model: "test-model",
      stream: true,
      tools: [{ name: "read_file", input_schema: { required: ["path"] } }],
    };
  }
  if (protocol === "responses") {
    return {
      model: "test-model",
      stream: true,
      tools: [{ type: "function", name: "read_file", parameters: { required: ["path"] } }],
    };
  }
  return {
    model: "test-model",
    stream: true,
    tools: [{ functionDeclarations: [{ name: "read_file", parameters: { required: ["path"] } }] }],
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

function runEvents(ctx, events) {
  gateway.onRequest(requestFor(ctx.protocol), ctx);
  const out = [];
  for (const ev of events) {
    const r = gateway.onEvent(ev, ctx);
    if (r !== null && r !== undefined) out.push(r);
  }
  return out;
}

function hasEndFrame(protocol, events) {
  if (protocol === "chat") return events.some((ev) => (ev.choices || []).some((c) => c && c.finish_reason));
  if (protocol === "anthropic") return events.some((ev) => ev.type === "message_stop");
  if (protocol === "responses") {
    return events.some((ev) => ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.failed");
  }
  return events.some((ev) => (ev.candidates || []).some((c) => c && c.finishReason));
}

function hasSignal(protocol, events) {
  if (JSON.stringify(events).includes(MARKER)) return true;
  if (protocol === "chat") {
    return events.some((ev) => (ev.choices || []).some((c) => c && c.finish_reason && c.finish_reason !== "stop"));
  }
  if (protocol === "anthropic") {
    return events.some((ev) => ev.type === "message_delta" && ev.delta && ev.delta.stop_reason && ev.delta.stop_reason !== "end_turn" && ev.delta.stop_reason !== "stop_sequence");
  }
  if (protocol === "responses") {
    return events.some((ev) => ev.response && ev.response.status && ev.response.status !== "completed");
  }
  return events.some((ev) => (ev.candidates || []).some((c) => c && c.finishReason && c.finishReason !== "STOP"));
}

function truncateTextEvent(protocol) {
  const text = "visible text " + LEAK;
  if (protocol === "chat") return { choices: [{ index: 0, delta: { content: text } }] };
  if (protocol === "anthropic") {
    return { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
  }
  if (protocol === "responses") {
    return { type: "response.output_text.delta", output_index: 0, delta: text };
  }
  return { candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }] };
}

function incompleteToolEvents(protocol) {
  if (protocol === "chat") {
    return [{
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":' } }] },
        finish_reason: null,
      }],
    }];
  }
  if (protocol === "anthropic") {
    return [
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
    ];
  }
  if (protocol === "responses") {
    return [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", call_id: "call_1", output_index: 0, delta: '{"path":' },
    ];
  }
  return [{
    candidates: [{
      index: 0,
      content: { role: "model", parts: [{ functionCall: { name: "read_file", args: '{"path":' } }] },
    }],
  }];
}

function terminalEvents(protocol) {
  if (protocol === "chat") return [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];
  if (protocol === "anthropic") {
    return [
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    return [{ type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", output: [] } }];
  }
  return [{ candidates: [{ index: 0, content: { role: "model", parts: [] }, finishReason: "STOP" }] }];
}

function normalBadToolEvents(protocol) {
  const events = [
    ...incompleteToolEvents(protocol),
    ...terminalEvents(protocol),
  ];
  if (protocol === "anthropic") {
    return [
      incompleteToolEvents(protocol)[0],
      incompleteToolEvents(protocol)[1],
      { type: "content_block_stop", index: 1 },
      ...terminalEvents(protocol),
    ];
  }
  if (protocol === "responses") {
    return [
      incompleteToolEvents(protocol)[0],
      incompleteToolEvents(protocol)[1],
      { type: "response.function_call_arguments.done", item_id: "fc_1", call_id: "call_1", output_index: 0, arguments: '{"path":' },
      ...terminalEvents(protocol),
    ];
  }
  if (protocol === "gemini") {
    const call = incompleteToolEvents(protocol)[0];
    return [
      ...call.candidates.map((c) => ({ candidates: [{ ...c }] })),
      ...terminalEvents(protocol),
    ];
  }
  return events;
}

function truncatedCompletedToolEvents(protocol, name, args) {
  if (protocol === "chat") {
    return [
      {
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: args } }] },
          finish_reason: null,
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
    ];
  }
  if (protocol === "anthropic") {
    return [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    return [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: "" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", call_id: "call_1", output_index: 0, delta: args },
      { type: "response.function_call_arguments.done", item_id: "fc_1", call_id: "call_1", output_index: 0, arguments: args },
      {
        type: "response.incomplete",
        response: {
          id: "resp_1",
          object: "response",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [],
        },
      },
    ];
  }
  let parsed = args;
  try {
    parsed = JSON.parse(args);
  } catch {}
  return [{
    candidates: [{
      index: 0,
      content: { role: "model", parts: [{ functionCall: { name, args: parsed } }] },
      finishReason: "MAX_TOKENS",
    }],
  }];
}

function assertNoToolLogs(logs, label) {
  for (const line of logs) {
    assert.ok(!line.includes("code=tool_"), `${label} no tool log: ${line}`);
  }
}

test("same-event normal bad tool calls interrupt and emit no events for chat and gemini", () => {
  for (const finishReason of ["stop", "tool_calls"]) {
    const ctx = makeCtx("chat");
    const events = [{
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "read_file", arguments: '{"path":' },
          }],
        },
        finish_reason: finishReason,
      }],
    }];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(out.length, 0, `chat ${finishReason} emits no output events`);
    assert.ok(logs.some((l) => l.includes("code=tool_bad_json") && l.includes("status=interrupted")), `chat ${finishReason} logs tool_bad_json`);
  }
  const ctx = makeCtx("gemini");
  const events = [{
    candidates: [{
      index: 0,
      content: { role: "model", parts: [{ functionCall: { name: "read_file", args: '{"path":' } }] },
      finishReason: "STOP",
    }],
  }];
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(out.length, 0, "gemini STOP emits no output events");
  assert.ok(logs.some((l) => l.includes("code=tool_bad_json") && l.includes("status=interrupted")), "gemini STOP logs tool_bad_json");
});

test("truncated streams skip incomplete tool calls and pass truncation signal for all protocols", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = [truncateTextEvent(protocol), ...incompleteToolEvents(protocol), ...terminalEvents(protocol)];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assertNoToolLogs(logs, protocol);
    assert.ok(hasEndFrame(protocol, out), `${protocol} terminal frame passed`);
    assert.ok(hasSignal(protocol, out), `${protocol} terminal frame carries truncation signal`);
    assert.equal(hasSignal(protocol, out), true, `${protocol} not silent_stop`);
  }
});

test("normal streams still interrupt on bad tool calls for all protocols", () => {
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    const events = normalBadToolEvents(protocol);
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(hasEndFrame(protocol, out), false, `${protocol} end frame dropped`);
    assert.equal(logs.filter((l) => l.includes("code=tool_bad_json")).length, 1, `${protocol} one tool_bad_json log`);
    assert.ok(logs.some((l) => l.includes("status=interrupted") && l.includes("code=tool_bad_json")), `${protocol} interrupted log`);
  }
});

test("real truncation scenarios skip tool validation and pass terminal frames", () => {
  {
    const ctx = makeCtx("anthropic");
    const events = [
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "visible " } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null } },
      { type: "message_stop" },
    ];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(out.length, events.length, "anthropic all events pass");
    assertNoToolLogs(logs, "anthropic real truncation");
    assert.ok(out.some((ev) => ev.type === "message_delta" && ev.delta && ev.delta.stop_reason !== "end_turn" && ev.delta.stop_reason !== "stop_sequence"));
    assert.ok(out.some((ev) => ev.type === "message_stop"));
  }
  {
    const ctx = makeCtx("responses");
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", call_id: "call_1", output_index: 0, delta: '{"path":' },
      { type: "response.function_call_arguments.done", item_id: "fc_1", call_id: "call_1", output_index: 0, arguments: '{"path":' },
      {
        type: "response.incomplete",
        response: {
          id: "resp_1",
          object: "response",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":' }],
        },
      },
    ];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(out.length, events.length, "responses all events pass");
    assertNoToolLogs(logs, "responses real truncation");
    assert.ok(out.some((ev) => ev.type === "response.incomplete" && ev.response.status === "incomplete"));
  }
  {
    const ctx = makeCtx("chat");
    const events = [
      { choices: [{ index: 0, delta: { content: "visible " } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
    ];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(out.length, events.length, "chat all events pass");
    assertNoToolLogs(logs, "chat real truncation");
    assert.equal(out[out.length - 1].choices[0].finish_reason, "length");
  }
  const geminiVariants = [
    [{
      candidates: [{
        index: 0,
        content: { role: "model", parts: [{ functionCall: { name: "read_file", args: '{"path":' } }] },
        finishReason: "MAX_TOKENS",
      }],
    }],
    [
      { candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: { name: "read_file", args: '{"path":' } }] } }] },
      { candidates: [{ index: 0, content: { role: "model", parts: [] }, finishReason: "MAX_TOKENS" }] },
    ],
  ];
  for (let vi = 0; vi < geminiVariants.length; vi++) {
    const ctx = makeCtx("gemini");
    const events = geminiVariants[vi];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(out.length, events.length, `gemini variant ${vi} all events pass`);
    assertNoToolLogs(logs, `gemini real truncation ${vi}`);
    assert.ok(out.some((ev) => (ev.candidates || []).some((c) => c && c.finishReason === "MAX_TOKENS")));
  }
});

test("truncated streams skip parseable but invalid tool calls without interrupting or logging", () => {
  for (const protocol of PROTOCOLS) {
    for (const [label, name, args] of [
      ["unknown tool", "not_in_request", '{"path":"/x"}'],
      ["missing required", "read_file", '{"other":"/x"}'],
    ]) {
      const ctx = makeCtx(protocol);
      const events = truncatedCompletedToolEvents(protocol, name, args);
      const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
      assert.equal(out.length, events.length, `${protocol} ${label} all events pass`);
      assert.equal(hasEndFrame(protocol, out), true, `${protocol} ${label} terminal frame passes`);
      assertNoToolLogs(logs, `${protocol} ${label}`);
    }
  }
});

test("normal streams defer validation to terminal frames and pass done events through", () => {
  {
    const ctx = makeCtx("anthropic");
    const events = [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } },
      { type: "message_stop" },
    ];
    const { value, logs } = captureLogs(() => {
      gateway.onRequest(requestFor("anthropic"), ctx);
      return events.map((ev) => gateway.onEvent(ev, ctx));
    });
    assert.equal(value[0], events[0]);
    assert.equal(value[1], events[1]);
    assert.equal(value[2], events[2], "anthropic content_block_stop passes through");
    assert.equal(value[3], null, "anthropic interrupted at message_delta terminal frame");
    assert.equal(value[4], null);
    assert.ok(logs.some((l) => l.includes("code=tool_bad_json")));
  }
  {
    const ctx = makeCtx("responses");
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", call_id: "call_1", output_index: 0, delta: '{"path":' },
      { type: "response.function_call_arguments.done", item_id: "fc_1", call_id: "call_1", output_index: 0, arguments: '{"path":' },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":' } },
      { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", output: [] } },
    ];
    const { value, logs } = captureLogs(() => {
      gateway.onRequest(requestFor("responses"), ctx);
      return events.map((ev) => gateway.onEvent(ev, ctx));
    });
    assert.equal(value[0], events[0]);
    assert.equal(value[1], events[1]);
    assert.equal(value[2], events[2], "responses function_call_arguments.done passes through");
    assert.equal(value[3], events[3], "responses output_item.done passes through");
    assert.equal(value[4], null, "responses interrupted at response.completed terminal frame");
    assert.ok(logs.some((l) => l.includes("code=tool_bad_json")));
  }
  {
    const ctx = makeCtx("gemini");
    const events = [
      { candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: { name: "read_file", args: '{"path":' } }] } }] },
      { candidates: [{ index: 0, content: { role: "model", parts: [] }, finishReason: "STOP" }] },
    ];
    const { value, logs } = captureLogs(() => {
      gateway.onRequest(requestFor("gemini"), ctx);
      return events.map((ev) => gateway.onEvent(ev, ctx));
    });
    assert.equal(value[0], events[0], "gemini functionCall event passes through");
    assert.equal(value[1], null, "gemini interrupted at finishReason frame");
    assert.ok(logs.some((l) => l.includes("code=tool_bad_json")));
  }
});

test("chat delta.refusal counts as an answer and is cleaned", () => {
  const ctx = makeCtx("chat");
  const events = [
    { choices: [{ index: 0, delta: { refusal: "I cannot help with that." } }] },
    ...terminalEvents("chat"),
  ];
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(logs.length, 0);
  assert.equal(out[out.length - 1].choices[0].finish_reason, "stop");

  const leakCtx = makeCtx("chat");
  const leakEvents = [
    { choices: [{ index: 0, delta: { refusal: "safe " + LEAK + " LEAK_AFTER" } }] },
    ...terminalEvents("chat"),
  ];
  const leaked = captureLogs(() => runEvents(leakCtx, leakEvents));
  assert.ok(!JSON.stringify(leaked.value).includes(MARK), "refusal leak removed");
  assert.ok(hasSignal("chat", leaked.value), "refusal leak marks truncation");
  assert.ok(leaked.logs.some((l) => l.includes("code=dsml_leak")));
  assertNoToolLogs(leaked.logs, "chat refusal leak");
});

test("chat array delta.content counts as an answer and text parts are cleaned", () => {
  const ctx = makeCtx("chat");
  const events = [
    { choices: [{ index: 0, delta: { content: [{ type: "text", text: "Hel" }, { type: "text", text: "lo" }] } }] },
    ...terminalEvents("chat"),
  ];
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(logs.length, 0);
  assert.equal(out[out.length - 1].choices[0].finish_reason, "stop");
  assert.ok(out[0].choices[0].delta.content.some((p) => p.text === "Hel"));

  const nonTextCtx = makeCtx("chat");
  const nonTextEvents = [
    { choices: [{ index: 0, delta: { content: [{ type: "image_url", image_url: { url: "https://example.test/x.png" } }] } }] },
    ...terminalEvents("chat"),
  ];
  const nonText = captureLogs(() => runEvents(nonTextCtx, nonTextEvents));
  assert.equal(nonText.logs.length, 0);
  assert.equal(nonText.value[nonText.value.length - 1].choices[0].finish_reason, "stop");

  const leakCtx = makeCtx("chat");
  const leakEvents = [
    { choices: [{ index: 0, delta: { content: [{ type: "text", text: "safe " + LEAK + " LEAK_AFTER" }] } }] },
    ...terminalEvents("chat"),
  ];
  const leaked = captureLogs(() => runEvents(leakCtx, leakEvents));
  assert.ok(!JSON.stringify(leaked.value).includes(MARK), "array part leak removed");
  assert.ok(hasSignal("chat", leaked.value), "array part leak marks truncation");
  assert.ok(leaked.logs.some((l) => l.includes("code=dsml_leak")));
  assertNoToolLogs(leaked.logs, "chat array leak");
});

test("anthropic content_block_start text counts as an answer and is cleaned", () => {
  const ctx = makeCtx("anthropic");
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "Hello there" } },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
    { type: "message_stop" },
  ];
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(logs.length, 0);
  assert.ok(out.some((ev) => ev.type === "message_delta" && ev.delta.stop_reason === "end_turn"));

  const leakCtx = makeCtx("anthropic");
  const leakEvents = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "safe " + LEAK + " LEAK_AFTER" } },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
    { type: "message_stop" },
  ];
  const leaked = captureLogs(() => runEvents(leakCtx, leakEvents));
  assert.ok(!JSON.stringify(leaked.value).includes(MARK), "start-block leak removed");
  assert.ok(hasSignal("anthropic", leaked.value), "start-block leak marks truncation");
  assert.ok(leaked.logs.some((l) => l.includes("code=dsml_leak")));
  assertNoToolLogs(leaked.logs, "anthropic start-block leak");
});

test("gemini inlineData parts count as an answer", () => {
  for (const field of ["inlineData", "inline_data"]) {
    const ctx = makeCtx("gemini");
    const events = [
      { candidates: [{ index: 0, content: { role: "model", parts: [{ [field]: { mimeType: "image/png", data: "YWJj" } }] } }] },
      ...terminalEvents("gemini"),
    ];
    const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
    assert.equal(logs.length, 0, field);
    assert.equal(out[out.length - 1].candidates[0].finishReason, "STOP", field);
  }
});

test("responses refusal delta counts as an answer and is cleaned", () => {
  const ctx = makeCtx("responses");
  const events = [
    { type: "response.refusal.delta", output_index: 0, delta: "I cannot help with that." },
    ...terminalEvents("responses"),
  ];
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(logs.length, 0);
  assert.ok(out.some((ev) => ev.type === "response.completed" && ev.response.status === "completed"));

  const leakCtx = makeCtx("responses");
  const leakEvents = [
    { type: "response.refusal.delta", output_index: 0, delta: "safe " + LEAK + " LEAK_AFTER" },
    ...terminalEvents("responses"),
  ];
  const leaked = captureLogs(() => runEvents(leakCtx, leakEvents));
  assert.ok(!JSON.stringify(leaked.value).includes(MARK), "refusal delta leak removed");
  assert.ok(hasSignal("responses", leaked.value), "refusal delta leak marks truncation");
  assert.ok(leaked.logs.some((l) => l.includes("code=dsml_leak")));
  assertNoToolLogs(leaked.logs, "responses refusal delta leak");
});
