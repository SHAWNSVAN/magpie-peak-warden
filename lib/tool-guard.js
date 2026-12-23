// Streaming tool-call structural validation. Pure standard JS only
// (moejs compatible): no Node APIs, timers, fetch, or dependencies.
//
// Tool definitions from the request are stored read-only in
// ctx.state["peak-warden-tool-defs"] as { [name]: { required: string[] } }.
// Stream fragments are accumulated per call; only completed calls are checked.
// A bad call interrupts the stream (all later events are dropped, including
// finish/stop/end frames). Arguments are never repaired or rewritten.

export const TOOL_DEFS_KEY = "peak-warden-tool-defs";
export const TOOL_STATE_KEY = "peak-warden-tool-state";

function requiredList(schema) {
  const out = [];
  if (!schema || typeof schema !== "object" || !Array.isArray(schema.required)) return out;
  for (let i = 0; i < schema.required.length; i++) {
    const k = schema.required[i];
    if (typeof k === "string" && out.indexOf(k) === -1) out.push(k);
  }
  return out;
}

function pickSchema(obj) {
  if (!obj || typeof obj !== "object") return null;
  const keys = ["parameters", "input_schema", "parametersJsonSchema", "parameters_json_schema"];
  for (let i = 0; i < keys.length; i++) {
    const s = obj[keys[i]];
    if (s && typeof s === "object") return s;
  }
  return null;
}

function addDef(defs, name, schema) {
  if (typeof name !== "string" || name === "") return;
  defs[name] = { required: requiredList(schema) };
}

export function extractToolDefs(body, protocol) {
  const defs = {};
  if (!body || typeof body !== "object") return defs;
  const tools = Array.isArray(body.tools) ? body.tools : [];

  if (protocol === "chat") {
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (!t || typeof t !== "object") continue;
      if (t.function && typeof t.function === "object") {
        addDef(defs, t.function.name, pickSchema(t.function));
      } else if (typeof t.name === "string") {
        addDef(defs, t.name, pickSchema(t));
      }
    }
    if (Array.isArray(body.functions)) {
      for (let i = 0; i < body.functions.length; i++) {
        const f = body.functions[i];
        if (f && typeof f === "object") addDef(defs, f.name, pickSchema(f));
      }
    }
    return defs;
  }

  if (protocol === "anthropic") {
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (t && typeof t === "object" && typeof t.name === "string") addDef(defs, t.name, pickSchema(t));
    }
    return defs;
  }

  if (protocol === "responses") {
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (!t || typeof t !== "object") continue;
      if (t.function && typeof t.function === "object") {
        addDef(defs, t.function.name, pickSchema(t.function));
      } else if (typeof t.name === "string") {
        addDef(defs, t.name, pickSchema(t));
      }
    }
    return defs;
  }

  if (protocol === "gemini" || protocol === "google") {
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (!t || typeof t !== "object") continue;
      const decls = Array.isArray(t.functionDeclarations)
        ? t.functionDeclarations
        : Array.isArray(t.function_declarations)
          ? t.function_declarations
          : null;
      if (decls) {
        for (let j = 0; j < decls.length; j++) {
          const d = decls[j];
          if (d && typeof d === "object" && typeof d.name === "string") addDef(defs, d.name, pickSchema(d));
        }
      } else if (typeof t.name === "string") {
        addDef(defs, t.name, pickSchema(t));
      }
    }
    return defs;
  }

  return defs;
}

export function createToolState() {
  return { interrupted: false, calls: {}, seq: 0 };
}

export function ensureToolState(ctx) {
  if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
  let gs = ctx.state[TOOL_STATE_KEY];
  if (!gs || typeof gs !== "object") {
    gs = createToolState();
    ctx.state[TOOL_STATE_KEY] = gs;
  }
  if (!gs.calls || typeof gs.calls !== "object") gs.calls = {};
  if (typeof gs.interrupted !== "boolean") gs.interrupted = false;
  if (typeof gs.seq !== "number") gs.seq = 0;
  return gs;
}

function hasDefs(defs) {
  if (!defs || typeof defs !== "object") return false;
  for (const k in defs) if (Object.prototype.hasOwnProperty.call(defs, k)) return true;
  return false;
}

