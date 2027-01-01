import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

const LEAK_TAG = "D" + "S" + "M" + "L";
const LEAK = "<|" + LEAK_TAG + "|>";
const LEAK_TAIL = " LEAK_AFTER_SECRET";
const PREFIX = "Hello ";
const TEXT_WITH_LEAK = PREFIX + LEAK + LEAK_TAIL;
const MARKER = "[magpie-peak-warden: truncated]";
const SANITIZED_TEXT = PREFIX + MARKER;

function makeCtx() {
  return {
    protocol: "responses",
    stream: true,
    model: "test-model",
    provider: "test-provider",
    account: "test-account",
    options: {},
    state: {},
  };
}

function deltaEvent(text) {
  return {
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta: text,
  };
}

function messageItem(text) {
  return {
    type: "message",
    id: "msg_1",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

function doneEvent(item, outputIndex) {
  return { type: "response.output_item.done", output_index: outputIndex, item };
}

function completedEvent(output) {
  return {
    type: "response.completed",
    response: {
      id: "resp_1",
      object: "response",
      status: "completed",
      output,
    },
  };
}

function run(ctx, events) {
  gateway.onRequest({ model: ctx.model, stream: true }, ctx);
  const out = [];
  for (const ev of events) {
    const r = gateway.onEvent(ev, ctx);
    if (r !== null && r !== undefined) out.push(r);
  }
  return out;
}

const FUNCTION_CALL = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "lookup",
  namespace: "weather",
  arguments: '{"city":"Paris"}',
};

test("truncated end snapshot keeps function_call item and truncates leaked message text", () => {
  const ctx = makeCtx();
  const events = [
    deltaEvent(TEXT_WITH_LEAK),
    doneEvent(FUNCTION_CALL, 1),
    completedEvent([messageItem(TEXT_WITH_LEAK), FUNCTION_CALL]),
  ];
  const out = run(ctx, events);
  const end = out[out.length - 1];

  assert.equal(end.type, "response.completed");
  assert.equal(end.response.status, "incomplete");
  assert.ok(end.response.incomplete_details, "incomplete_details present");

  const output = end.response.output;
  const kept = output.find((it) => it.type === "function_call");
  assert.deepEqual(kept, FUNCTION_CALL, "function_call item fields unchanged");

  const msg = output.find((it) => it.type === "message");
  assert.equal(msg.content[0].text, SANITIZED_TEXT);
  assert.ok(msg.content[0].text.endsWith(MARKER), "truncation marker present");

  const json = JSON.stringify(end);
  assert.ok(!json.includes(LEAK_TAG), "no leak marker in end snapshot");
  assert.ok(!json.includes("LEAK_AFTER_SECRET"), "no leaked tail in end snapshot");
});

test("truncated end snapshot preserves custom_tool_call and mcp_call items", () => {
  const variants = [
    {
      type: "custom_tool_call",
      id: "ctc_1",
      call_id: "call_2",
      name: "apply_patch",
      input: "*** Begin Patch",
    },
    {
      type: "mcp_call",
      id: "mcp_1",
      call_id: "call_3",
      name: "remote_tool",
      namespace: "srv",
      server_label: "srv",
      arguments: '{"q":"x"}',
    },
  ];

  for (const item of variants) {
    const ctx = makeCtx();
    const out = run(ctx, [
      deltaEvent(TEXT_WITH_LEAK),
      doneEvent(item, 1),
      completedEvent([messageItem(TEXT_WITH_LEAK), item]),
    ]);
    const end = out[out.length - 1];

    assert.equal(end.response.status, "incomplete", `${item.type} status incomplete`);
    const output = end.response.output;
    const kept = output.find((it) => it.type === item.type);
    assert.deepEqual(kept, item, `${item.type} item fields unchanged`);

    const msg = output.find((it) => it.type === "message");
    assert.equal(msg.content[0].text, SANITIZED_TEXT, `${item.type} message truncated`);
    assert.ok(!JSON.stringify(end).includes(LEAK_TAG), `${item.type} no leak marker`);
    assert.ok(!JSON.stringify(end).includes("LEAK_AFTER_SECRET"), `${item.type} no leaked tail`);
  }
});

test("truncated stream still emits response.output_item.done for tool call", () => {
  const ctx = makeCtx();
  const done = doneEvent(FUNCTION_CALL, 1);
  const out = run(ctx, [
    deltaEvent(TEXT_WITH_LEAK),
    done,
    completedEvent([messageItem(TEXT_WITH_LEAK), FUNCTION_CALL]),
  ]);

  const got = out.find(
    (ev) => ev.type === "response.output_item.done" && ev.item && ev.item.type === "function_call",
  );
  assert.ok(got, "output_item.done for function_call passed through");
  assert.deepEqual(got.item, FUNCTION_CALL, "tool call item unchanged in done event");
});

test("truncated stream rebuilds text in message output_item.done event", () => {
  const ctx = makeCtx();
  const item = messageItem(TEXT_WITH_LEAK);
  const out = run(ctx, [
    deltaEvent(TEXT_WITH_LEAK),
    doneEvent(item, 0),
    completedEvent([item]),
  ]);

  const got = out.find(
    (ev) => ev.type === "response.output_item.done" && ev.item && ev.item.type === "message",
  );
  assert.ok(got, "output_item.done for message emitted");
  assert.equal(got.item.content[0].text, SANITIZED_TEXT);
  assert.ok(got.item.content[0].text.endsWith(MARKER), "marker present in done event");
  assert.ok(!JSON.stringify(got).includes(LEAK_TAG), "no leak marker in done event");
  assert.ok(!JSON.stringify(got).includes("LEAK_AFTER_SECRET"), "no leaked tail in done event");
});

test("truncated end snapshot rebuilds reasoning summary_text", () => {
  const reasoning = {
    type: "reasoning",
    id: "rs_1",
    summary: [{ type: "summary_text", text: "Think " + LEAK + LEAK_TAIL }],
  };
  const ctx = makeCtx();
  const out = run(ctx, [
    deltaEvent(TEXT_WITH_LEAK),
    completedEvent([messageItem(TEXT_WITH_LEAK), reasoning]),
  ]);
  const end = out[out.length - 1];
  const kept = end.response.output.find((it) => it.type === "reasoning");

  assert.equal(kept.summary[0].text, "Think " + MARKER);
  assert.ok(!JSON.stringify(end).includes(LEAK_TAG), "no leak marker in reasoning snapshot");
  assert.ok(!JSON.stringify(end).includes("LEAK_AFTER_SECRET"), "no leaked tail in reasoning snapshot");
});

test("clean responses stream end snapshot and events stay unchanged", () => {
  const text = "Hello, clean world";
  const ctx = makeCtx();
  const events = [
    deltaEvent(text),
    doneEvent(FUNCTION_CALL, 1),
    completedEvent([messageItem(text), FUNCTION_CALL]),
  ];
  const out = run(ctx, events);

  assert.equal(out.length, events.length);
  for (let i = 0; i < events.length; i++) {
    assert.deepEqual(out[i], events[i], `clean event ${i} unchanged`);
  }
  assert.equal(out[out.length - 1].response.status, "completed");
  assert.ok(!JSON.stringify(out).includes(MARKER), "no marker on clean stream");
});
