/* The Windows arm64 lane: corpus programs cross-compiled for both Windows
 * targets on one host, then run side by side on an arm64 Windows machine.
 * The x86_64 build is the oracle: windows-differential.test.ts already
 * holds it to Windows Node, and arm64 Windows runs it under emulation, so
 * a difference between the two is a difference the arm64 target made.
 *
 *   build --target <triple> --out <dir> [--every N] [--shard i/n] [--filter regex]
 *     Compiles the sample into <dir>/<name>.exe and writes <dir>/manifest.json.
 *     Run once per target with the same sample; set SCRIPTC_CC=zigcc.
 *   sources --out <dir> [--every N] [--shard i/n] [--filter regex]
 *     Copies each sampled program's sources (what the program may read
 *     relative to itself) into <dir>.
 *   run --arm64 <dir> --x64 <dir> --sources <dir> [--jobs N] [--filter regex]
 *     Runs each program's two builds in the same fresh directory, so paths
 *     the program prints match, and compares stdout, stderr and exit code
 *     byte for byte. Writes results.json and a Markdown summary, and exits 1
 *     when the arm64 build differs, fails to build alone, or times out. */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { programDefines } from "../tests/harness/define-directive.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const corpusDir = join(repoRoot, "tests/corpus");
const ENTRY_EXTS = ["ts", "js", "mjs", "cjs"];
const TIMEOUT_MS = 60000;

const [mode, ...rest] = process.argv.slice(2);
const { values: args } = parseArgs({
  args: rest,
  options: {
    target: { type: "string" },
    out: { type: "string" },
    every: { type: "string", default: "1" },
    shard: { type: "string", default: "0/1" },
    filter: { type: "string" },
    arm64: { type: "string" },
    x64: { type: "string" },
    sources: { type: "string" },
    jobs: { type: "string", default: String(availableParallelism()) },
  },
});

const head = (file) => readFileSync(file, "utf8").split("\n", 2);
const isDirProgram = (file) => /\/main\.(ts|js|mjs|cjs)$/.test(file);
/** The corpus file's own name, or the directory's for main.ts programs. */
const laneName = (file) => {
  const rel = file.slice(corpusDir.length + 1);
  return isDirProgram(file) ? rel.slice(0, rel.indexOf("/")) : rel;
};

/** The sample both builds and the sources share: every Nth corpus program
 * in sorted order, without the ones that call into Node (the arm64 pack
 * has no Node islands, and the x86_64 build would need a libnode pack),
 * then this shard's share of it. */
function sample() {
  const filter = args.filter ? new RegExp(args.filter) : null;
  const every = Number(args.every);
  const [shard, shards] = args.shard.split("/").map(Number);
  return ENTRY_EXTS.flatMap((ext) => [
    ...globSync(join(corpusDir, `*.${ext}`)),
    ...globSync(join(corpusDir, `*/main.${ext}`)),
  ])
    .sort()
    .filter((file) => filter === null || filter.test(file))
    .filter((file) => !head(file).some((line) => /^\/\/ @requires-libnode\s*$/.test(line)))
    .filter((_, index) => index % every === 0)
    .filter((_, index) => index % shards === shard);
}

/** Deletes a path the way Windows allows: a program that just exited, or
 * Defender scanning a new .exe, holds its file for a moment, so retry. */
const clear = (path) =>
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** Runs `task` over `items`, `jobs` at a time. */
async function pool(items, jobs, task) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, worker));
}

