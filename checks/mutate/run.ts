// Mutation testing. It proves that the properties and the fitness functions catch what they claim to catch.
// `bun mutate` fails when a mutant of the decider passes every test, or when a probe passes lint.
// `bun mutate --matrix` runs every test on every mutant and prints the mutants that each property kills.
//
// Each job runs in a scratch copy of the repo. A mutant never touches the checkout or its `.hegel` database.
// A mutant that fails the type check cannot ship, so it counts as a type error. Other lint findings do not count:
// a forced `if (false)` trips `no-constant-condition`, but a real bug rarely looks like that.

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  apply,
  equivalents,
  idOf,
  lineOf,
  type Mutant,
  mutantsOf,
  type Probe,
  probes,
  targets,
} from "./catalog";

const root = join(import.meta.dir, "../..");
const matrix = process.argv.includes("--matrix");
const TEST_TIMEOUT_MS = 300_000;
const TYPE_ERROR = /^typescript\(TS\d+\)$/;

type Diagnostic = { code: string; filename: string };
type Outcome =
  | { kind: "killed"; by: string[] }
  | { kind: "type-error"; by: string[] }
  | { kind: "survived" };

async function run(cmd: string[], cwd: string, timeout?: number) {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr, timedOut: proc.signalCode !== null };
}

const files = (
  await run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], root)
).stdout
  .split("\0")
  .filter((f) => f !== "" && existsSync(join(root, f)));
const mutated = [...new Set([...targets, ...probes.map((p) => p.file)])];
const original = new Map(
  await Promise.all(mutated.map(async (f) => [f, await Bun.file(join(root, f)).text()] as const)),
);
const text = (file: string) => {
  const t = original.get(file);
  if (t === undefined) throw new Error(`no source for ${file}`);
  return t;
};

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "mescal-mutate-"));
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(root, f), join(dir, f));
  }
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  return dir;
}

async function lint(dir: string): Promise<Diagnostic[]> {
  const { stdout } = await run([join(dir, "node_modules/.bin/oxlint"), "--format", "json"], dir);
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== "object" || parsed === null || !("diagnostics" in parsed))
    throw new Error(`unexpected oxlint output: ${stdout.slice(0, 200)}`);
  const list: unknown = parsed.diagnostics;
  if (!Array.isArray(list)) throw new Error("oxlint diagnostics is not an array");
  return list.flatMap((d: unknown) =>
    typeof d === "object" &&
    d !== null &&
    "code" in d &&
    typeof d.code === "string" &&
    "filename" in d &&
    typeof d.filename === "string"
      ? [{ code: d.code, filename: d.filename }]
      : [],
  );
}

async function test(dir: string): Promise<string[] | undefined> {
  rmSync(join(dir, ".hegel"), { recursive: true, force: true });
  const args = matrix ? ["test"] : ["test", "--bail"];
  const result = await run([process.execPath, ...args], dir, TEST_TIMEOUT_MS);
  if (result.timedOut) return ["timeout"];
  if (result.code === 0) return undefined;
  const failed = [...(result.stdout + result.stderr).matchAll(/^\(fail\) ([\w-]+)/gm)].map(
    (m) => m[1] ?? "",
  );
  return failed.length > 0 ? [...new Set(failed)] : ["suite error"];
}

async function restore(dir: string) {
  await Promise.all([...original].map(([f, t]) => Bun.write(join(dir, f), t)));
}

async function mutantOutcome(dir: string, m: Mutant): Promise<Outcome> {
  await restore(dir);
  await Bun.write(join(dir, m.file), apply(text(m.file), m));
  const typeErrors = (await lint(dir)).filter((d) => TYPE_ERROR.test(d.code));
  if (typeErrors.length > 0)
    return { kind: "type-error", by: [...new Set(typeErrors.map((d) => d.code))] };
  const by = await test(dir);
  return by === undefined ? { kind: "survived" } : { kind: "killed", by };
}

async function probeOutcome(dir: string, p: Probe): Promise<Outcome> {
  await restore(dir);
  const source = text(p.file);
  const at = source.indexOf(p.before);
  if (at === -1) throw new Error(`probe "${p.name}": anchor not found in ${p.file}`);
  await Bun.write(join(dir, p.file), source.slice(0, at) + p.code + source.slice(at));
  const fired = (await lint(dir)).some((d) => d.code === p.rule && d.filename.endsWith(p.file));
  return fired ? { kind: "killed", by: [p.rule] } : { kind: "survived" };
}

