// Type-level tests. Lint `typeCheck` checks this file. Nothing runs it.
// Each @ts-expect-error must stay an error. If a brand weakens, the directive goes unused and lint fails.

import { type Amount, type Balance, type Command, toAmount, toBalance } from "../../src/decider";

const balance: Balance = toBalance(1);
const amount: Amount = toAmount(1);

// @ts-expect-error A balance is not an amount: a balance may be zero.
export const balanceAsAmount: Amount = balance;
// @ts-expect-error An amount is not a balance: the brands are distinct.
export const amountAsBalance: Balance = amount;
// @ts-expect-error A plain number is not an amount: only toAmount mints one.
export const numberAsAmount: Amount = 1;
// @ts-expect-error An unparsed amount cannot form a command: only toCommand parses one.
export const unparsedCommand: Command = { type: "deposit", amount: 1 as unknown };
// @ts-expect-error A balance cannot form a command.
export const balanceCommand: Command = { type: "withdraw", amount: balance };

export const parsedCommand: Command = { type: "deposit", amount };
