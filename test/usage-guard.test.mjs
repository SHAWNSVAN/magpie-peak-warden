import test from "node:test";
import assert from "node:assert/strict";
import * as gateway from "../magpie-peak-warden.gateway.js";

function withClock(start, fn) {
  const original = Date.now;
  let now = start;
  Date.now = () => now;
  try {
    return fn({ set: (v) => { now = v; } });
  } finally {
    Date.now = original;
  }
}

function withLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.map((a) => String(a)).join(" "));
  try {
    return fn(lines);
  } finally {
    console.log = original;
  }
}

const order = (pool, seats, options) => gateway.strategies["peak-warden"](pool, seats, options);
const repeat = (n, fn) => {
  for (let i = 0; i < n; i++) fn();
};
const slowRow = (provider, model, account, extra = {}) => ({
  provider, model, account, output_tokens: 100, reasoning_tokens: 0, decode_ms: 10000, ...extra,
});
const countCode = (lines, code) => lines.filter((l) => l.includes("code=" + code)).length;

test("M6 visible-output TPS excludes reasoning; high reasoning is not slow", () => {
  withClock(10000, () =>
    withLogs((lines) => {
      const P = "p-visible", M = "m-visible";
      // Visible TPS 800/45=17.8 (<20); all-output TPS 1000/45=22.2 (>=20).
      repeat(4, () => gateway.onUsage({ provider: P, model: M, account: "a-slow", output_tokens: 1000, reasoning_tokens: 200, decode_ms: 45000 }, {}));
      assert.equal(countCode(lines, "slow_blocked"), 1);
      assert.deepEqual(order({ provider: P, model: M }, [{ account: "a-slow" }, { account: "a-clean" }], {}), [1, 0]);

      repeat(4, () => gateway.onUsage({ provider: P, model: M, account: "a-fast", output: 1000, reasoning: 300, ms: 10100, ttft_ms: 100 }, {}));
      assert.deepEqual(order({ provider: P, model: M }, [{ account: "a-fast" }, { account: "a-clean" }], {}), [0, 1]);

      repeat(5, () => gateway.onUsage({ provider: P, model: M, account: "a-dom", output_tokens: 1000, reasoning_tokens: 800, decode_ms: 20000 }, {}));
      assert.deepEqual(order({ provider: P, model: M }, [{ account: "a-dom" }, { account: "a-clean" }], {}), [0, 1]);
    }),
  );
});

test("M6 uncertain reasoning skips slow judgment without disturbing streak", () => {
  withClock(20000, () =>
    withLogs((lines) => {
      const P = "p-uncertain", M = "m-uncertain", A = "a1";
      repeat(3, () => gateway.onUsage(slowRow(P, M, A), {}));
      assert.equal(countCode(lines, "slow_blocked"), 0);
      repeat(4, () => gateway.onUsage({ provider: P, model: M, account: A, output_tokens: 100, decode_ms: 10000 }, {}));
      gateway.onUsage({ provider: P, model: M, account: A, output_tokens: 100, reasoning_tokens: "bad", decode_ms: 10000 }, {});
      assert.equal(countCode(lines, "slow_blocked"), 0);
      assert.equal(countCode(lines, "skipped"), 5);
      gateway.onUsage(slowRow(P, M, A), {});
      assert.equal(countCode(lines, "slow_blocked"), 1);
      assert.deepEqual(order({ provider: P, model: M }, [{ account: A }, { account: "clean" }], {}), [1, 0]);
    }),
  );
});

