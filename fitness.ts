import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Create = NonNullable<Rule["create"]>;
type Context = Parameters<Create>[0];
type Visitor = ReturnType<Create>;
type NodeOf<K extends keyof Visitor> = Parameters<NonNullable<Visitor[K]>>[0];
type Node = NodeOf<"ThrowStatement">["parent"];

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

const ARITHMETIC = new Set(["+", "-", "*", "/", "%", "**", "<", "<=", ">", ">="]);
const EVENT_TYPES = new Set(["deposited", "withdrawn"]);
const BRANDED = new Set(["Balance", "Amount", "State", "Command", "Event"]);
const MUTATING_SQL = /\b(UPDATE|DELETE|DROP|TRUNCATE|REPLACE|ALTER)\b/i;

export default {
  meta: { name: "bank" },
  rules: {
    "self-contained": rule((context) => ({
      ImportDeclaration: (node) => {
        if (node.importKind !== "type")
          context.report({
            node,
            message: "the decider must not import anything (functional core)",
          });
      },
    })),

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
    })),

    "no-domain-logic": rule((context) => ({
      BinaryExpression: (node) => {
        if (ARITHMETIC.has(node.operator))
          context.report({
            node,
            message: `domain logic (${node.operator}) belongs in the decider`,
          });
      },
      Literal: (node) => {
        if (typeof node.value === "string" && EVENT_TYPES.has(node.value))
          context.report({ node, message: "events are constructed by the decider only" });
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
