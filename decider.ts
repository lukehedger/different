// The decider for a bank account, in the functional event-sourcing style.
// The decide function turns a command into events. The evolve function applies one event to a state.
// Negative space programming: a rejection returns an expected failure.
// An assertion throws on a state, event or command that should never exist.

// Parse, don't validate: toCommand and toEvent parse untrusted input into branded types once, at the edge.
// A branded type then proves that the value passed the check.

declare const brand: unique symbol;
/** Money held: a non-negative safe integer number of cents. */
export type Balance = number & { readonly [brand]: "Balance" };
/** Money moved: a positive safe integer number of cents. */
export type Amount = number & { readonly [brand]: "Amount" };

export type State = { balance: Balance };
export type Command = { type: "deposit" | "withdraw"; amount: Amount };
export type Event = { type: "deposited" | "withdrawn"; amount: Amount };
export type Rejection = "invalid_amount" | "insufficient_funds" | "balance_overflow";
export type Parsed = { ok: true; command: Command } | { ok: false; rejection: "invalid_amount" };
export type Decision = { ok: true; events: Event[] } | { ok: false; rejection: Rejection };

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

const isAmount = (n: unknown): n is Amount =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const isBalance = (n: unknown): n is Balance =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const isCommandType = (t: unknown): t is Command["type"] => t === "deposit" || t === "withdraw";
const reject = (rejection: Rejection): Decision => ({ ok: false, rejection });

export function toBalance(value: unknown): Balance {
  assert(isBalance(value), `not a balance: ${String(value)}`);
  return value;
}

export function toAmount(value: unknown): Amount {
  assert(isAmount(value), `not an amount: ${String(value)}`);
  return value;
}

export const initialState: State = Object.freeze({ balance: toBalance(0) });

/**
 * Parses untrusted input into a Command. A bad amount is the caller's mistake, so it returns a rejection.
 * An unknown command type is a bug, so it throws an assertion.
 */
export function toCommand(type: Command["type"], amount: unknown): Parsed {
  assert(isCommandType(type), `unknown command ${String(type)}`);
  if (!isAmount(amount)) return { ok: false, rejection: "invalid_amount" };
  return { ok: true, command: { type, amount } };
}

export function decide(command: Command, state: State): Decision {
  assert(isBalance(state.balance), `invalid state balance ${state.balance}`);
  assert(isCommandType(command.type), `unknown command ${command.type}`);
  assert(isAmount(command.amount), `invalid command amount ${command.amount}`);
  const amount = command.amount;
  if (command.type === "deposit") {
    if (amount > Number.MAX_SAFE_INTEGER - state.balance) return reject("balance_overflow");
    return { ok: true, events: [{ type: "deposited", amount }] };
  }
  if (amount > state.balance) return reject("insufficient_funds");
  return { ok: true, events: [{ type: "withdrawn", amount }] };
}

export function evolve(state: State, event: Event): State {
  assert(isBalance(state.balance), `invalid state balance ${state.balance}`);
  assert(event.type === "deposited" || event.type === "withdrawn", `unknown event ${event.type}`);
  assert(isAmount(event.amount), `invalid event amount ${event.amount}`);
  const balance =
    event.type === "deposited" ? state.balance + event.amount : state.balance - event.amount;
  assert(
    isBalance(balance),
    `event ${event.type} ${event.amount} leaves invalid balance ${balance}`,
  );
  return { balance };
}

export function toEvent(value: unknown): Event {
  assert(typeof value === "object" && value !== null, `event is not an object: ${String(value)}`);
  const type = "type" in value ? value.type : undefined;
  const amount = "amount" in value ? value.amount : undefined;
  assert(type === "deposited" || type === "withdrawn", `unknown event ${String(type)}`);
  assert(isAmount(amount), `invalid event amount ${String(amount)}`);
  return { type, amount };
}

export const fold = (events: Event[], state: State = initialState): State =>
  events.reduce(evolve, state);
