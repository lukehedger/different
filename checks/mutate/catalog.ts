// The mutation catalogue. `bun mutate` runs every entry through run.ts.
// A mutant is a small change to the decider. A property must fail on it.
// A probe is a forbidden construct. Its named fitness function must report it.

import { RuleTester } from "oxlint/plugins-dev";

import type { Node, NodeOf, Rule } from "../lint/fitness";

export type Mutant = {
  file: string;
  operator: string;
  start: number;
  end: number;
  replacement: string;
};

export type Probe = {
  name: string;
  file: string;
  /** The probe code goes in front of the first occurrence of this text. */
  before: string;
  code: string;
  /** The oxlint diagnostic code that must fire, such as `bank(immutable)`. */
  rule: string;
};

/** The files that run.ts mutates. */
export const targets = ["src/decider.ts"];

/**
 * Surviving mutants that no test can kill, keyed by `idOf`. Each entry gives the reason.
 * run.ts fails on an entry that matches no survivor, so this list cannot go stale.
 */
export const equivalents: Record<string, string> = {
  "src/decider.ts: return { balance }; | { → { ...state,":
    "A State has one field. initialState and evolve build every State, so no State carries a second field for evolve to copy.",
};

// --- Mutation operators ------------------------------------------------------

const SWAPS = new Map([
  ["<", ["<=", ">="]],
  ["<=", ["<", ">"]],
  [">", [">=", "<="]],
  [">=", [">", "<"]],
  ["===", ["!=="]],
  ["!==", ["==="]],
  ["+", ["-"]],
  ["-", ["+"]],
  ["*", ["/"]],
  ["/", ["*"]],
  ["&&", ["||"]],
  ["||", ["&&"]],
  ["??", ["&&"]],
]);
// The number domain: an unsafe integer or a float must not pass where a safe integer is required.
const NUMBER_DOMAIN = new Map([
  ["isSafeInteger", "isInteger"],
  ["MAX_SAFE_INTEGER", "MAX_VALUE"],
  ["MIN_SAFE_INTEGER", "MIN_VALUE"],
]);
const NOT_A_VALUE = new Set([
  "TSLiteralType",
  "ImportDeclaration",
  "ImportExpression",
  "ExportAllDeclaration",
]);

const enclosingParams = (node: Node): string[] => {
  for (let n: Node | null = node.parent; n !== null; n = n.parent)
    if (
      n.type === "FunctionDeclaration" ||
      n.type === "FunctionExpression" ||
      n.type === "ArrowFunctionExpression"
    )
      return n.params.flatMap((p) => (p.type === "Identifier" ? [p.name] : []));
  return [];
};

const isReturned = (node: NodeOf<"ObjectExpression">): boolean => {
  let child: Node = node;
  let parent = node.parent;
  while (parent.type === "ParenthesizedExpression") {
    child = parent;
    parent = parent.parent;
  }
  return (
    (parent.type === "ReturnStatement" && parent.argument === child) ||
    (parent.type === "ArrowFunctionExpression" && parent.body === child)
  );
};

