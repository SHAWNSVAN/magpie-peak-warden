// Magpie gateway middleware for magpie-peak-warden.
// Pure standard JS only (moejs compatible): no Node APIs, timers, fetch, or
// dependencies. Per-event cleanup with a bounded tail holdback window.

import { createState, handleEvent, isKnownProtocol } from "./lib/protocols.js";
import { onUsage as usageGuardOnUsage, strategies as usageGuardStrategies } from "./lib/usage-guard.js";
import { handleResponse } from "./lib/nonstream-guard.js";
import { createToolState, ensureToolState, handleToolEvent, TOOL_STATE_KEY } from "./lib/tool-guard.js";
import { extractToolDefs, TOOL_DEFS_KEY } from "./lib/tool-defs.js";

const STATE_KEY = "peakWarden";

function ensureState(ctx) {
  if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
  let st = ctx.state[STATE_KEY];
  if (!st || typeof st !== "object") {
    st = createState();
    ctx.state[STATE_KEY] = st;
  }
  if (!st.choices || typeof st.choices !== "object") st.choices = {};
  if (!st.logged || typeof st.logged !== "object") st.logged = {};
  return st;
}

function providerId(ctx) {
  if (!ctx) return undefined;
  if (typeof ctx.provider === "string") return ctx.provider;
  if (ctx.provider && typeof ctx.provider === "object") {
    if (typeof ctx.provider.id === "string") return ctx.provider.id;
    if (typeof ctx.provider.name === "string") return ctx.provider.name;
  }
  if (typeof ctx.providerId === "string") return ctx.providerId;
  return undefined;
}

function listContains(list, value) {
  if (!Array.isArray(list) || value === undefined) return false;
  for (let i = 0; i < list.length; i++) if (list[i] === value) return true;
  return false;
}

function isExcluded(ctx) {
  if (!ctx || !ctx.options || typeof ctx.options !== "object") return false;
  if (listContains(ctx.options.excludeModels, ctx.model)) return true;
  if (listContains(ctx.options.excludeProviders, providerId(ctx))) return true;
  return false;
}

function summaryField(value) {
  if (value === undefined || value === null) return "-";
  let s;
  if (typeof value === "string") s = value;
  else if (typeof value === "number" || typeof value === "boolean") s = String(value);
  else if (typeof value === "object") {
    if (typeof value.id === "string") s = value.id;
    else if (typeof value.name === "string") s = value.name;
    else if (typeof value.ref === "string") s = value.ref;
    else s = "-";
  } else s = "-";
  return s.replace(/[\r\n\t]/g, "_").slice(0, 80);
}

function logDetection(ctx, st, code) {
  const provider = providerId(ctx);
  console.log(
    "[peak-warden] code=" +
      code +
      " model=" +
      summaryField(ctx && ctx.model) +
      " provider=" +
      summaryField(provider) +
      " account=" +
      summaryField(ctx && ctx.account) +
      " status=truncated",
  );
}

function logResponseDetection(ctx, code) {
  const provider = providerId(ctx);
  const status = ctx && ctx.status !== undefined ? ctx.status : "truncated";
  console.log(
    "[peak-warden] code=" +
      code +
      " model=" +
      summaryField(ctx && ctx.model) +
      " provider=" +
      summaryField(provider) +
      " account=" +
      summaryField(ctx && ctx.account) +
      " status=" +
      summaryField(status),
  );
}

function logTool(ctx, st, code) {
  const provider = providerId(ctx);
  console.log(
    "[peak-warden] code=" +
      code +
      " model=" +
      summaryField(ctx && ctx.model) +
      " provider=" +
      summaryField(provider) +
      " account=" +
      summaryField(ctx && ctx.account) +
      " status=interrupted",
  );
}

export function onRequest(body, ctx) {
  if (ctx) {
    if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
    ctx.state[STATE_KEY] = createState();
    ctx.state[TOOL_DEFS_KEY] = extractToolDefs(body, ctx.protocol);
    ctx.state[TOOL_STATE_KEY] = createToolState();
  }
  return body;
}

export function onEvent(event, ctx) {
  if (!ctx || !isKnownProtocol(ctx.protocol)) return event;
  if (isExcluded(ctx)) return event;
  const existingTool = ctx.state && ctx.state[TOOL_STATE_KEY];
  if (existingTool && existingTool.interrupted) return null;
  if (!event || typeof event !== "object") return event;
  const st = ensureState(ctx);
  const gs = ensureToolState(ctx);
  if (handleToolEvent(event, ctx, gs, logTool, st)) return null;
  return handleEvent(event, ctx, st, logDetection, ctx.options || {});
}

export function onResponse(body, ctx) {
  if (!ctx || !isKnownProtocol(ctx.protocol)) return body;
  if (isExcluded(ctx)) return body;
  if (!body || typeof body !== "object") return undefined;
  return handleResponse(body, ctx, (code) => logResponseDetection(ctx, code), ctx.options || {});
}

export function onUsage(row, options) {
  return usageGuardOnUsage(row, options);
}

export const strategies = {
  "peak-warden": usageGuardStrategies["peak-warden"],
};
