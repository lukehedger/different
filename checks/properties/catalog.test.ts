// Runs every property in the catalogue with hegel.

import { expect, test } from "bun:test";

import * as hegel from "@hegeldev/hegel";

import { type Event, fold, toAmount, toBalance } from "../../src/decider";
import { catalog } from "./catalog";

for (const [name, property] of Object.entries(catalog)) {
  test(
    `${name}: ${property.description}`,
    () =>
      new hegel.Hegel(property.check)
        .databaseKey(`properties::${name}`)
        .settings({ testCases: property.testCases })
        .run(),
    {
      timeout: 300_000,
    },
  );
}

// Scale probe. Per-element recursion or a quadratic fold shows only at size.
test("scale: fold over 500k events", () => {
  const events: Event[] = Array.from({ length: 500_000 }, (_, i) => ({
    type: i % 2 ? "withdrawn" : "deposited",
    amount: toAmount(7),
  }));
  expect(fold(events)).toEqual({ balance: toBalance(0) });
  expect(fold(events.slice(0, -1))).toEqual({ balance: toBalance(7) });
});
