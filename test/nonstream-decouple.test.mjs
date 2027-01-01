import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const PROTOCOLS = ["chat", "anthropic", "responses", "gemini"];
const LEAK_TAG = "D" + "S" + "M" + "L";
const LEAK_MARKER = "<|" + LEAK_TAG + "|>";
const LEAK_TEXT = "Hello " + LEAK_MARKER + "tool_calls LEAK_AFTER_SECRET";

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

function bodyFor(protocol, text, opts = {}) {
  const finish = opts.finish;
  if (protocol === "chat") {
    const msg = { role: "assistant", content: text };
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
    const content = [{ type: "text", text }];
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
    const output = [
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ];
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
  const parts = [{ text }];
  if (opts.toolCalls) parts.push(...opts.toolCalls.gemini);
  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: finish !== undefined ? finish : "STOP",
        index: 0,
      },
    ],
    modelVersion: "test-model",
    usageMetadata: {},
  };
}

function joinedText(protocol, body) {
  let out = "";
  if (protocol === "chat") {
    for (const c of body.choices || []) {
      const m = c && c.message;
      if (m && typeof m.content === "string") out += m.content;
    }
  } else if (protocol === "anthropic") {
    for (const b of body.content || []) {
      if (b && b.type === "text" && typeof b.text === "string") out += b.text;
    }
  } else if (protocol === "responses") {
    for (const item of body.output || []) {
      if (item && item.type === "message" && Array.isArray(item.content)) {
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

function finishOf(protocol, body) {
  if (protocol === "chat") return body.choices && body.choices[0] && body.choices[0].finish_reason;
  if (protocol === "anthropic") return body.stop_reason;
  if (protocol === "responses") return body.status;
  return body.candidates && body.candidates[0] && body.candidates[0].finishReason;
}

function toolDefRequest(protocol) {
  const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
  if (protocol === "chat") {
    return {
      model: "test-model",
      stream: false,
      tools: [{ type: "function", function: { name: "knownTool", parameters: schema } }],
    };
  }
  if (protocol === "anthropic") {
    return { model: "test-model", stream: false, tools: [{ name: "knownTool", input_schema: schema }] };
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
    return { chat: [{ id: "call_1", type: "function", function: { name, arguments: argString } }] };
  }
  if (protocol === "anthropic") {
    return {
      anthropic: [{ type: "tool_use", id: "toolu_1", name, input: rawArgs !== undefined ? rawArgs : args }],
    };
  }
  if (protocol === "responses") {
    return {
      responses: [{ type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: argString }],
    };
  }
  return { gemini: [{ functionCall: { name, args: rawArgs !== undefined ? rawArgs : args } }] };
}

function sumCode(logs) {
  return logs.map((line) => {
    const m = /code=([^\s]+)/.exec(line);
    return m ? m[1] : line;
  });
}

test("leak is cleaned even when an unfixable tool diagnostic is present", () => {
  const expectedFinish = {
    chat: "tool_calls",
    anthropic: "tool_use",
    responses: "incomplete",
    gemini: "MAX_TOKENS",
  };
  const toolDiagnostic = { chat: "tool_unknown", anthropic: "tool_bad_json", responses: "tool_unknown", gemini: "tool_bad_json" };
  for (const protocol of PROTOCOLS) {
    const ctx = makeCtx(protocol);
    gateway.onRequest(toolDefRequest(protocol), ctx);
    const toolCalls =
      toolDiagnostic[protocol] === "tool_unknown"
        ? toolCallsFor(protocol, { name: "unknownTool" })
        : toolCallsFor(protocol, { rawArgs: '{"path": SECRET_BAD_JSON' });
    const body = bodyFor(protocol, LEAK_TEXT, { toolCalls });
    const before = JSON.stringify(body);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));

    assert.notEqual(out, body, `${protocol} response rewritten`);
    assert.equal(JSON.stringify(body), before, `${protocol} input unchanged`);
    assert.ok(!JSON.stringify(out).includes(LEAK_TAG), `${protocol} leak removed`);
    assert.ok(!JSON.stringify(out).includes("LEAK_AFTER_SECRET"), `${protocol} text after leak removed`);
    assert.equal(joinedText(protocol, out), "Hello ", `${protocol} kept prefix only`);
    assert.equal(finishOf(protocol, out), expectedFinish[protocol], `${protocol} finish per C3`);
    const codes = sumCode(logs);
    assert.ok(codes.includes(toolDiagnostic[protocol]), `${protocol} tool diagnostic logged: ${codes}`);
    assert.ok(codes.includes("nonstream_dsml_leak"), `${protocol} leak logged: ${codes}`);
  }
});

test("known legal termination values log no bad_finish or silent_stop and pass through unchanged", () => {
  const legal = {
    chat: ["content_filter"],
    anthropic: ["refusal", "pause_turn", "model_context_window_exceeded"],
    responses: ["cancelled"],
    gemini: ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "SPII", "BLOCKLIST", "LANGUAGE"],
  };
  for (const protocol of PROTOCOLS) {
    for (const finish of legal[protocol]) {
      const body = bodyFor(protocol, "x", { finish });
      const before = JSON.stringify(body);
      const ctx = makeCtx(protocol);
      const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));

      assert.equal(out, body, `${protocol} ${finish} same body`);
      assert.equal(JSON.stringify(body), before, `${protocol} ${finish} unchanged`);
      assert.equal(logs.length, 0, `${protocol} ${finish} logs nothing: ${logs.join(" | ")}`);
      assert.equal(finishOf(protocol, out), finish, `${protocol} ${finish} preserved`);
    }
  }
});

test("legal termination signal is preserved when leak cleanup truncates", () => {
  const legalFinish = { chat: "content_filter", anthropic: "refusal", responses: "cancelled", gemini: "SAFETY" };
  for (const protocol of PROTOCOLS) {
    const finish = legalFinish[protocol];
    const body = bodyFor(protocol, LEAK_TEXT, { finish });
    const before = JSON.stringify(body);
    const ctx = makeCtx(protocol);
    const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));

    assert.notEqual(out, body, `${protocol} rewritten`);
    assert.equal(JSON.stringify(body), before, `${protocol} input unchanged`);
    assert.ok(!JSON.stringify(out).includes(LEAK_TAG), `${protocol} leak removed`);
    assert.equal(joinedText(protocol, out), "Hello ", `${protocol} truncated at leak`);
    assert.equal(finishOf(protocol, out), finish, `${protocol} legal finish preserved`);
    const codes = sumCode(logs);
    assert.ok(codes.includes("nonstream_dsml_leak"), `${protocol} leak logged`);
    assert.ok(!codes.includes("bad_finish"), `${protocol} no bad_finish`);
    assert.ok(!codes.includes("silent_stop"), `${protocol} no silent_stop`);
  }
});

test("unknown chat finish_reason is still bad_finish", () => {
  const body = bodyFor("chat", "x", { finish: "mystery_finish" });
  const before = JSON.stringify(body);
  const ctx = makeCtx("chat");
  const { value: out, logs } = captureLogs(() => gateway.onResponse(body, ctx));

  assert.equal(out, body, "unchanged");
  assert.equal(JSON.stringify(body), before, "input unchanged");
  assert.equal(logs.length, 1, `one log: ${logs.join(" | ")}`);
  assert.ok(logs[0].includes("code=bad_finish"), `bad_finish logged: ${logs[0]}`);
});
