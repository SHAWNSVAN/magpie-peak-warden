// Shared request tool-definition extraction for streaming and non-streaming
// guards. Pure standard JS only (moejs compatible).
//
// Request tool definitions are stored read-only in
// ctx.state[TOOL_DEFS_KEY] as { [name]: { required: string[] } }.

export const TOOL_DEFS_KEY = "peak-warden-tool-defs";

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function requiredList(schema) {
  const out = [];
  if (!isObj(schema) || !Array.isArray(schema.required)) return out;
  for (let i = 0; i < schema.required.length; i++) {
    const k = schema.required[i];
    if (typeof k === "string" && out.indexOf(k) === -1) out.push(k);
  }
  return out;
}

const SCHEMA_KEYS = ["parameters", "input_schema", "parametersJsonSchema", "parameters_json_schema", "schema"];

function pickSchema(obj) {
  if (!isObj(obj)) return null;
  for (let i = 0; i < SCHEMA_KEYS.length; i++) {
    const s = obj[SCHEMA_KEYS[i]];
    if (isObj(s)) return s;
  }
  return null;
}

function addDef(defs, name, schema) {
  if (typeof name !== "string" || name === "") return;
  defs[name] = { required: requiredList(schema) };
}

function addFunctionDef(defs, tool) {
  if (!isObj(tool)) return;
  const fn = isObj(tool.function) ? tool.function : null;
  const name =
    typeof tool.name === "string" && tool.name !== ""
      ? tool.name
      : fn && typeof fn.name === "string"
        ? fn.name
        : undefined;
  const schema = pickSchema(tool) || (fn ? pickSchema(fn) : null);
  addDef(defs, name, schema);
}

// Request tool definitions -> { [name]: { required: string[] } }.
export function extractToolDefs(body, protocol) {
  const defs = {};
  if (!isObj(body)) return defs;
  const tools = Array.isArray(body.tools) ? body.tools : [];

  if (protocol === "gemini" || protocol === "google") {
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (!isObj(t)) continue;
      const decls = Array.isArray(t.functionDeclarations)
        ? t.functionDeclarations
        : Array.isArray(t.function_declarations)
          ? t.function_declarations
          : null;
      if (decls) {
        for (let j = 0; j < decls.length; j++) {
          const d = decls[j];
          if (isObj(d)) addDef(defs, d.name, pickSchema(d));
        }
      } else if (typeof t.name === "string") {
        addDef(defs, t.name, pickSchema(t));
      }
    }
    if (Array.isArray(body.functions)) {
      for (let i = 0; i < body.functions.length; i++) addFunctionDef(defs, body.functions[i]);
    }
    return defs;
  }

  for (let i = 0; i < tools.length; i++) addFunctionDef(defs, tools[i]);
  if (Array.isArray(body.functions)) {
    for (let i = 0; i < body.functions.length; i++) addFunctionDef(defs, body.functions[i]);
  }
  return defs;
}