function validateCall(call, defs) {
  let args = call.argsObject;
  if (!call.objectArgs) {
    const raw = typeof call.args === "string" ? call.args : "";
    if (raw.trim() === "") {
      args = {};
    } else {
      try {
        args = JSON.parse(raw);
      } catch (e) {
        return "tool_bad_json";
      }
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return "tool_bad_json";

  const name = call.name;
  if (hasDefs(defs) && (typeof name !== "string" || name === "" || !Object.prototype.hasOwnProperty.call(defs, name))) {
    return "tool_unknown";
  }
  if (typeof name === "string" && name !== "" && Object.prototype.hasOwnProperty.call(defs, name)) {
    const def = defs[name];
    const required = def && Array.isArray(def.required) ? def.required : [];
    for (let i = 0; i < required.length; i++) {
      const k = required[i];
      if (!Object.prototype.hasOwnProperty.call(args, k) || args[k] === undefined || args[k] === null) {
        return "tool_missing_required";
      }
    }
  }
  return null;
}

function checkCall(call, defs, ctx, gs, log) {
  if (!call || call.validated) return false;
  call.validated = true;
  const code = validateCall(call, defs);
  if (!code) return false;
  if (!call.badLogged) {
    call.badLogged = true;
    log(ctx, gs, code);
  }
  return true;
}

function mergeName(current, fragment) {
  if (typeof fragment !== "string" || fragment === "") return current;
  if (!current) return fragment;
  if (fragment === current) return current;
  if (fragment.indexOf(current) === 0) return fragment;
  return current + fragment;
}

function handleChat(event, ctx, gs, defs, log) {
  if (!Array.isArray(event.choices)) return false;
  let bad = false;
  for (let i = 0; i < event.choices.length; i++) {
    const c = event.choices[i];
    if (!c || typeof c !== "object") continue;
    const choiceKey = typeof c.index === "number" ? String(c.index) : "0";
    const delta = c.delta && typeof c.delta === "object" ? c.delta : null;
    if (delta) {
      if (Array.isArray(delta.tool_calls)) {
        for (let j = 0; j < delta.tool_calls.length; j++) {
          const tc = delta.tool_calls[j];
          if (!tc || typeof tc !== "object") continue;
          const toolKey = typeof tc.index === "number" ? String(tc.index) : String(j);
          const key = "chat|" + choiceKey + "|" + toolKey;
          let call = gs.calls[key];
          if (!call) {
            call = gs.calls[key] = {
              proto: "chat",
              choiceKey: choiceKey,
              name: "",
              args: "",
              validated: false,
              badLogged: false,
            };
          }
          const fn = tc.function && typeof tc.function === "object" ? tc.function : null;
          if (fn) {
            if (typeof fn.name === "string" && fn.name !== "") call.name = mergeName(call.name, fn.name);
            if (typeof fn.arguments === "string") call.args += fn.arguments;
          }
        }
      }
      if (delta.function_call && typeof delta.function_call === "object") {
        const key = "chat|" + choiceKey + "|fc";
        let call = gs.calls[key];
        if (!call) {
          call = gs.calls[key] = {
            proto: "chat",
            choiceKey: choiceKey,
            name: "",
            args: "",
            validated: false,
            badLogged: false,
          };
        }
        if (typeof delta.function_call.name === "string" && delta.function_call.name !== "") {
          call.name = mergeName(call.name, delta.function_call.name);
        }
        if (typeof delta.function_call.arguments === "string") call.args += delta.function_call.arguments;
      }
    }
    const isFinish = c.finish_reason !== undefined && c.finish_reason !== null && c.finish_reason !== "";
    if (isFinish) {
      for (const key in gs.calls) {
        const call = gs.calls[key];
        if (call.proto !== "chat" || call.choiceKey !== choiceKey || call.validated) continue;
        if (checkCall(call, defs, ctx, gs, log)) bad = true;
      }
    }
  }
  return bad;
}

function isAnthropicToolBlock(type) {
  return type === "tool_use" || type === "server_tool_use" || type === "mcp_tool_use";
}

function handleAnthropic(event, ctx, gs, defs, log) {
  const type = event.type;
  const idx = typeof event.index === "number" ? event.index : 0;
  if (type === "content_block_start") {
    const cb = event.content_block;
    if (cb && typeof cb === "object" && isAnthropicToolBlock(cb.type)) {
      const key = "anth|" + idx;
      let call = gs.calls[key];
      if (!call) {
        call = gs.calls[key] = {
          proto: "anthropic",
          name: "",
          args: "",
          validated: false,
          badLogged: false,
        };
      }
      if (typeof cb.name === "string" && cb.name !== "") call.name = cb.name;
    }
    return false;
  }
  if (type === "content_block_delta") {
    const d = event.delta;
    if (d && typeof d === "object" && d.type === "input_json_delta") {
      const key = "anth|" + idx;
      let call = gs.calls[key];
      if (!call) {
        call = gs.calls[key] = {
          proto: "anthropic",
          name: "",
          args: "",
          validated: false,
          badLogged: false,
        };
      }
      if (typeof d.partial_json === "string") call.args += d.partial_json;
    }
    return false;
  }
  if (type === "content_block_stop") {
    const call = gs.calls["anth|" + idx];
    if (!call || call.validated) return false;
    return checkCall(call, defs, ctx, gs, log);
  }
  if (type === "message_delta" || type === "message_stop") {
    let bad = false;
    for (const key in gs.calls) {
      const call = gs.calls[key];
      if (call.proto !== "anthropic" || call.validated) continue;
      if (checkCall(call, defs, ctx, gs, log)) bad = true;
    }
    return bad;
  }
  return false;
}

function findRespCall(gs, id, callId, outIndex) {
  for (const key in gs.calls) {
    const c = gs.calls[key];
    if (c.proto !== "responses") continue;
    if (typeof id === "string" && id !== "" && (c.id === id || c.callId === id)) return c;
    if (typeof callId === "string" && callId !== "" && (c.id === callId || c.callId === callId)) return c;
  }
  if (typeof outIndex === "number") {
    for (const key in gs.calls) {
      const c = gs.calls[key];
      if (c.proto === "responses" && c.outIndex === outIndex) return c;
    }
  }
  if ((typeof id !== "string" || id === "") && (typeof callId !== "string" || callId === "") && typeof outIndex !== "number") {
    let only = null;
    for (const key in gs.calls) {
      const c = gs.calls[key];
      if (c.proto !== "responses") continue;
      if (only) return null;
      only = c;
    }
    return only;
  }
  return null;
}

function getRespCall(gs, id, callId, outIndex) {
  let call = findRespCall(gs, id, callId, outIndex);
  if (!call) {
    let key;
    if (typeof id === "string" && id !== "") key = "resp|id:" + id;
    else if (typeof callId === "string" && callId !== "") key = "resp|call:" + callId;
    else if (typeof outIndex === "number") key = "resp|idx:" + outIndex;
    else key = "resp|n:" + gs.seq++;
    if (gs.calls[key]) key = "resp|n:" + gs.seq++;
    call = gs.calls[key] = {
      proto: "responses",
      id: typeof id === "string" ? id : "",
      callId: typeof callId === "string" ? callId : "",
      outIndex: typeof outIndex === "number" ? outIndex : null,
      name: "",
      args: "",
      validated: false,
      badLogged: false,
    };
  } else {
    if (!call.id && typeof id === "string" && id !== "") call.id = id;
    if (!call.callId && typeof callId === "string" && callId !== "") call.callId = callId;
    if (call.outIndex === null && typeof outIndex === "number") call.outIndex = outIndex;
  }
  return call;
}

function isRespFunctionCall(item) {
  return Boolean(item && typeof item === "object" && item.type === "function_call");
}

function handleResponses(event, ctx, gs, defs, log) {
  const type = event.type;
  if (type === "response.output_item.added") {
    const item = event.item;
    if (isRespFunctionCall(item)) {
      const call = getRespCall(gs, item.id, item.call_id, event.output_index);
      if (typeof item.name === "string" && item.name !== "") call.name = item.name;
      if (typeof item.arguments === "string" && item.arguments !== "" && !call.args) call.args = item.arguments;
    }
    return false;
  }
  if (type === "response.function_call_arguments.delta") {
    const call = getRespCall(gs, event.item_id, event.call_id, event.output_index);
    if (typeof event.delta === "string") call.args += event.delta;
    return false;
  }
  if (type === "response.function_call_arguments.done") {
    const call = getRespCall(gs, event.item_id, event.call_id, event.output_index);
    if (typeof event.name === "string" && event.name !== "") call.name = event.name;
    if (typeof event.arguments === "string") call.args = event.arguments;
    return checkCall(call, defs, ctx, gs, log);
  }
  if (type === "response.output_item.done") {
    const item = event.item;
    if (!isRespFunctionCall(item)) return false;
    const call = getRespCall(gs, item.id, item.call_id, event.output_index);
    if (typeof item.name === "string" && item.name !== "") call.name = item.name;
    if (typeof item.arguments === "string" && (item.arguments !== "" || !call.args)) call.args = item.arguments;
    return checkCall(call, defs, ctx, gs, log);
  }
  if (type === "response.completed") {
    let bad = false;
    const resp = event.response && typeof event.response === "object" ? event.response : null;
    const output = resp && Array.isArray(resp.output) ? resp.output : [];
    for (let i = 0; i < output.length; i++) {
      const item = output[i];
      if (!isRespFunctionCall(item)) continue;
      const outIndex = typeof item.output_index === "number" ? item.output_index : i;
      const call = getRespCall(gs, item.id, item.call_id, outIndex);
      if (typeof item.name === "string" && item.name !== "") call.name = item.name;
      if (typeof item.arguments === "string") call.args = item.arguments;
      if (!call.validated && checkCall(call, defs, ctx, gs, log)) bad = true;
    }
    for (const key in gs.calls) {
      const call = gs.calls[key];
      if (call.proto !== "responses" || call.validated) continue;
      if (checkCall(call, defs, ctx, gs, log)) bad = true;
    }
    return bad;
  }
  return false;
}

function handleGemini(event, ctx, gs, defs, log) {
  if (!Array.isArray(event.candidates)) return false;
  let bad = false;
  for (let i = 0; i < event.candidates.length; i++) {
    const c = event.candidates[i];
    const parts = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : null;
    if (!parts) continue;
    for (let j = 0; j < parts.length; j++) {
      const p = parts[j];
      if (!p || typeof p !== "object") continue;
      const fc = p.functionCall && typeof p.functionCall === "object"
        ? p.functionCall
        : p.function_call && typeof p.function_call === "object"
          ? p.function_call
          : null;
      if (!fc) continue;
      const name = typeof fc.name === "string" ? fc.name : typeof fc.functionName === "string" ? fc.functionName : "";
      let rawArgs = fc.args;
      if (rawArgs === undefined) rawArgs = fc.arguments;
      if (rawArgs === undefined) rawArgs = fc.parameters;
      let call;
      if (typeof rawArgs === "string") {
        call = { proto: "gemini", name: name, args: rawArgs, objectArgs: false };
      } else if (rawArgs === undefined || rawArgs === null) {
        call = { proto: "gemini", name: name, argsObject: {}, objectArgs: true };
      } else {
        call = { proto: "gemini", name: name, argsObject: rawArgs, objectArgs: true };
      }
      const code = validateCall(call, defs);
      if (code) {
        if (!call.badLogged) {
          call.badLogged = true;
          log(ctx, gs, code);
        }
        bad = true;
      }
    }
  }
  return bad;
}

// Returns true when the stream is interrupted and this event must be dropped.
export function handleToolEvent(event, ctx, gs, log) {
  if (!gs || gs.interrupted) return true;
  if (!event || typeof event !== "object") return false;
  const state = ctx && ctx.state && typeof ctx.state === "object" ? ctx.state : null;
  const defs = state && state[TOOL_DEFS_KEY] && typeof state[TOOL_DEFS_KEY] === "object" ? state[TOOL_DEFS_KEY] : {};
  const protocol = ctx && ctx.protocol;
  let bad = false;
  if (protocol === "chat") bad = handleChat(event, ctx, gs, defs, log);
  else if (protocol === "anthropic") bad = handleAnthropic(event, ctx, gs, defs, log);
  else if (protocol === "responses") bad = handleResponses(event, ctx, gs, defs, log);
  else if (protocol === "gemini") bad = handleGemini(event, ctx, gs, defs, log);
  if (bad) {
    gs.interrupted = true;
    return true;
  }
  return false;
}