const sites = (source: string, file: string, found: Mutant[]): Rule => ({
  create: () => {
    const text = (node: { start: number; end: number }) => source.slice(node.start, node.end);
    const add = (operator: string, start: number, end: number, replacement: string) =>
      found.push({ file, operator, start, end, replacement });
    const swap = (node: NodeOf<"BinaryExpression"> | NodeOf<"LogicalExpression">) => {
      const at =
        node.left.end + source.slice(node.left.end, node.right.start).indexOf(node.operator);
      for (const to of SWAPS.get(node.operator) ?? [])
        add("operator", at, at + node.operator.length, to);
    };
    return {
      BinaryExpression: swap,
      LogicalExpression: swap,
      UnaryExpression: (node) => {
        if (node.operator === "!") add("negation", node.start, node.argument.start, "");
      },
      IfStatement: (node) => {
        add("condition", node.test.start, node.test.end, "true");
        add("condition", node.test.start, node.test.end, "false");
      },
      ConditionalExpression: (node) =>
        add(
          "ternary",
          node.start,
          node.end,
          `${text(node.test)} ? ${text(node.alternate)} : ${text(node.consequent)}`,
        ),
      Literal: (node) => {
        if (NOT_A_VALUE.has(node.parent.type)) return;
        if (typeof node.value === "number") {
          add("literal", node.start, node.end, String(node.value + 1));
          add("literal", node.start, node.end, String(node.value - 1));
        }
        if (typeof node.value === "string" && node.value !== "")
          add("literal", node.start, node.end, `""`);
      },
      ExpressionStatement: (node) => add("statement", node.start, node.end, ""),
      ArrayExpression: (node) => {
        const [only] = node.elements;
        if (node.elements.length !== 1 || only === null || only === undefined) return;
        add("array", node.start, node.end, "[]");
        add("array", node.start, node.end, `[${text(only)}, ${text(only)}]`);
      },
      CallExpression: (node) => {
        const [argument] = node.arguments;
        if (text(node.callee) === "Object.freeze" && argument !== undefined)
          add("freeze", node.start, node.end, text(argument));
      },
      MemberExpression: (node) => {
        if (node.object.type !== "Identifier" || node.object.name !== "Number") return;
        if (node.property.type !== "Identifier") return;
        const to = NUMBER_DOMAIN.get(node.property.name);
        if (to !== undefined) add("number-domain", node.property.start, node.property.end, to);
      },
      // A returned object that carries every field of an input leaks untrusted data past the parser.
      ObjectExpression: (node) => {
        if (!isReturned(node)) return;
        for (const param of enclosingParams(node))
          add("leak", node.start, node.start + 1, `{ ...${param}, `);
      },
    };
  },
});

/** Every mutant of `source`. It parses with oxlint's own parser through a RuleTester run. */
export function mutantsOf(file: string, source: string): Mutant[] {
  const found: Mutant[] = [];
  const { describe, it } = RuleTester;
  RuleTester.describe = (_text, fn) => fn();
  RuleTester.it = (_text, fn) => fn();
  try {
    new RuleTester().run("mutants", sites(source, file, found), {
      valid: [{ code: source, filename: file }],
      invalid: [],
    });
  } finally {
    RuleTester.describe = describe;
    RuleTester.it = it;
  }
  const key = (m: Mutant) => `${m.start}:${m.end}:${m.replacement}`;
  return found.filter((m, i) => found.findIndex((n) => key(n) === key(m)) === i);
}

export const apply = (source: string, m: Mutant) =>
  source.slice(0, m.start) + m.replacement + source.slice(m.end);

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** The line number of the mutant in the original source. */
export const lineOf = (source: string, m: Mutant) => source.slice(0, m.start).split("\n").length;

/** A stable name for a mutant: its file, the original line and the change. It survives edits elsewhere in the file. */
export function idOf(source: string, m: Mutant): string {
  const lineStart = source.lastIndexOf("\n", m.start - 1) + 1;
  const lineEnd = source.indexOf("\n", m.start);
  const line = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd);
  const from = collapse(source.slice(m.start, m.end)).slice(0, 60);
  return `${m.file}: ${collapse(line)} | ${from} → ${collapse(m.replacement)}`;
}

// --- Fitness probes ----------------------------------------------------------

const decider = (name: string, rule: string, code: string): Probe => ({
  name: `decider: ${name}`,
  file: "src/decider.ts",
  before: "export const fold",
  code: `${code}\n`,
  rule,
});
const api = (name: string, rule: string, code: string): Probe => ({
  name: `api: ${name}`,
  file: "src/api.ts",
  before: "  return app;",
  code: `  ${code}\n`,
  rule,
});

