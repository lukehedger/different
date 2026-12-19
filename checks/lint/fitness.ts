import type { RuleTester } from "oxlint/plugins-dev";

export type Rule = Parameters<RuleTester["run"]>[1];
type Create = NonNullable<Rule["create"]>;
type Context = Parameters<Create>[0];
export type Visitor = ReturnType<Create>;
export type NodeOf<K extends keyof Visitor> = Parameters<NonNullable<Visitor[K]>>[0];
export type Node = NodeOf<"ThrowStatement">["parent"];

const rule = (create: (context: Context) => Visitor): Rule => ({ create });

const enclosingFunctionName = (node: Node): string | undefined => {
  for (let n: Node | null = node.parent; n !== null; n = n.parent) {
    if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") return n.id?.name;
    if (n.type === "ArrowFunctionExpression")
      return n.parent.type === "VariableDeclarator" && n.parent.id.type === "Identifier"
        ? n.parent.id.name
        : undefined;
  }
  return undefined;
};

const isNode = (value: unknown): value is { type: string } =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const referencedTypeNames = (node: unknown, names: Set<string> = new Set()): Set<string> => {
  if (!isNode(node)) return names;
  if (
    node.type === "TSTypeReference" &&
    "typeName" in node &&
    isNode(node.typeName) &&
    node.typeName.type === "Identifier" &&
    "name" in node.typeName &&
    typeof node.typeName.name === "string"
  )
    names.add(node.typeName.name);
  for (const [key, child] of Object.entries(node)) {
    if (key === "parent") continue;
    for (const c of Array.isArray(child) ? (child as unknown[]) : [child])
      referencedTypeNames(c, names);
  }
  return names;
};

/** The object and method names of a call such as `Object.assign(...)` or `events.push(...)`. */
const methodCall = (node: NodeOf<"CallExpression">) => {
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") return undefined;
  const object = callee.object.type === "Identifier" ? callee.object.name : undefined;
  return { object, method: callee.property.name };
};

const DOMAIN_OPERATORS = new Set([
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "<",
  "<=",
  ">",
  ">=",
  "===",
  "!==",
  "==",
  "!=",
]);
// Methods that change their receiver. The decider builds a new value instead.
const MUTATING_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "add",
  "delete",
  "clear",
]);
// Static methods that change their first argument.
const MUTATING_STATICS = new Map([
  ["Object", new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"])],
  ["Reflect", new Set(["set", "defineProperty", "deleteProperty", "setPrototypeOf"])],
]);
const EVENT_TYPES = new Set(["deposited", "withdrawn"]);
const BRANDED = new Set(["Balance", "Amount", "State", "Command", "Event"]);
const MUTATING_SQL = /\b(UPDATE|DELETE|DROP|TRUNCATE|REPLACE|ALTER)\b/i;

export default {
  meta: { name: "bank" },
  rules: {
    "self-contained": rule((context) => {
      const report = (node: Node) =>
        context.report({ node, message: "the decider must not import anything (functional core)" });
      return {
        ImportDeclaration: (node) => {
          if (node.importKind !== "type") report(node);
        },
        ImportExpression: report,
        ExportAllDeclaration: (node) => {
          if (node.exportKind !== "type") report(node);
        },
        ExportNamedDeclaration: (node) => {
          if (node.source !== null && node.exportKind !== "type") report(node);
        },
        CallExpression: (node) => {
          if (node.callee.type === "Identifier" && node.callee.name === "require") report(node);
        },
      };
    }),

    "throw-only-in-assert": rule((context) => ({
      ThrowStatement: (node) => {
        if (enclosingFunctionName(node) !== "assert")
          context.report({
            node,
            message: "throw only via assert(); expected failures are returned as rejections",
          });
      },
    })),

    "no-try": rule((context) => ({
      TryStatement: (node) =>
        context.report({ node, message: "do not catch: assertions must surface" }),
    })),

    immutable: rule((context) => ({
      VariableDeclaration: (node) => {
        if (node.kind !== "const") context.report({ node, message: `use const, not ${node.kind}` });
      },
      AssignmentExpression: (node) =>
        context.report({ node, message: "no assignment: return a new value" }),
      UpdateExpression: (node) => context.report({ node, message: "no ++/--: return a new value" }),
      UnaryExpression: (node) => {
        if (node.operator === "delete")
          context.report({ node, message: "no delete: return a new value" });
      },
      CallExpression: (node) => {
        const call = methodCall(node);
        if (call === undefined) return;
        const statics = call.object === undefined ? undefined : MUTATING_STATICS.get(call.object);
        if (statics === undefined ? MUTATING_METHODS.has(call.method) : statics.has(call.method))
          context.report({ node, message: `no ${call.method}(): return a new value` });
      },
    })),

    "no-domain-logic": rule((context) => ({
      BinaryExpression: (node) => {
        if (DOMAIN_OPERATORS.has(node.operator))
          context.report({
            node,
            message: `domain logic (${node.operator}) belongs in the decider`,
          });
      },
      Literal: (node) => {
        if (typeof node.value === "string" && EVENT_TYPES.has(node.value))
          context.report({ node, message: "events are constructed by the decider only" });
      },
      CallExpression: (node) => {
        const call = methodCall(node);
        if (call?.object === "Math" || (call?.object === "Object" && call.method === "is"))
          context.report({
            node,
            message: `domain logic (${call.object}.${call.method}) belongs in the decider`,
          });
      },
    })),

    "mint-cents-in-decider": rule((context) => {
      const check = (node: NodeOf<"TSAsExpression"> | NodeOf<"TSTypeAssertion">) => {
        const hit = [...referencedTypeNames(node.typeAnnotation)].find((n) => BRANDED.has(n));
        if (hit !== undefined)
          context.report({
            node,
            message: `cast to ${hit} mints money unchecked: let the decider parse it`,
          });
      };
      return { TSAsExpression: check, TSTypeAssertion: check };
    }),

    "append-only-log": rule((context) => {
      const check = (node: NodeOf<"Literal"> | NodeOf<"TemplateElement">, text: string) => {
        if (MUTATING_SQL.test(text))
          context.report({
            node,
            message: "the event log is append-only: no UPDATE/DELETE/DROP/REPLACE/ALTER",
          });
      };
      return {
        Literal: (node) => {
          if (typeof node.value === "string") check(node, node.value);
        },
        TemplateElement: (node) => check(node, node.value.raw),
      };
    }),
  },
};