async function baseline(dir: string): Promise<string[]> {
  const problems = (await lint(dir)).map((d) => `lint: ${d.code} in ${d.filename}`);
  const failed = await test(dir);
  return failed === undefined ? problems : [...problems, ...failed.map((f) => `test: ${f}`)];
}

// --- Run ---------------------------------------------------------------------

const mutants = targets.flatMap((f) => mutantsOf(f, text(f)));
type Job =
  | { kind: "baseline" }
  | { kind: "mutant"; mutant: Mutant }
  | { kind: "probe"; probe: Probe };
const jobs: Job[] = [
  { kind: "baseline" },
  ...probes.map((probe) => ({ kind: "probe" as const, probe })),
  ...mutants.map((mutant) => ({ kind: "mutant" as const, mutant })),
];
const mutantResults = new Map<Mutant, Outcome>();
const probeResults = new Map<Probe, Outcome>();
let baselineProblems: string[] = [];

const workers = Math.max(1, Math.min(jobs.length, Math.floor(availableParallelism() / 2)));
console.log(`mutate: ${mutants.length} mutants and ${probes.length} probes on ${workers} workers`);
let next = 0;
await Promise.all(
  Array.from({ length: workers }, async () => {
    const dir = scratch();
    try {
      for (let job = jobs[next++]; job !== undefined; job = jobs[next++]) {
        if (job.kind === "baseline") baselineProblems = await baseline(dir);
        if (job.kind === "probe") probeResults.set(job.probe, await probeOutcome(dir, job.probe));
        if (job.kind === "mutant")
          mutantResults.set(job.mutant, await mutantOutcome(dir, job.mutant));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }),
);

// --- Report ------------------------------------------------------------------

const failures: string[] = [];
if (baselineProblems.length > 0)
  failures.push(`the unmutated repo does not pass:\n  ${baselineProblems.join("\n  ")}`);

const survivors = mutants.filter((m) => mutantResults.get(m)?.kind === "survived");
const ids = new Set(survivors.map((m) => idOf(text(m.file), m)));
const equivalent = survivors.filter((m) => idOf(text(m.file), m) in equivalents);
for (const m of survivors.filter((s) => !equivalent.includes(s))) {
  const source = text(m.file);
  failures.push(
    `mutant survived: ${m.file}:${lineOf(source, m)} ${m.operator}\n  ${idOf(source, m)}`,
  );
}
for (const id of Object.keys(equivalents).filter((k) => !ids.has(k)))
  failures.push(`equivalent entry matches no surviving mutant: ${id}`);
for (const p of probes.filter((q) => probeResults.get(q)?.kind === "survived"))
  failures.push(`probe passed lint: "${p.name}" expected ${p.rule}`);

const count = (kind: Outcome["kind"]) =>
  [...mutantResults.values()].filter((o) => o.kind === kind).length;
console.log(
  `mutants: ${mutants.length}, ${count("killed")} killed, ${count("type-error")} type errors, ` +
    `${equivalent.length} equivalent, ${survivors.length - equivalent.length} survived`,
);
console.log(
  `probes: ${probes.length}, ${[...probeResults.values()].filter((o) => o.kind === "killed").length} killed`,
);

if (matrix) {
  const kills = new Map<string, { all: number; only: number }>();
  for (const o of mutantResults.values()) {
    if (o.kind !== "killed") continue;
    for (const name of o.by) {
      const k = kills.get(name) ?? { all: 0, only: 0 };
      kills.set(name, { all: k.all + 1, only: k.only + (o.by.length === 1 ? 1 : 0) });
    }
  }
  console.log("\nproperty                                      kills  only killer");
  for (const [name, k] of [...kills].sort((a, b) => b[1].all - a[1].all))
    console.log(`${name.padEnd(45)} ${String(k.all).padStart(5)}  ${String(k.only).padStart(11)}`);
}

for (const f of failures) console.error(`\n${f}`);
if (failures.length > 0) process.exitCode = 1;