const SELF_CONTAINED = "bank(self-contained)";
const IMMUTABLE = "bank(immutable)";
const RESTRICTED_GLOBALS = "eslint(no-restricted-globals)";
const NO_DOMAIN_LOGIC = "bank(no-domain-logic)";

export const probes: Probe[] = [
  decider("value import", SELF_CONTAINED, `import { Database } from "bun:sqlite";`),
  decider("dynamic import", SELF_CONTAINED, `export const f = () => import("node:fs");`),
  decider("require", SELF_CONTAINED, `export const f = (): unknown => require("node:fs");`),
  decider("re-export", SELF_CONTAINED, `export { Database } from "bun:sqlite";`),
  decider("let", IMMUTABLE, `export let n = 0;`),
  decider("assignment", IMMUTABLE, `export const f = (s: State) => { s.balance = toBalance(1); };`),
  decider("increment", IMMUTABLE, `export const f = (n: { c: number }) => n.c++;`),
  decider("delete", IMMUTABLE, `export const f = (s: Partial<State>) => delete s.balance;`),
  decider(
    "Object.assign",
    IMMUTABLE,
    `export const f = (s: State) => Object.assign(s, { balance: toBalance(1) });`,
  ),
  decider("array push", IMMUTABLE, `export const f = (es: Event[], e: Event) => es.push(e);`),
  decider("array sort", IMMUTABLE, `export const f = (es: Event[]) => es.sort();`),
  decider("Date", RESTRICTED_GLOBALS, `export const f = () => Date.now();`),
  decider("console", RESTRICTED_GLOBALS, `export const f = () => console.log("x");`),
  decider("globalThis", RESTRICTED_GLOBALS, `export const f = () => globalThis;`),
  decider("fetch", RESTRICTED_GLOBALS, `export const f = () => fetch("https://example.com");`),
  decider(
    "Math.random",
    "eslint(no-restricted-properties)",
    `export const f = () => Math.random();`,
  ),
  decider(
    "throw outside assert",
    "bank(throw-only-in-assert)",
    `export const f = () => { throw new Error("insufficient_funds"); };`,
  ),
  decider(
    "try",
    "bank(no-try)",
    `export const f = () => { try { return 1; } catch { return 2; } };`,
  ),
  decider(
    "cast to Balance",
    "typescript(no-unsafe-type-assertion)",
    `export const b = 5 as Balance;`,
  ),
  api("arithmetic", NO_DOMAIN_LOGIC, `app.get("/x", (c) => c.json({ x: load().balance + 1 }));`),
  api("comparison", NO_DOMAIN_LOGIC, `app.get("/x", (c) => c.json({ x: load().balance < 1 }));`),
  api("equality", NO_DOMAIN_LOGIC, `app.get("/x", (c) => c.json({ x: load().balance === 0 }));`),
  api("Math", NO_DOMAIN_LOGIC, `app.get("/x", (c) => c.json({ x: Math.max(load().balance, 1) }));`),
  api(
    "Object.is",
    NO_DOMAIN_LOGIC,
    `app.get("/x", (c) => c.json({ x: Object.is(load().balance, 0) }));`,
  ),
  api(
    "event literal",
    NO_DOMAIN_LOGIC,
    `append.run(JSON.stringify({ type: "deposited", amount: 1 }));`,
  ),
  api("DELETE", "bank(append-only-log)", `db.run("DELETE FROM events");`),
  api("UPDATE", "bank(append-only-log)", "db.run(`update events set data = ''`);"),
  api("try", "bank(no-try)", `try { load(); } catch { /* swallowed */ }`),
  api(
    "cast to Event",
    "bank(mint-cents-in-decider)",
    `app.get("/x", (c) => c.json(JSON.parse("{}") as Event));`,
  ),
  {
    name: "api: import evolve",
    file: "src/api.ts",
    before: "import { Hono }",
    code: `import { evolve } from "./decider";\nexport const replay = evolve;\n`,
    rule: "eslint(no-restricted-imports)",
  },
];
