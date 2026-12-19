// The property catalogue. Each entry is one property, grounded in a rule in README.md.
// Hegel runs every entry through catalog.test.ts.

import { Database } from "bun:sqlite";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { createApp } from "../../src/api";
import {
  type Balance,
  type Command,
  decide,
  type Event,
  evolve,
  fold,
  initialState,
  type State,
  toAmount,
  toBalance,
  toCommand,
  toEvent,
} from "../../src/decider";

type Check = (tc: hegel.TestCase) => void | Promise<void>;
export type Property = { description: string; testCases: number; check: Check };

const MAX = Number.MAX_SAFE_INTEGER;

function expect(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const show = (v: unknown) =>
  JSON.stringify(v, (_key: string, x: unknown): unknown => (typeof x === "bigint" ? `${x}n` : x));
const equal = (a: unknown, b: unknown, what: string) =>
  expect(show(a) === show(b), `${what}: ${show(a)} !== ${show(b)}`);
/** Passes only when fn throws the decider's own assertion. Any other error, or a return, fails the property. */
function expectAssertion(fn: () => unknown, what: string) {
  try {
    fn();
  } catch (e) {
    return expect(
      e instanceof Error && e.message.startsWith("assertion failed:"),
      `${what} threw a non-assertion: ${String(e)}`,
    );
  }
  throw new Error(`${what} accepted corrupt input`);
}

// --- Generators -------------------------------------------------------------

/** Valid money for tests. The decider's checked parsers mint it, so no test casts money into a brand. */
const balanceIn = (options: gs.IntegerOptions) => gs.integers(options).map(toBalance);
const amountIn = (options: gs.IntegerOptions) => gs.integers(options).map(toAmount);

/** The one sanctioned unchecked cast. Properties use it to fabricate corrupt inputs that the types forbid. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const forge = <T>(value: unknown): T => value as T;
const balances = balanceIn({ minValue: 0 });
const amounts = amountIn({ minValue: 1 });
const commandTypes = gs.sampledFrom(["deposit", "withdraw"] as const);

// An oracle for a valid amount. It shares no code with the decider's isAmount, so a bug in either shows as a disagreement.
const modelValidAmount = (a: unknown): a is number =>
  typeof a === "number" && Number.isInteger(a) && a >= 1 && a <= MAX;

// Every class of non-amount: zero or negative, unsafe magnitudes, infinities, fractions, NaN and wrong JS types.
const invalidAmounts: gs.PrintableGenerator<unknown> = gs.oneOf<unknown>(
  gs.integers({ maxValue: 0 }),
  gs.just(-0),
  gs.floats({ minValue: 2 ** 53, allowInfinity: true }),
  gs.floats({ maxValue: -(2 ** 53), allowInfinity: true }),
  gs.floats().filter((x) => !Number.isInteger(x)),
  amounts.map(String),
  amounts.map((a) => [a]),
  amounts.map((a) => ({ amount: a })),
  gs.bigIntegers({ minValue: 1n }),
  gs.text(),
  gs.booleans(),
  gs.none(),
  gs.just(undefined),
);

// Valid amounts aimed at the boundaries of the current balance, plus the full domain.
const validAmountsAgainst = (balance: number) =>
  gs.oneOf(
    amountIn({ minValue: 1, maxValue: 1000 }),
    amounts,
    gs
      .sampledFrom(
        [balance, balance + 1, MAX - balance, MAX - balance + 1].filter(modelValidAmount),
      )
      .map(toAmount),
  );
// Untrusted amounts: the valid boundaries above, plus every class of invalid amount.
const amountsAgainst = (balance: number): gs.PrintableGenerator<unknown> =>
  gs.oneOf<unknown>(validAmountsAgainst(balance), invalidAmounts);

// JSON-safe hostile request bodies: raw text, or JSON with no valid amount.
const json: gs.PrintableGenerator<unknown> = gs.recursive<unknown>(
  gs.oneOf<unknown>(
    gs.none(),
    gs.booleans(),
    gs.floats({ allowNan: false, allowInfinity: false }),
    gs.text(),
  ),
  (children) =>
    gs.oneOf<unknown>(
      gs.arrays(children, { maxSize: 4 }),
      gs.maps(gs.text(), children, { maxSize: 4 }).map((m) => Object.fromEntries(m)),
    ),
);
const isJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
const carriesValidAmount = (body: string) => {
  try {
    const parsed: unknown = JSON.parse(body);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "amount" in parsed &&
      modelValidAmount(parsed.amount)
    );
  } catch {
    return false;
  }
};
const hostileBodies: gs.PrintableGenerator<string> = gs
  .oneOf<string>(
    gs.text(),
    json.map((v) => JSON.stringify(v)),
    json.map((amount) => JSON.stringify({ amount })),
    invalidAmounts.filter((a) => typeof a !== "bigint").map((amount) => JSON.stringify({ amount })),
  )
  .filter((body) => !carriesValidAmount(body));

// Balances that no valid state can hold.
const corruptBalances = gs.oneOf<unknown>(
  gs.integers({ maxValue: -1 }),
  gs.floats({ minValue: 2 ** 53, allowInfinity: true }),
  gs.floats().filter((x) => !Number.isInteger(x)),
  gs.text(),
  gs.none(),
);

// --- Model ------------------------------------------------------------------

type Outcome = { ok: true; balance: bigint } | { ok: false; rejection: string };

/** The shell's pipeline: parse untrusted input, then decide on the parsed command. */
const submit = (type: Command["type"], amount: unknown, state: State) => {
  const parsed = toCommand(type, amount);
  return parsed.ok ? decide(parsed.command, state) : parsed;
};

/**
 * The reference model, in bigint arithmetic. It follows the rules in README.md.
 * It shares no code with decider.ts, so it cannot inherit a decider bug.
 */
function model(balance: bigint, type: Command["type"], amount: unknown): Outcome {
  if (!modelValidAmount(amount)) return { ok: false, rejection: "invalid_amount" };
  const a = BigInt(amount);
  if (type === "deposit")
    return balance + a > BigInt(MAX)
      ? { ok: false, rejection: "balance_overflow" }
      : { ok: true, balance: balance + a };
  return a > balance
    ? { ok: false, rejection: "insufficient_funds" }
    : { ok: true, balance: balance - a };
}

const request = (app: ReturnType<typeof createApp>, path: string, body?: string) =>
  app.request(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          body,
          headers: { "content-type": "application/json" },
        },
  );
