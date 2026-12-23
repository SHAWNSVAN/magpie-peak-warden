// Magpie gateway middleware for magpie-peak-warden.
// Pure standard JS only (moejs compatible): no Node APIs, timers, fetch, or
// dependencies. Per-event cleanup with a bounded tail holdback window.

import { scanChunk } from "./lib/text-guard.js";
import { onUsage as usageGuardOnUsage, strategies as usageGuardStrategies } from "./lib/usage-guard.js";

const STATE_KEY = "peakWarden";

function cloneShallow(obj) {
  const out = {};
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) out[keys[i]] = obj[keys[i]];
  return out;
}

function ensureState(ctx) {
  if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
  let st = ctx.state[STATE_KEY];
  if (!st || typeof st !== "object") {
    st = { choices: {}, loggedLeak: false };
    ctx.state[STATE_KEY] = st;
  }
  if (!st.choices || typeof st.choices !== "object") st.choices = {};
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

function logLeak(ctx, st) {
  if (st.loggedLeak) return;
  st.loggedLeak = true;
  const provider = providerId(ctx);
  console.log(
    "[peak-warden] code=dsml_leak model=" +
      summaryField(ctx && ctx.model) +
      " provider=" +
      summaryField(provider) +
      " account=" +
      summaryField(ctx && ctx.account) +
      " status=truncated",
  );
}

function hasVisibleOutput(choice) {
  if (!choice || typeof choice !== "object") return true;
  if (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== "") {
    return true;
  }
  const delta = choice.delta;
  if (delta && typeof delta === "object") {
    const keys = Object.keys(delta);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "content") {
        if (typeof delta[k] === "string" && delta[k] !== "") return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

export function onRequest(body, ctx) {
  if (ctx) {
    if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
    ctx.state[STATE_KEY] = { choices: {}, loggedLeak: false };
  }
  return body;
}

export function onEvent(event, ctx) {
  if (!ctx || ctx.protocol !== "chat") return event;
  if (isExcluded(ctx)) return event;
  if (!event || typeof event !== "object" || !Array.isArray(event.choices)) return event;

  const st = ensureState(ctx);
  const choices = event.choices;
  const newChoices = [];
  let eventChanged = false;
  let suppressedAny = false;

  for (let i = 0; i < choices.length; i++) {
    const c = choices[i];
    if (!c || typeof c !== "object") {
      newChoices.push(c);
      continue;
    }
    const key = typeof c.index === "number" ? String(c.index) : "0";
    let cs = st.choices[key];
    if (!cs || typeof cs !== "object") {
      cs = { held: "", truncated: false };
      st.choices[key] = cs;
    }
    if (typeof cs.held !== "string") cs.held = "";
    if (!cs.truncated) cs.truncated = false;

    const hasDelta = c.delta && typeof c.delta === "object";
    const originalText = hasDelta && typeof c.delta.content === "string" ? c.delta.content : null;
    const isFinish =
      c.finish_reason !== undefined && c.finish_reason !== null && c.finish_reason !== "";

    let desiredText = null;
    let choiceChanged = false;

    if (cs.truncated) {
      if (originalText !== null && originalText !== "") {
        desiredText = "";
        suppressedAny = true;
        choiceChanged = true;
      }
    } else {
      const text = originalText === null ? "" : originalText;
      const res = scanChunk(cs.held, text, isFinish);
      cs.held = res.held;
      if (res.leak) {
        cs.truncated = true;
        logLeak(ctx, st);
        desiredText = res.out;
        choiceChanged = true;
        if (res.out === "") suppressedAny = true;
      } else if (res.out !== text || (originalText === null && res.out !== "")) {
        desiredText = res.out;
        choiceChanged = true;
        if (res.out === "" && originalText !== null && originalText !== "") suppressedAny = true;
      }
      if (res.leak && originalText === null) {
        // leak came from held + empty final text; still mark event changed
        choiceChanged = true;
      }
    }

    let finishChanged = false;
    if (cs.truncated && c.finish_reason === "stop") finishChanged = true;

    if (!choiceChanged && !finishChanged) {
      newChoices.push(c);
      continue;
    }

    eventChanged = true;
    const nc = cloneShallow(c);
    if (desiredText !== null) {
      if (nc.delta && typeof nc.delta === "object") nc.delta = cloneShallow(nc.delta);
      else if (desiredText !== "") nc.delta = {};
      if (desiredText === "") {
        if (nc.delta && typeof nc.delta === "object") delete nc.delta.content;
      } else {
        nc.delta.content = desiredText;
      }
    }
    if (finishChanged) nc.finish_reason = "content_filter";
    newChoices.push(nc);
  }

  if (!eventChanged) return event;
  if (suppressedAny) {
    let visible = false;
    for (let i = 0; i < newChoices.length; i++) {
      if (hasVisibleOutput(newChoices[i])) {
        visible = true;
        break;
      }
    }
    if (!visible) return null;
  }
  const result = cloneShallow(event);
  result.choices = newChoices;
  return result;
}

export function onUsage(row, options) {
  return usageGuardOnUsage(row, options);
}

export const strategies = {
  "peak-warden": usageGuardStrategies["peak-warden"],
};