test("M6 field aliases, ms-ttft fallback, and 3rd/4th slow boundary", () => {
  withClock(30000, () =>
    withLogs((lines) => {
      const P = "p-alias", M = "m-alias", A = "a1";
      const seats = [{ account: A }, { account: "clean" }];
      gateway.onUsage({ provider: P, model: M, account: A, output: 100, reasoning: 0, ms: 10100, ttftMs: 100 }, {});
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [0, 1]);
      gateway.onUsage({ provider: P, model: M, account: { ref: A }, completion_tokens: 100, reasoning_tokens: 0, total_ms: 10100, ttft_ms: 100 }, {});
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [0, 1]);
      gateway.onUsage({ provider: { id: P, name: "prov" }, request_model: M, account: A, output_tokens: 100, reasoning: 0, decode_ms: 10000 }, {});
      assert.equal(countCode(lines, "slow_blocked"), 0);
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [0, 1]);
      assert.ok(lines[lines.length - 1].includes("streak=3"));
      assert.ok(lines[lines.length - 1].includes("blocked=0"));
      gateway.onUsage({ provider: P, model: M, account: A, completion_tokens: 100, reasoning_tokens: 0, decode_ms: 10000 }, {});
      assert.equal(countCode(lines, "slow_blocked"), 1);
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [1, 0]);
      assert.ok(lines[lines.length - 1].includes("blocked=1"));
    }),
  );
});

test("M6 streak is independent per model+account, not model-wide", () => {
  withClock(40000, () =>
    withLogs((lines) => {
      const P = "p-isolation", M = "m-isolation";
      repeat(2, () => gateway.onUsage(slowRow(P, M, "a1"), {}));
      repeat(2, () => gateway.onUsage(slowRow(P, M, "a2"), {}));
      assert.equal(countCode(lines, "slow_blocked"), 0);
      gateway.onUsage(slowRow(P, M, "a1"), {});
      assert.equal(countCode(lines, "slow_blocked"), 0);
      gateway.onUsage(slowRow(P, M, "a1"), {});
      assert.equal(countCode(lines, "slow_blocked"), 1);
      assert.deepEqual(order({ provider: P, model: M }, [{ account: "a1" }, { account: "a2" }, { account: "a-clean" }], {}), [1, 2, 0]);
    }),
  );
});

test("M6 10-minute cooldown boundary and expiry recovery", () => {
  withClock(1000000, (clock) =>
    withLogs((lines) => {
      const P = "p-cooldown", M = "m-cooldown", A = "a1";
      repeat(4, () => gateway.onUsage(slowRow(P, M, A), {}));
      assert.equal(countCode(lines, "slow_blocked"), 1);
      const seats = [{ account: A }, { account: "a-clean" }];
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [1, 0]);
      clock.set(1000000 + 599999);
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [1, 0]);
      gateway.onUsage({ provider: P, model: M, account: A, output_tokens: 1000, reasoning_tokens: 0, decode_ms: 1000 }, {});
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [1, 0]);
      clock.set(1000000 + 600000);
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [0, 1]);
      const before = countCode(lines, "slow_blocked");
      gateway.onUsage(slowRow(P, M, A), {});
      assert.equal(countCode(lines, "slow_blocked"), before);
      assert.ok(lines[lines.length - 1].includes("code=slow_tps"));
      assert.ok(lines[lines.length - 1].includes("blocked=0"));
    }),
  );
});

test("M6/M7 exclude providers/models and option overrides", () => {
  withClock(2000000, () =>
    withLogs((lines) => {
      repeat(4, () => gateway.onUsage(slowRow("p-ex-p", "m-ex-p", "a1"), { excludeProviders: ["p-ex-p"] }));
      assert.equal(lines.length, 0);
      assert.deepEqual(order({ provider: "p-ex-p", model: "m-ex-p" }, [{ account: "a1" }, { account: "a2" }], {}), [0, 1]);
      repeat(4, () => gateway.onUsage(slowRow("p-ex-m", "m-ex-m", "a1"), { excludeModels: ["m-ex-m"] }));
      assert.equal(lines.length, 0);
      assert.deepEqual(order({ provider: "p-ex-m", model: "m-ex-m" }, [{ account: "a1" }, { account: "a2" }], {}), [0, 1]);
      gateway.onUsage({ provider: { id: "p-ex-obj", name: "nm" }, model: "m-ex-obj", account: "a1", output_tokens: 100, reasoning_tokens: 0, decode_ms: 10000 }, { excludeProviders: ["p-ex-obj"] });
      assert.equal(lines.length, 0);
      const opts = { minTps: 30, slowConsecutive: 2, slowBlockMs: 1000 };
      gateway.onUsage(slowRow("p-opt", "m-opt", "a1"), opts);
      gateway.onUsage({ provider: "p-opt", model: "m-opt", account: "a1", output_tokens: 250, reasoning_tokens: 0, decode_ms: 10000 }, opts);
      assert.equal(countCode(lines, "slow_blocked"), 1);
      assert.deepEqual(order({ provider: "p-opt", model: "m-opt" }, [{ account: "a1" }, { account: "a2" }], opts), [1, 0]);
      repeat(4, () => gateway.onUsage(slowRow("p-default", "m-default", "a1")));
      assert.deepEqual(order({ provider: "p-default", model: "m-default" }, [{ account: "a1" }, { account: "a2" }], undefined), [1, 0]);
    }),
  );
});