async function appWithBalance(balance: number) {
  const app = createApp();
  if (balance > 0)
    expect(
      (await request(app, "/deposit", JSON.stringify({ amount: balance }))).status === 200,
      "seed deposit rejected",
    );
  return app;
}
const getBalance = async (app: ReturnType<typeof createApp>) => {
  const body: unknown = await (await request(app, "/balance")).json();
  expect(
    typeof body === "object" &&
      body !== null &&
      "balance" in body &&
      typeof body.balance === "number",
    `GET /balance returned ${show(body)}`,
  );
  return body.balance;
};

// --- Catalogue --------------------------------------------------------------

export const catalog: Record<string, Property> = {
  // Decider properties in the accept direction.

  depositWithinLimitEmitsDeposited: {
    description:
      "deposit of a valid amount with balance + amount <= MAX_SAFE_INTEGER emits exactly [deposited amount]",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balanceIn({ minValue: 0, maxValue: MAX - 1 }), "balance");
      const amount = tc.draw(amountIn({ minValue: 1, maxValue: MAX - balance }), "amount");
      equal(
        decide({ type: "deposit", amount }, { balance }),
        { ok: true, events: [{ type: "deposited", amount }] },
        "decision",
      );
    },
  },

  withdrawWithinBalanceEmitsWithdrawn: {
    description: "withdraw of a valid amount <= balance emits exactly [withdrawn amount]",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balanceIn({ minValue: 1 }), "balance");
      const amount = tc.draw(amountIn({ minValue: 1, maxValue: balance }), "amount");
      equal(
        decide({ type: "withdraw", amount }, { balance }),
        { ok: true, events: [{ type: "withdrawn", amount }] },
        "decision",
      );
    },
  },

  evolveDepositedAddsAmount: {
    description: "evolving deposited(amount) yields exactly balance + amount",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balanceIn({ minValue: 0, maxValue: MAX - 1 }), "balance");
      const amount = tc.draw(amountIn({ minValue: 1, maxValue: MAX - balance }), "amount");
      const next = evolve({ balance }, { type: "deposited", amount });
      equal(BigInt(next.balance), BigInt(balance) + BigInt(amount), "balance");
    },
  },

  evolveWithdrawnSubtractsAmount: {
    description: "evolving withdrawn(amount) yields exactly balance - amount",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balanceIn({ minValue: 1 }), "balance");
      const amount = tc.draw(amountIn({ minValue: 1, maxValue: balance }), "amount");
      const next = evolve({ balance }, { type: "withdrawn", amount });
      equal(BigInt(next.balance), BigInt(balance) - BigInt(amount), "balance");
    },
  },

  depositThenWithdrawRoundtrips: {
    description:
      "depositing then withdrawing the same amount is accepted and restores the original balance",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balanceIn({ minValue: 0, maxValue: MAX - 1 }), "balance");
      const amount = tc.draw(amountIn({ minValue: 1, maxValue: MAX - balance }), "amount");
      const d1 = decide({ type: "deposit", amount }, { balance });
      expect(d1.ok, `deposit rejected: ${show(d1)}`);
      const mid = fold(d1.events, { balance });
      const d2 = decide({ type: "withdraw", amount }, mid);
      expect(d2.ok, `withdraw rejected: ${show(d2)}`);
      equal(fold(d2.events, mid), { balance }, "state");
    },
  },

  // Decider properties in the reject direction.

  depositBeyondLimitRejectedOverflow: {
    description:
      "deposit of a valid amount with balance + amount > MAX_SAFE_INTEGER is rejected balance_overflow",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balanceIn({ minValue: 1 }), "balance");
      const amount = tc.draw(amountIn({ minValue: MAX - balance + 1 }), "amount");
      equal(
        decide({ type: "deposit", amount }, { balance }),
        { ok: false, rejection: "balance_overflow" },
        "decision",
      );
    },
  },

  withdrawBeyondBalanceRejectedInsufficient: {
    description:
      "withdraw of a valid amount > balance is rejected insufficient_funds (no overdraft)",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balanceIn({ minValue: 0, maxValue: MAX - 1 }), "balance");
      const amount = tc.draw(amountIn({ minValue: balance + 1 }), "amount");
      equal(
        decide({ type: "withdraw", amount }, { balance }),
        { ok: false, rejection: "insufficient_funds" },
        "decision",
      );
    },
  },

  invalidAmountRejected: {
    description:
      "toCommand rejects invalid_amount for any amount that is not a positive safe integer",
    testCases: 5000,
    check: (tc) => {
      const type = tc.draw(commandTypes, "type");
      const amount = tc.draw(invalidAmounts, "amount");
      equal(toCommand(type, amount), { ok: false, rejection: "invalid_amount" }, "parsed");
    },
  },

  toCommandParsesValidCommands: {
    description:
      "toCommand(type, n) returns exactly { type, amount: n } for every positive safe integer n",
    testCases: 2000,
    check: (tc) => {
      const type = tc.draw(commandTypes, "type");
      const amount = tc.draw(gs.integers({ minValue: 1 }), "amount");
      equal(toCommand(type, amount), { ok: true, command: { type, amount } }, "parsed");
    },
  },

  decideDoesNotMutateInputs: {
    description: "decide leaves its command and state untouched (functional core)",
    testCases: 2000,
    check: (tc) => {
      const type = tc.draw(commandTypes, "type");
      const balance = tc.draw(balances, "balance");
      const command: Command = {
        type,
        amount: tc.draw(validAmountsAgainst(balance), "amount"),
      };
      const state = { balance };
      const before = show([command, state]);
      decide(command, state);
      equal(show([command, state]), before, "inputs after decide");
    },
  },

  decideIsDeterministic: {
    description: "decide returns the same decision for the same inputs (functional core)",
    testCases: 2000,
    check: (tc) => {
      const type = tc.draw(commandTypes, "type");
      const balance = tc.draw(balances, "balance");
      const amount = tc.draw(validAmountsAgainst(balance), "amount");
      equal(
        decide({ type, amount }, { balance }),
        decide({ type, amount }, { balance }),
        "decisions",
      );
    },
  },

  // Decider assertions. A corrupt state or event is a bug, so the decider throws on it.

  decideAssertsOnCorruptState: {
    description: "decide throws on a state whose balance is not a non-negative safe integer",
    testCases: 2000,
    check: (tc) => {
      const type = tc.draw(commandTypes, "type");
      const balance = tc.draw(corruptBalances, "balance");
      const amount = tc.draw(amounts, "amount");
      expectAssertion(() => decide({ type, amount }, forge<State>({ balance })), "decide");
    },
  },

  decideAssertsOnCorruptCommand: {
    description:
      "decide throws on a command whose amount is not a positive safe integer (it only takes parsed commands)",
    testCases: 2000,
    check: (tc) => {
      const type = tc.draw(commandTypes, "type");
      const balance = tc.draw(balances, "balance");
      const amount = tc.draw(invalidAmounts, "amount");
      expectAssertion(() => decide(forge<Command>({ type, amount }), { balance }), "decide");
    },
  },

  evolveAssertsOnCorruptEvent: {
    description:
      "evolve throws on an event with an invalid amount or type, or one that would leave the balance negative or unsafe",
    testCases: 5000,
    check: (tc) => {
      const balance = tc.draw(balances, "balance");
      const corrupt: gs.PrintableGenerator<unknown>[] = [
        gs.record({
          type: gs.sampledFrom(["deposited", "withdrawn"]),
          amount: invalidAmounts,
        }),
        gs.record({
          type: gs.oneOf<unknown>(
            gs.text().filter((t) => t !== "deposited" && t !== "withdrawn"),
            invalidAmounts,
          ),
          amount: amounts,
        }),
      ];
      // An overdraw exists only when some safe amount exceeds the balance.
      if (balance < MAX)
        corrupt.push(
          gs.record({
            type: gs.just("withdrawn"),
            amount: amountIn({ minValue: balance + 1 }),
          }),
        );
      // An overflow exists only when some safe amount pushes the balance past MAX.
      if (balance > 0)
        corrupt.push(
          gs.record({
            type: gs.just("deposited"),
            amount: amountIn({ minValue: MAX - balance + 1 }),
          }),
        );
      const event = tc.draw(gs.oneOf(...corrupt), "event");
      expectAssertion(() => evolve({ balance }, forge<Event>(event)), "evolve");
    },
  },

  evolveAssertsOnCorruptState: {
    description:
      "evolve throws on a state whose balance is not a non-negative safe integer, even for a valid event",
    testCases: 2000,
    check: (tc) => {
      const balance = tc.draw(corruptBalances, "balance");
      const event = tc.draw(
        gs.record({
          type: gs.sampledFrom(["deposited", "withdrawn"] as const),
          amount: amounts,
        }),
        "event",
      );
      expectAssertion(() => evolve(forge<State>({ balance }), event), "evolve");
    },
  },

  decideAssertsOnUnknownCommand: {
    description:
      "decide throws on an unknown command type, whatever the amount (a bad amount must not mask it)",
    testCases: 2000,
    check: (tc) => {
      const type = tc.draw(
        gs.text().filter((t) => t !== "deposit" && t !== "withdraw"),
        "type",
      );
      const balance = tc.draw(balances, "balance");
      const amount = tc.draw(gs.oneOf<unknown>(amounts, invalidAmounts), "amount");
      expectAssertion(() => decide(forge<Command>({ type, amount }), { balance }), "decide");
    },
  },

  toCommandAssertsOnUnknownType: {
    description:
      "toCommand throws on an unknown command type, whatever the amount (a bad amount must not mask it)",
    testCases: 2000,
    check: (tc) => {
      const type = tc.draw(
        gs.text().filter((t) => t !== "deposit" && t !== "withdraw"),
        "type",
      );
      const amount = tc.draw(gs.oneOf<unknown>(amounts, invalidAmounts), "amount");
      expectAssertion(() => toCommand(forge<Command["type"]>(type), amount), "toCommand");
    },
  },

  initialStateUnchangedByUse: {
    description:
      "initialState keeps meaning a zero balance no matter what is done with fold results",
    testCases: 1000,
    check: (tc) => {
      const deposits = tc.draw(gs.arrays(amountIn({ minValue: 1, maxValue: 1000 })), "deposits");
      const state = fold(deposits.map((amount): Event => ({ type: "deposited", amount })));
      const scribble = tc.draw(gs.integers(), "scribble");
      try {
        state.balance = forge<Balance>(scribble);
      } catch {
        // The fold result may be frozen, so the write can throw. Only initialState matters here.
      }
      equal(initialState, { balance: 0 }, "initialState");
    },
  },

  toBalanceMintsValidBalance: {
    description: "toBalance(n) returns n unchanged for every non-negative safe integer",
    testCases: 2000,
    check: (tc) => {
      const n = tc.draw(gs.integers({ minValue: 0 }), "n");
      equal(toBalance(n), n, "toBalance");
    },
  },

  toBalanceAssertsOnNonBalance: {
    description:
      "toBalance throws an assertion for anything that is not a non-negative safe integer",
    testCases: 2000,
    check: (tc) => {
      const value = tc.draw(corruptBalances, "value");
      expectAssertion(() => toBalance(value), "toBalance");
    },
  },

  toAmountMintsValidAmount: {
    description: "toAmount(n) returns n unchanged for every positive safe integer",
    testCases: 2000,
    check: (tc) => {
      const n = tc.draw(gs.integers({ minValue: 1 }), "n");
      equal(toAmount(n), n, "toAmount");
    },
  },

  toAmountAssertsOnNonAmount: {
    description:
      "toAmount throws an assertion for anything that is not a positive safe integer, zero included",
    testCases: 2000,
    check: (tc) => {
      const value = tc.draw(gs.oneOf<unknown>(gs.just(0), invalidAmounts), "value");
      expectAssertion(() => toAmount(value), "toAmount");
    },
  },

  toEventRoundtripsValidEvents: {
    description:
      "toEvent(JSON.parse(JSON.stringify(row))) returns exactly the event's type and amount and drops every other field of the row",
    testCases: 2000,
    check: (tc) => {
      const event = tc.draw(
        gs.record({
          type: gs.sampledFrom(["deposited", "withdrawn"] as const),
          amount: amounts,
        }),
        "event",
      );
      const extra = tc.draw(
        gs.maps(gs.text(), json, { maxSize: 4 }).map((m) => Object.fromEntries(m)),
        "extra fields",
      );
      const row: unknown = JSON.parse(JSON.stringify({ ...extra, ...event }));
      equal(toEvent(row), event, "parsed event");
    },
  },

  toEventAssertsOnCorruptData: {
    description: "toEvent throws an assertion for any JSON value that is not a valid event",
    testCases: 2000,
    check: (tc) => {
      const value = tc.draw(
        gs
          .oneOf<unknown>(
            json,
            gs.record({
              type: gs.sampledFrom(["deposited", "withdrawn"]),
              amount: invalidAmounts,
            }),
            gs.record({
              type: gs.oneOf<unknown>(gs.text(), invalidAmounts),
              amount: amounts,
            }),
          )
          .filter(
            (v) =>
              !(
                typeof v === "object" &&
                v !== null &&
                "type" in v &&
                (v.type === "deposited" || v.type === "withdrawn") &&
                "amount" in v &&
                modelValidAmount(v.amount)
              ),
          ),
        "value",
      );
      expectAssertion(() => toEvent(value), "toEvent");
    },
  },

  // Decider properties checked against the reference model.

  commandSequenceMatchesModel: {
    description:
      "over any command sequence, every decision and the folded balance agree with a bigint reference model",
    testCases: 1000,
    check: (tc) => {
      const start = tc.draw(balances, "start");
      hegel.stateful.run(
        tc,
        {
          rules: {
            command: (tc, s: { state: State; model: bigint }) => {
              const type = tc.draw(commandTypes, "type");
              const amount = tc.draw(amountsAgainst(s.state.balance), "amount");
              const decision = submit(type, amount, s.state);
              const expected = model(s.model, type, amount);
              if (!expected.ok) return equal(decision, expected, "rejection");
              expect(decision.ok, `accepted by model, rejected by decider: ${show(decision)}`);
              s.state = fold(decision.events, s.state);
              s.model = expected.balance;
            },
          },
          invariants: {
            balanceMatchesModel: (_tc, s) => equal(BigInt(s.state.balance), s.model, "balance"),
          },
        },
        { state: { balance: start }, model: BigInt(start) },
      );
    },
  },

  // API properties.

  apiMatchesModel: {
    description:
      "over any request sequence, every HTTP response and GET /balance agree with the reference model",
    testCases: 300,
    check: async (tc) => {
      const app = createApp();
      await hegel.stateful.runAsync(
        tc,
        {
          rules: {
            command: async (tc, s: { model: bigint }) => {
              const type = tc.draw(commandTypes, "type");
              const amount = tc.draw(
                amountsAgainst(Number(s.model)).filter((a) => typeof a !== "bigint"),
                "amount",
              );
              const res = await request(app, `/${type}`, JSON.stringify({ amount }));
              const body: unknown = await res.json();
              const expected = model(s.model, type, amount);
              if (!expected.ok)
                return equal(
                  [res.status, body],
                  [422, { rejection: expected.rejection }],
                  "response",
                );
              equal([res.status, body], [200, { balance: Number(expected.balance) }], "response");
              s.model = expected.balance;
            },
          },
          invariants: {
            balanceMatchesModel: async (_tc, s) =>
              equal(BigInt(await getBalance(app)), s.model, "GET /balance"),
          },
        },
        { model: 0n },
      );
    },
  },

  apiHostileBodyRejected: {
    description:
      "a POST whose body is not JSON carrying a valid amount gets 422 { rejection: invalid_amount }",
    testCases: 2000,
    check: async (tc) => {
      const app = await appWithBalance(tc.draw(balances, "balance"));
      const type = tc.draw(commandTypes, "type");
      const res = await request(app, `/${type}`, tc.draw(hostileBodies, "body"));
      equal([res.status, await res.json()], [422, { rejection: "invalid_amount" }], "response");
    },
  },

  apiHostileBodyLeavesBalance: {
    description:
      "a POST whose body is not JSON carrying a valid amount appends nothing: the balance is unchanged",
    testCases: 2000,
    check: async (tc) => {
      const balance = tc.draw(balances, "balance");
      const app = await appWithBalance(balance);
      await request(app, `/${tc.draw(commandTypes, "type")}`, tc.draw(hostileBodies, "body"));
      equal(await getBalance(app), balance, "balance");
    },
  },

  apiEventLogAppendOnly: {
    description:
      "each request leaves earlier log rows untouched and appends exactly the accepted event (nothing on rejection)",
    testCases: 300,
    check: async (tc) => {
      const db = new Database(":memory:");
      const app = createApp(db);
      const rows = () =>
        db
          .query<{ seq: number; data: string }, []>("SELECT seq, data FROM events ORDER BY seq")
          .all();
      const steps = tc.draw(
        gs.arrays(
          gs.tuples(
            commandTypes,
            gs.oneOf<unknown>(
              amountIn({ minValue: 1, maxValue: 1000 }),
              amounts,
              invalidAmounts.filter((a) => typeof a !== "bigint"),
            ),
          ),
        ),
        "steps",
      );
      for (const [type, amount] of steps) {
        const before = rows();
        const res = await request(app, `/${type}`, JSON.stringify({ amount }));
        const after = rows();
        equal(after.slice(0, before.length), before, "earlier rows");
        const appended = after.slice(before.length).map((r): unknown => JSON.parse(r.data));
        equal(
          appended,
          res.status === 200
            ? [{ type: type === "deposit" ? "deposited" : "withdrawn", amount }]
            : [],
          "appended rows",
        );
      }
    },
  },

  apiCorruptLogFailsLoudly: {
    description:
      "a corrupt event in the log makes every request fail with 500 (assertions surface) and appends nothing",
    testCases: 300,
    check: async (tc) => {
      const db = new Database(":memory:");
      const app = createApp(db);
      const balance = tc.draw(balances, "balance");
      if (balance > 0) await request(app, "/deposit", JSON.stringify({ amount: balance }));
      const corrupts: gs.PrintableGenerator<string>[] = [
        invalidAmounts
          .filter((a) => typeof a !== "bigint")
          .map((amount) => JSON.stringify({ type: "deposited", amount })),
        gs
          .text()
          .filter((t) => t !== "deposited" && t !== "withdrawn")
          .map((type) => JSON.stringify({ type, amount: 1 })),
        gs.text().filter((t) => !isJson(t)),
      ];
      // Overdraw and overflow events exist only for some balances.
      if (balance < MAX)
        corrupts.push(
          gs
            .integers({ minValue: balance + 1 })
            .map((amount) => JSON.stringify({ type: "withdrawn", amount })),
        );
      if (balance > 0)
        corrupts.push(
          gs
            .integers({ minValue: MAX - balance + 1 })
            .map((amount) => JSON.stringify({ type: "deposited", amount })),
        );
      const corrupt = tc.draw(gs.oneOf(...corrupts), "corrupt");
      db.run("INSERT INTO events (data) VALUES (?)", [corrupt]);
      const count = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n;
      const before = count();
      const path = tc.draw(gs.sampledFrom(["/balance", "/deposit", "/withdraw"]), "path");
      const quiet = console.error;
      console.error = () => {};
      try {
        const res = await request(
          app,
          path,
          path === "/balance" ? undefined : JSON.stringify({ amount: 1 }),
        );
        equal([res.status, count()], [500, before], "status and row count");
      } finally {
        console.error = quiet;
      }
    },
  },

  apiReplaysFromEventLog: {
    description:
      "a fresh app over the same event log reports the same balance (state is rebuilt from events alone)",
    testCases: 300,
    check: async (tc) => {
      const db = new Database(":memory:");
      const app = createApp(db);
      const stepAmounts = gs.oneOf<unknown>(
        amountIn({ minValue: 1, maxValue: 1000 }),
        amounts,
        invalidAmounts.filter((a) => typeof a !== "bigint"),
      );
      const steps = tc.draw(gs.arrays(gs.tuples(commandTypes, stepAmounts)), "steps");
      for (const [type, amount] of steps)
        await request(app, `/${type}`, JSON.stringify({ amount }));
      equal(await getBalance(createApp(db)), await getBalance(app), "balance after replay");
    },
  },
};
