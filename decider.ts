// functional event sourcing provider
// apply negative space programming via assertions and rejections

declare const brand: unique symbol;
export type Cents = number & { readonly [brand]: "Cents" };

export type State = { balance: Cents };
export type Command = { type: "deposit" | "withdraw"; amount: unknown };
export type Event = { type: "deposited" | "withdrawn"; amount: Cents };
export type Rejection = "invalid_amount" | "insufficient_funds" | "balance_overflow";
export type Decision = { ok: true; events: Event[] } | { ok: false; rejection: Rejection };

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

const isAmount = (n: unknown): n is Cents =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const isBalance = (n: unknown): n is Cents =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const reject = (rejection: Rejection): Decision => ({ ok: false, rejection });

export function cents(value: unknown): Cents {
  assert(isBalance(value), `not cents: ${String(value)}`);
  return value;
}

export const initialState: State = Object.freeze({ balance: cents(0) });

export function decide(command: Command, state: State): Decision {
  assert(isBalance(state.balance), `invalid state balance ${state.balance}`);
  assert(
    command.type === "deposit" || command.type === "withdraw",
    `unknown command ${command.type}`,
  );
  const amount = command.amount;
  if (!isAmount(amount)) return reject("invalid_amount");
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
