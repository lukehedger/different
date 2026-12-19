// Fitness function tests. Each rule fires on a violation and stays quiet on the idiom it protects.

import { describe, it } from "bun:test";

import { RuleTester } from "oxlint/plugins-dev";

import plugin from "../fitness";

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester();
const ts = (code: string) => ({ code, filename: "x.ts" });
const bad = (code: string) => ({ ...ts(code), errors: 1 });
const { rules } = plugin;

tester.run("self-contained", rules["self-contained"], {
  valid: [
    ts(`import type { X } from "./y"; export type { Y } from "./z"; export const a = 1;`),
    ts(`export { a as b }; const a = 1;`),
  ],
  invalid: [
    bad(`import { Database } from "bun:sqlite";`),
    bad(`import "./side-effect";`),
    bad(`const fs = await import("node:fs");`),
    bad(`const fs = require("node:fs");`),
    bad(`export * from "./y";`),
    bad(`export { a } from "./y";`),
  ],
});

tester.run("throw-only-in-assert", rules["throw-only-in-assert"], {
  valid: [ts(`function assert(c: boolean, m: string) { if (!c) throw new Error(m); }`)],
  invalid: [
    bad(`function decide() { throw new Error("insufficient_funds"); }`),
    bad(`const f = () => { throw 1; };`),
  ],
});

tester.run("no-try", rules["no-try"], {
  valid: [ts(`const body = await req.json().catch(() => null);`)],
  invalid: [bad(`try { evolve(s, e); } catch {}`)],
});

tester.run("immutable", rules["immutable"], {
  valid: [
    ts(`const next = { balance: s.balance + 1 };`),
    ts(`const s = Object.freeze({ balance: 0 }); const b = events.reduce(evolve, s);`),
    ts(`const ok = Number.isSafeInteger(n) && [...es, e].map(String).join(",");`),
  ],
  invalid: [
    bad(`let x = 1;`),
    bad(`s.balance = 2;`),
    bad(`s.balance++;`),
    bad(`delete s.balance;`),
    bad(`Object.assign(s, { balance: 2 });`),
    bad(`Reflect.set(s, "balance", 2);`),
    bad(`events.push(e);`),
    bad(`state.events.sort();`),
    bad(`seen.add(e);`),
  ],
});

tester.run("no-domain-logic", rules["no-domain-logic"], {
  valid: [
    ts(`const r = handle({ type, amount: body?.amount }); r.ok ? ok() : no();`),
    ts(`const o = Object.fromEntries([]); const j = JSON.stringify(o);`),
  ],
  invalid: [
    bad(`if (state.balance < amount) reject();`),
    bad(`const b = a + 1;`),
    bad(`const empty = state.balance === 0;`),
    bad(`const b = Math.max(state.balance, 0);`),
    bad(`const empty = Object.is(state.balance, 0);`),
    bad(`append({ type: "deposited", amount });`),
  ],
});

tester.run("append-only-log", rules["append-only-log"], {
  valid: [
    ts(
      `db.run("INSERT INTO events (data) VALUES (?)"); db.query("SELECT data FROM events ORDER BY seq");`,
    ),
  ],
  invalid: [
    bad(`db.run("DELETE FROM events");`),
    bad("db.run(`update events set data = ?`);"),
    bad(`db.run("DROP TABLE events");`),
  ],
});

tester.run("mint-cents-in-decider", rules["mint-cents-in-decider"], {
  valid: [ts(`const e = toEvent(JSON.parse(row)); const n = x as number;`)],
  invalid: [
    bad(`const b = 5 as Balance;`),
    bad(`const a = 5 as Amount;`),
    bad(`const k = body as Command;`),
    bad(`const e = JSON.parse(row) as Event;`),
    bad(`const s = <State>{ balance: 1 };`),
    bad(`const es = rows as unknown as Array<Event>;`),
  ],
});
