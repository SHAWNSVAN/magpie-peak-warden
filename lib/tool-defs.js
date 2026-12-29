// Shared request tool-definition extraction for streaming and non-streaming
// guards. Pure standard JS only (moejs compatible).
//
// Request tool definitions are stored read-only in
// ctx.state[TOOL_DEFS_KEY] as
// { [key]: { required: string[], nullable?: string[] } }, where flat tools use
// their name and namespaced tools use toolDefKey(namespace, name).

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

function allowsNull(schema) {
  if (!isObj(schema)) return false;
  const type = schema.type;
  if (type === "null") return true;
  if (Array.isArray(type) && type.indexOf("null") !== -1) return true;
  if (schema.nullable === true) return true;
  if (schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.indexOf(null) !== -1) return true;
  for (const key of ["anyOf", "oneOf"]) {
    const list = schema[key];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) if (allowsNull(list[i])) return true;
  }
  return false;
}

function nullableList(schema) {
  const out = [];
  if (!isObj(schema) || !isObj(schema.properties)) return out;
  const props = schema.properties;
  for (const k in props) {
    if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
    if (typeof k !== "string" || k === "" || out.indexOf(k) !== -1) continue;
    if (allowsNull(props[k])) out.push(k);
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

export function toolDefKey(namespace, name) {
  if (typeof namespace === "string" && namespace !== "") return "ns\u0000" + namespace + "\u0000" + name;
  return name;
}

export function findToolDef(defs, namespace, name) {
  if (!isObj(defs) || typeof name !== "string" || name === "") return undefined;
  const key = toolDefKey(namespace, name);
  return Object.prototype.hasOwnProperty.call(defs, key) ? defs[key] : undefined;
}

function addDef(defs, name, schema, namespace) {
  if (typeof name !== "string" || name === "") return;
  const def = { required: requiredList(schema) };
  const nullable = nullableList(schema);
  if (nullable.length > 0) def.nullable = nullable;
  defs[toolDefKey(namespace, name)] = def;
}

function addFunctionDef(defs, tool, namespace) {
  if (!isObj(tool)) return;
  const fn = isObj(tool.function) ? tool.function : null;
  const name =
    typeof tool.name === "string" && tool.name !== ""
      ? tool.name
      : fn && typeof fn.name === "string"
        ? fn.name
        : undefined;
  const schema = pickSchema(tool) || (fn ? pickSchema(fn) : null);
  addDef(defs, name, schema, namespace);
}

function addToolDefs(defs, tools, namespace) {
  if (!Array.isArray(tools)) return;
  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i];
    if (!isObj(tool)) continue;
    if (Array.isArray(tool.tools)) {
      const ns = typeof tool.name === "string" && tool.name !== "" ? tool.name : namespace;
      addToolDefs(defs, tool.tools, ns);
      continue;
    }
    if (tool.type === "namespace") continue;
    addFunctionDef(defs, tool, namespace);
  }
}

// Request tool definitions -> { [key]: { required: string[], nullable?: string[] } }.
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

  addToolDefs(defs, tools, undefined);
  if (Array.isArray(body.functions)) {
    for (let i = 0; i < body.functions.length; i++) addFunctionDef(defs, body.functions[i], undefined);
  }
  const input = Array.isArray(body.input) ? body.input : [];
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (!isObj(item)) continue;
    if (item.type === "additional_tools" || item.type === "tool_search_output") {
      addToolDefs(defs, item.tools, undefined);
    }
  }
  return defs;
}
