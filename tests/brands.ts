// type-level tests: checked by lint `typeCheck`, never run.
// each @ts-expect-error must stay an error; if a brand weakens, the directive goes unused and lint fails.

import { type Amount, type Balance, type Command, toAmount, toBalance } from "../decider";

const balance: Balance = toBalance(1);
const amount: Amount = toAmount(1);

// @ts-expect-error a balance is not an amount: it may be zero
export const balanceAsAmount: Amount = balance;
// @ts-expect-error an amount is not a balance: the brands are distinct
export const amountAsBalance: Balance = amount;
// @ts-expect-error a plain number is not an amount: it must be parsed by toAmount
export const numberAsAmount: Amount = 1;
// @ts-expect-error an unparsed amount cannot form a command: it must be parsed by toCommand
export const unparsedCommand: Command = { type: "deposit", amount: 1 as unknown };
// @ts-expect-error a balance cannot form a command
export const balanceCommand: Command = { type: "withdraw", amount: balance };

export const parsedCommand: Command = { type: "deposit", amount };