async function build() {
  if (args.target === undefined || args.out === undefined)
    throw new Error("build needs --target and --out");
  process.env["SCRIPTC_TARGET"] = args.target;
  const { compile } = await import("../packages/compiler/dist/index.js");
  const out = resolve(args.out);
  mkdirSync(out, { recursive: true });
  const programs = [];
  const files = sample();
  for (const [index, file] of files.entries()) {
    const name = laneName(file);
    const lines = head(file);
    const defines = programDefines(lines);
    const exitDirective = lines
      .map((line) => /^\/\/ @exit:\s*(\d+)\s*$/.exec(line))
      .find((match) => match !== null);
    const entry = {
      name,
      exit: exitDirective === undefined ? 0 : Number(exitDirective[1]),
      env: defines?.env ?? {},
    };
    const workDir = join(out, ".work", name);
    try {
      const result = await compile(file, {
        outPath: join(out, `${name}.exe`),
        outDir: workDir,
        backend: "llvm",
        ...(defines ? { define: defines.define } : {}),
      });
      if (!result.ok)
        entry.compileError = result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n");
    } catch (error) {
      entry.compileError = String(error?.stack ?? error);
    }
    clear(workDir);
    programs.push(entry);
    console.log(
      `[${index + 1}/${files.length}] ${name}${entry.compileError ? " (did not build)" : ""}`,
    );
  }
  clear(join(out, ".work"));
  writeFileSync(
    join(out, "manifest.json"),
    JSON.stringify({ target: args.target, programs }, null, 2),
  );
}

function sources() {
  if (args.out === undefined) throw new Error("sources needs --out");
  const out = resolve(args.out);
  for (const file of sample()) {
    const name = laneName(file);
    cpSync(isDirProgram(file) ? join(file, "..") : file, join(out, name), { recursive: true });
  }
}

/** One run: stdin closed, cwd the program's directory, the harness's
 * environment marker and the program's defines set. */
function runExe(dir, exe, env) {
  return new Promise((resolveRun) => {
    const stdout = [];
    const stderr = [];
    const child = spawn(join(dir, exe), [], {
      cwd: dir,
      env: { ...process.env, SCRIPTC_TEST_ENV: "from-harness", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    let timedOut = false;
    timer.unref();
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => stderr.push(Buffer.from(`spawn failed: ${error.message}`)));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal !== null && code === null) timedOut = true;
      resolveRun({
        pid: child.pid,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        exit: code ?? -1,
        timedOut,
      });
    });
  });
}

/** The x86_64 run's output as the arm64 build should print it: the
 * architecture names a program reads from process.arch and os.arch(), and
 * the default NaN. */
const asArm64 = (text) =>
  text
    // An operation that makes a NaN gives x86's default NaN, sign bit set,
    // and ARM's, sign bit clear; Node shows the same split.
    .replaceAll("fff8000000000000", "7ff8000000000000")
    .replaceAll("x86_64", "aarch64")
    .replaceAll("x64", "arm64")
    .replaceAll("AMD64", "ARM64");

/** A run's output without what changes from run to run: the process id,
 * which Node-style warnings print and programs put in file names, and the
 * six random characters mkdtemp adds to a temporary folder's name. */
