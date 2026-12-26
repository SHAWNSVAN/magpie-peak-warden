import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

function makeCtx(overrides = {}) {
  return {
    protocol: "responses",
    stream: true,
    model: "group/coordinator",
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

function namespaceTools() {
  return [
    { type: "function", name: "exec_command", parameters: { type: "object", properties: {} } },
    {
      type: "namespace",
      name: "mcp__context_mode",
      description: "Tools in the mcp__context_mode namespace.",
      tools: [
        {
          type: "function",
          name: "ctx_resume",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          type: "function",
          name: "ctx_search",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      ],
    },
    {
      type: "namespace",
      name: "goals",
      tools: [
        {
          type: "function",
          name: "update_goal",
          parameters: {
            type: "object",
            properties: { goal_id: { type: "string" } },
            required: ["goal_id"],
          },
        },
      ],
    },
  ];
}

function requestWith(tools, extra = {}) {
  return { model: "group/coordinator", stream: true, tools, ...extra };
}

function functionCallEvents(name, namespace, args) {
  return [
    { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: "call_1", name, namespace, arguments: "" },
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: "fc_1",
      delta: args,
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "fc_1",
      arguments: args,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: "call_1", name, namespace, arguments: args },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name, namespace, arguments: args }],
      },
    },
  ];
}

function runEvents(ctx, events) {
  const out = [];
  for (const e of events) {
    const v = gateway.onEvent(e, ctx);
    out.push(v);
    if (v === null) break;
  }
  return out;
}

test("namespaced function_call passes when its namespace tool is declared", () => {
  const ctx = makeCtx();
  gateway.onRequest(requestWith(namespaceTools()), ctx);
  const events = functionCallEvents("ctx_resume", "mcp__context_mode", "{}");
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(out.length, events.length);
  assert.ok(out.every((v) => v !== null));
  assert.ok(!logs.some((l) => l.includes("code=tool_")));
});

test("namespaced tool validation catches unknown name, wrong namespace, and missing required", () => {
  const cases = [
    { name: "not_a_tool", namespace: "mcp__context_mode", args: "{}", code: "tool_unknown" },
    { name: "ctx_search", namespace: "other_ns", args: '{"query":"x"}', code: "tool_unknown" },
    { name: "ctx_search", namespace: "", args: '{"query":"x"}', code: "tool_unknown" },
    { name: "goals", namespace: "", args: "{}", code: "tool_unknown" },
    { name: "ctx_search", namespace: "mcp__context_mode", args: "{}", code: "tool_missing_required" },
    { name: "update_goal", namespace: "goals", args: "{}", code: "tool_missing_required" },
  ];
  for (const c of cases) {
    const ctx = makeCtx();
    gateway.onRequest(requestWith(namespaceTools()), ctx);
    const { value: out, logs } = captureLogs(() =>
      runEvents(ctx, functionCallEvents(c.name, c.namespace, c.args)),
    );
    assert.equal(out.at(-1), null, `${c.name} ${c.namespace} interrupted`);
    assert.ok(
      logs.some((l) => l.includes(`code=${c.code}`)),
      `${c.name} ${c.namespace} logs ${c.code}: ${logs.join("\n")}`,
    );
  }
});

test("required fields of namespaced tools are validated", () => {
  const ctx = makeCtx();
  gateway.onRequest(requestWith(namespaceTools()), ctx);
  const { value: out, logs } = captureLogs(() =>
    runEvents(ctx, functionCallEvents("ctx_search", "mcp__context_mode", '{"query":"abc"}')),
  );
  assert.equal(out.length, 6);
  assert.ok(!logs.some((l) => l.includes("code=tool_")));
});

test("tool definitions in additional_tools and tool_search_output are recognized", () => {
  for (const inputType of ["additional_tools", "tool_search_output"]) {
    const ctx = makeCtx();
    gateway.onRequest(
      {
        model: "group/coordinator",
        stream: true,
        input: [
          {
            type: inputType,
            id: "at_1",
            role: "developer",
            tools: namespaceTools(),
          },
        ],
      },
      ctx,
    );
    const { value: out, logs } = captureLogs(() =>
      runEvents(ctx, functionCallEvents("ctx_resume", "mcp__context_mode", "{}")),
    );
    assert.equal(out.length, 6, inputType);
    assert.ok(out.every((v) => v !== null), inputType);
    assert.ok(!logs.some((l) => l.includes("code=tool_")), inputType);
  }
});

test("tool_search_call output item does not interrupt the following namespaced call", () => {
  const ctx = makeCtx();
  gateway.onRequest(
    {
      model: "group/coordinator",
      stream: true,
      input: [
        {
          type: "tool_search_output",
          call_id: "call_search",
          tools: [
            {
              type: "namespace",
              name: "mcp__context_mode",
              tools: [
                {
                  type: "function",
                  name: "ctx_resume",
                  parameters: { type: "object", properties: {} },
                },
              ],
            },
          ],
        },
      ],
    },
    ctx,
  );
  const events = [
    { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "tool_search_call", id: "tsc_1", call_id: "call_ts", arguments: { query: "ctx_resume" } },
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "tool_search_call", id: "tsc_1", call_id: "call_ts", arguments: { query: "ctx_resume" } },
    },
    ...functionCallEvents("ctx_resume", "mcp__context_mode", "{}").slice(1),
  ];
  const { value: out, logs } = captureLogs(() => runEvents(ctx, events));
  assert.equal(out.length, events.length);
  assert.ok(out.every((v) => v !== null));
  assert.ok(!logs.some((l) => l.includes("code=tool_")));
});

test("nonstream response guard validates namespaced tool calls", () => {
  const okCtx = makeCtx({ stream: false });
  gateway.onRequest(requestWith(namespaceTools()), okCtx);
  const okBody = {
    id: "resp_1",
    status: "completed",
    output: [
      {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "ctx_search",
        namespace: "mcp__context_mode",
        arguments: '{"query":"x"}',
      },
    ],
  };
  const ok = captureLogs(() => gateway.onResponse(okBody, okCtx));
  assert.equal(ok.value, okBody);
  assert.ok(!ok.logs.some((l) => l.includes("code=tool_")));

  const badCtx = makeCtx({ stream: false });
  gateway.onRequest(requestWith(namespaceTools()), badCtx);
  const badBody = {
    id: "resp_1",
    status: "completed",
    output: [
      {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "ctx_search",
        namespace: "wrong",
        arguments: '{"query":"x"}',
      },
    ],
  };
  const bad = captureLogs(() => gateway.onResponse(badBody, badCtx));
  assert.equal(bad.value, badBody);
  assert.ok(bad.logs.some((l) => l.includes("code=tool_unknown")));
});
