// property tests

import { expect, test } from "bun:test";

import * as hegel from "@hegeldev/hegel";

import { cents, type Event, fold } from "../decider";
import { catalog } from "../properties";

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

// scale probe: per-element recursion or quadratic folding only shows at size
test("scale: fold over 500k events", () => {
  const events: Event[] = Array.from({ length: 500_000 }, (_, i) => ({
    type: i % 2 ? "withdrawn" : "deposited",
    amount: cents(7),
  }));
  expect(fold(events)).toEqual({ balance: cents(0) });
  expect(fold(events.slice(0, -1))).toEqual({ balance: cents(7) });
});