const steady = (text, pid) =>
  text
    .replaceAll(/\(node:\d+\)/g, "(node:<pid>)")
    .replaceAll(new RegExp(`\\b${pid}\\b`, "g"), "<pid>")
    .replaceAll(/(\bTemp[\\/]+[^\\/\s'"]*?-)[A-Za-z0-9]{6}(?=[\\/'"\s]|$)/g, "$1XXXXXX");

async function run() {
  if (args.arm64 === undefined || args.x64 === undefined || args.sources === undefined)
    throw new Error("run needs --arm64, --x64 and --sources");
  const arm = JSON.parse(readFileSync(join(args.arm64, "manifest.json"), "utf8"));
  const filter = args.filter ? new RegExp(args.filter) : null;
  if (filter) arm.programs = arm.programs.filter((p) => filter.test(p.name));
  const x64 = new Map(
    JSON.parse(readFileSync(join(args.x64, "manifest.json"), "utf8")).programs.map((p) => [
      p.name,
      p,
    ]),
  );
  const work = resolve("lane-work");
  clear(work);
  const results = [];
  let done = 0;
  await pool(arm.programs, Number(args.jobs), async (program) => {
    const oracle = x64.get(program.name);
    const result = { name: program.name };
    if (oracle === undefined) result.status = "missing x86_64 build";
    else if (program.compileError !== undefined && oracle.compileError !== undefined)
      result.status = "neither built";
    else if (program.compileError !== undefined) {
      result.status = "arm64 did not build";
      result.detail = program.compileError;
    } else if (oracle.compileError !== undefined) result.status = "x86_64 did not build";
    else {
      const dir = join(work, program.name);
      const exe = `${basename(program.name)}.exe`;
      const once = async (from) => {
        clear(dir);
        mkdirSync(dir, { recursive: true });
        const source = join(args.sources, program.name);
        if (existsSync(source))
          cpSync(source, join(dir, basename(program.name)), { recursive: true });
        cpSync(join(from, `${program.name}.exe`), join(dir, exe));
        return runExe(dir, exe, program.env);
      };
      let expected;
      let actual;
      try {
        expected = await once(args.x64);
        actual = await once(args.arm64);
        // Programs that poll or race timers can run long on a busy runner;
        // one that hangs on arm64 hangs again.
        if (actual.timedOut) {
          actual = await once(args.arm64);
          result.retried = true;
        }
      } catch (error) {
        result.status = "lane error";
        result.detail = String(error?.stack ?? error);
      }
      try {
        clear(dir);
      } catch {
        // A program left something running there; the next program's folder is its own.
      }
      if (result.status === undefined) {
        const same = (a, b) =>
          a.exit === b.exit && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
        const alike = (stream) =>
          asArm64(steady(expected[stream].toString("latin1"), expected.pid)) ===
          steady(actual[stream].toString("latin1"), actual.pid);
        const sameAsArm64 = () =>
          expected.exit === actual.exit && alike("stdout") && alike("stderr");
        if (actual.timedOut) {
          result.status = "arm64 timed out";
          result.detail = [
            `x86_64 stdout:\n${expected.stdout.toString("utf8").slice(0, 2000)}`,
            `arm64 stdout before the timeout:\n${actual.stdout.toString("utf8").slice(0, 2000)}`,
            `arm64 stderr before the timeout:\n${actual.stderr.toString("utf8").slice(0, 2000)}`,
          ].join("\n");
        } else if (same(expected, actual))
          result.status = actual.exit === program.exit ? "same" : "same, unexpected exit";
        else if (sameAsArm64()) result.status = "same but for the architecture or the run";
        else {
          result.status = "differs";
          result.detail = [
            `exit: x86_64 ${expected.exit}, arm64 ${actual.exit}`,
            `x86_64 stdout:\n${expected.stdout.toString("utf8").slice(0, 2000)}`,
            `arm64 stdout:\n${actual.stdout.toString("utf8").slice(0, 2000)}`,
            `x86_64 stderr:\n${expected.stderr.toString("utf8").slice(0, 2000)}`,
            `arm64 stderr:\n${actual.stderr.toString("utf8").slice(0, 2000)}`,
          ].join("\n");
        }
        if (result.retried && result.status.startsWith("same"))
          result.status += ", after one arm64 timeout";
      }
    }
    results.push(result);
    done += 1;
    console.log(`[${done}/${arm.programs.length}] ${program.name}: ${result.status}`);
  });
  results.sort((a, b) => a.name.localeCompare(b.name));
  writeFileSync("results.json", JSON.stringify(results, null, 2));

  const failing = new Set([
    "differs",
    "arm64 did not build",
    "arm64 timed out",
    "missing x86_64 build",
    "lane error",
  ]);
  const counts = Map.groupBy(results, (r) => r.status);
  const lines = [
    `## Windows arm64 lane: ${results.length} programs`,
    "",
    "| Result | Programs |",
    "| --- | --- |",
    ...[...counts].map(([status, list]) => `| ${status} | ${list.length} |`),
    "",
  ];
  for (const r of results.filter(
    (r) => failing.has(r.status) || r.status === "same, unexpected exit",
  ))
    lines.push(
      `<details><summary>${r.name}: ${r.status}</summary>`,
      "",
      "```",
      r.detail ?? "",
      "```",
      "</details>",
      "",
    );
  const summary = lines.join("\n");
  console.log(summary);
  if (process.env["GITHUB_STEP_SUMMARY"])
    appendFileSync(process.env["GITHUB_STEP_SUMMARY"], summary);
  if (results.some((r) => failing.has(r.status))) process.exitCode = 1;
}

if (mode === "build") await build();
else if (mode === "sources") sources();
else if (mode === "run") await run();
else throw new Error("usage: windows-arm64-lane.mjs build|sources|run ...");