test("M6/M7 summary logs exclude content and hooks never throw or mutate", () => {
  withClock(3000000, () =>
    withLogs((lines) => {
      const P = "p-log", M = "m-log", secret = "SECRET_REPLY_BODY_SENTINEL";
      const extras = { content: secret, body: secret, prompt: secret, messages: [{ content: secret }], text: secret };
      const errorRow = Object.freeze({ ...slowRow(P, M, "a-error", { status: 500, error_type: "upstream_error" }), ...extras });
      repeat(4, () => gateway.onUsage(errorRow, {}));
      assert.equal(countCode(lines, "slow_blocked"), 0);
      const slow = Object.freeze({ ...slowRow(P, M, "a-slow", { status: 200 }), ...extras });
      repeat(4, () => gateway.onUsage(slow, {}));
      assert.ok(lines.length >= 8);
      for (const line of lines) {
        assert.equal(/[\r\n]/.test(line), false);
        for (const field of ["code=", "model=", "provider=", "account=", "status="]) assert.ok(line.includes(field));
        assert.equal(line.includes(secret), false);
        assert.equal(line.includes("messages"), false);
      }
      const seats = Object.freeze([Object.freeze({ account: "a-slow" }), Object.freeze({ account: "a-clean" })]);
      const before = JSON.stringify(seats);
      const pool = Object.freeze({ provider: P, model: M });
      assert.deepEqual(order(pool, seats, Object.freeze({})), [1, 0]);
      assert.equal(JSON.stringify(seats), before);
      gateway.onUsage(null, {});
      gateway.onUsage(undefined, undefined);
      gateway.onUsage({}, {});
      assert.deepEqual(order({}, undefined, {}), []);
      assert.deepEqual(order({}, [{}, { account: "none" }], {}), [0, 1]);
    }),
  );
});

test("M6 strategy matches account/key and provider/model hints, preserving unmatched seats", () => {
  withClock(4000000, () =>
    withLogs(() => {
      const P = "p-match", M = "m-match";
      repeat(4, () => gateway.onUsage(slowRow(P, M, "acct-a"), {}));
      const seats = [{ account: "acct-b" }, { account: "acct-a" }, { account: "acct-c" }];
      assert.deepEqual(order({ provider: P, model: M }, seats, {}), [0, 2, 1]);
      assert.deepEqual(order({ provider: P, model: "other" }, seats, {}), [0, 1, 2]);
      assert.deepEqual(order({ provider: "other", model: M }, seats, {}), [0, 1, 2]);
      assert.deepEqual(order("ignored-pool-name", seats, { provider: P, model: M }), [0, 2, 1]);
      repeat(4, () => gateway.onUsage({ provider: P, model: M, key: "key-1", output_tokens: 100, reasoning_tokens: 0, decode_ms: 10000 }, {}));
      assert.deepEqual(order({ provider: P, model: M }, [{ key: "key-1" }, { key: "key-2" }], {}), [1, 0]);
      assert.deepEqual(order({ provider: P, model: M }, [{ account: "x" }, { account: "y" }, { account: "z" }], {}), [0, 1, 2]);
      const pool = { provider: P, model: M };
      const before = JSON.stringify(pool);
      const out = order(pool, seats, {});
      assert.equal(JSON.stringify(pool), before);
      assert.equal(out.length, seats.length);
      assert.equal(new Set(out).size, seats.length);
      assert.ok(out.every((i) => Number.isInteger(i) && i >= 0 && i < seats.length));
    }),
  );
});
