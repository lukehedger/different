// The thin shell. It parses each request into a command for the decider.
// It appends the decider's events to the bun:sqlite event log and folds the log into state.

import { Database } from "bun:sqlite";

import { Hono } from "hono";

import { decide, fold, toCommand, toEvent, type Command } from "./decider";

export function createApp(db = new Database(":memory:")) {
  db.run("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, data TEXT NOT NULL)");
  const load = () =>
    fold(
      db
        .query<{ data: string }, []>("SELECT data FROM events ORDER BY seq")
        .all()
        .map((r) => toEvent(JSON.parse(r.data))),
    );
  const append = db.prepare("INSERT INTO events (data) VALUES (?)");

  const handle = db.transaction((command: Command) => {
    const state = load();
    const decision = decide(command, state);
    if (!decision.ok) return decision;
    for (const event of decision.events) append.run(JSON.stringify(event));
    return { ...decision, state: fold(decision.events, state) };
  });

  const app = new Hono();
  app.get("/balance", (c) => c.json(load()));
  for (const type of ["deposit", "withdraw"] as const) {
    app.post(`/${type}`, async (c) => {
      const body = await c.req.json<{ amount?: unknown } | null>().catch(() => null);
      const parsed = toCommand(type, body?.amount);
      const result = parsed.ok ? handle(parsed.command) : parsed;
      return result.ok ? c.json(result.state) : c.json({ rejection: result.rejection }, 422);
    });
  }
  return app;
}

if (import.meta.main) Bun.serve({ fetch: createApp(new Database("bank.sqlite")).fetch });
