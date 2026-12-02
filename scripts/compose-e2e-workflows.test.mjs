import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Wiring tests for the two Compose e2e call sites: step order, the
 * always() finalize step, absence of failure suppression or exit masking,
 * the Full workflow's fixed dispatch modes, and the exact pinned action
 * set. Parsed with a minimal indentation-aware reader — no YAML package.
 */

const WORKFLOW_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".github",
  "workflows",
);
const PINNED_ACTIONS = [
  "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
  "pnpm/setup@fa36a5ef7dcdefc3a7cb25655c122e00cf6e636e",
].sort();
const MATRIX_ONLY_IF =
  "github.event.inputs.compose-mode == 'matrix' || github.event.inputs.compose-mode == ''";
const BOOT_SIDE_IF = `${MATRIX_ONLY_IF} || github.event.inputs.compose-mode == 'default-budget'`;
const UPLOAD_IF = `failure() && (${BOOT_SIDE_IF})`;
const SPEC_IF =
  "(github.event.inputs.compose-mode == 'matrix' || github.event.inputs.compose-mode == '') && success() || (github.event.inputs.compose-mode == 'default-budget' && steps.boot.outcome == 'success' && !cancelled())";

function parseIndentTree(text) {
  const root = { content: "", children: [] };
  const stack = [{ indent: -2, node: root }];
  const lines = text.split("\n");
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    const node = { content: raw.trim(), children: [] };
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  return root;
}

function splitKv(content) {
  const cut = content.indexOf(":");
  if (cut === -1) return { key: content, value: "" };
  return { key: content.slice(0, cut).trim(), value: content.slice(cut + 1).trim() };
}

function stripComment(value) {
  const cut = value.indexOf(" #");
  return (cut === -1 ? value : value.slice(0, cut)).trim();
}

function child(node, key) {
  return (node?.children ?? []).find((c) => splitKv(c.content).key === key) ?? null;
}

function childValue(node, key) {
  const c = child(node, key);
  if (!c) return null;
  return stripComment(c.content.slice(key.length).replace(/^:\s*/, ""));
}

function jobNode(tree, jobName) {
  const jobs = child(tree, "jobs");
  return jobs ? child(jobs, jobName) : null;
}

function parseStep(node) {
  const step = { name: "", id: null, if: null, uses: null, runLines: [], env: {} };
  const named = node.content.match(/^- name:\s*(.*)$/);
  step.name = named ? named[1].trim() : node.content.replace(/^- /, "");
  for (const c of node.children) {
    const { key, value } = splitKv(c.content);
    if (c.content.startsWith("run:")) {
      if (/^(run:\s*[|>])/.test(c.content)) step.runLines = c.children.map((x) => x.content);
      else step.runLines = [value];
    } else if (key === "if") {
      step.if = value;
    } else if (key === "id") {
      step.id = value;
    } else if (key === "uses") {
      step.uses = stripComment(value);
    } else if (key === "env") {
      for (const e of c.children) {
        const kv = splitKv(e.content);
        step.env[kv.key] = kv.value;
      }
    }
  }
  return step;
}

function jobSteps(tree, jobName) {
  const job = jobNode(tree, jobName);
  const steps = child(job, "steps");
  return (steps?.children ?? []).filter((c) => c.content.startsWith("- ")).map(parseStep);
}

function jobLevelIf(tree, jobName) {
  return childValue(jobNode(tree, jobName), "if");
}

function collectContent(node, into = []) {
  for (const c of node?.children ?? []) {
    into.push(c.content);
    collectContent(c, into);
  }
  return into;
}

function loadWorkflow(file) {
  return parseIndentTree(readFileSync(path.join(WORKFLOW_DIR, file), "utf8"));
}

/**
 * Evaluates the workflow `if:` expressions this suite asserts on: quoted
 * string comparisons, &&/|| with GitHub-style value semantics, !, grouping
 * parentheses, and the success()/cancelled()/failure() status functions and
 * the steps.boot.outcome reference. Any other token shape throws so a new
 * expression form must extend the test rather than pass by accident.
 */
function evaluateIf(
  expression,
  { mode, success = true, cancelled = false, failure = false, bootOutcome = "success" },
) {
  const lexer =
    /\s*(\(|\)|&&|\|\||==|!=|!|'[^']*'|success\(\)|cancelled\(\)|failure\(\)|steps\.boot\.outcome|github\.event\.inputs\.compose-mode)/gy;
  const tokens = [];
  let at = 0;
  while (at < expression.length) {
    lexer.lastIndex = at;
    const m = lexer.exec(expression);
    if (m === null) throw new Error(`unparsable if-expression near: ${expression.slice(at)}`);
    tokens.push(m[1]);
    at = lexer.lastIndex;
  }
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const isTruthy = (v) => v !== false && v !== "" && v !== null && v !== undefined;
  const parseOr = () => {
    let left = parseAnd();
    while (peek() === "||") {
      take();
      const right = parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  };
  const parseAnd = () => {
    let left = parseCompare();
    while (peek() === "&&") {
      take();
      const right = parseCompare();
      left = isTruthy(left) ? right : left;
    }
    return left;
  };
  const parseCompare = () => {
    const left = parseUnary();
    if (peek() === "==" || peek() === "!=") {
      const op = take();
      const right = parseUnary();
      return op === "==" ? left === right : left !== right;
    }
    return left;
  };
  const parseUnary = () => {
    if (peek() === "!") {
      take();
      return !isTruthy(parseUnary());
    }
    if (peek() === "(") {
      take();
      const inner = parseOr();
      if (take() !== ")") throw new Error("unclosed parenthesis");
      return inner;
    }
    const token = take();
    if (token === "github.event.inputs.compose-mode") return mode;
    if (token === "steps.boot.outcome") return bootOutcome;
    if (token === "success()") return success;
    if (token === "cancelled()") return cancelled;
    if (token === "failure()") return failure;
    if (/^'.*'$/.test(token)) return token.slice(1, -1);
    throw new Error(`unexpected token: ${String(token)}`);
  };
  const result = parseOr();
  if (pos !== tokens.length) throw new Error("trailing tokens after expression");
  return result;
}

const prTree = loadWorkflow("pr.yml");
const fullTree = loadWorkflow("full.yml");

describe("pr workflow compose wiring", () => {
  test("orders the e2e steps from observation setup through finalize before the failure-only upload", () => {
    const names = jobSteps(prTree, "e2e").map((s) => s.name);
    expect(names).toEqual([
      "Checkout",
      "Install pnpm + Node.js (pinned via package.json packageManager)",
      "Install dependencies (frozen lockfile)",
      "Install Playwright browsers + system deps",
      "Record Compose observation start",
      "Boot API + web with Docker Compose",
      "Show Compose services and boot checkpoint",
      "BDD golden paths (generated from Gherkin features)",
      "Spec suite across the browser matrix",
      "Finalize Compose",
      "Upload Playwright report on failure",
    ]);
  });

  test("runs the finalizer phases in their fixed order with the checkpoint call last in its step", () => {
    const steps = jobSteps(prTree, "e2e");
    expect(steps.find((s) => s.name === "Record Compose observation start").runLines).toEqual([
      "node scripts/compose-e2e-finalizer.mjs setup",
    ]);
    expect(steps.find((s) => s.name === "Boot API + web with Docker Compose").runLines).toEqual([
      "node scripts/compose-e2e-finalizer.mjs up",
    ]);
    const checkpoint = steps.find((s) => s.name === "Show Compose services and boot checkpoint");
    expect(checkpoint.runLines[0]).toBe("docker compose ps");
    expect(checkpoint.runLines.at(-1)).toBe("node scripts/compose-e2e-finalizer.mjs checkpoint");
  });

  test("runs only the finalize step under always", () => {
    const steps = jobSteps(prTree, "e2e");
    const alwaysSteps = steps.filter((s) => (s.if ?? "").includes("always()"));
    expect(alwaysSteps.map((s) => s.name)).toEqual(["Finalize Compose"]);
    expect(steps.find((s) => s.name === "Finalize Compose").runLines).toEqual([
      "node scripts/compose-e2e-finalizer.mjs finalize",
    ]);
  });

  test("pins the finalize mode to the fixed matrix literal through the env mapping", () => {
    // a fixed literal so an inherited COMPOSE_E2E_MODE can never select the
    // self-test fixture on a PR run
    const finalize = jobSteps(prTree, "e2e").find((s) => s.name === "Finalize Compose");
    expect(finalize.env.COMPOSE_E2E_MODE).toBe("matrix");
  });

  test("keeps failure suppression, exit masking and a job-level always out of the compose e2e job", () => {
    const prText = readFileSync(path.join(WORKFLOW_DIR, "pr.yml"), "utf8");
    const jobText = prText.slice(prText.indexOf("  e2e:"), prText.length);
    expect(jobText.includes("continue-on-error")).toBe(false);
    expect(jobText.includes("|| true")).toBe(false);
    expect(jobText.includes("; true")).toBe(false);
    for (const s of jobSteps(prTree, "e2e")) {
      for (const line of s.runLines) {
        expect(line).not.toMatch(/\|\|\s*true|;\s*true|exit 0\s*$/);
      }
    }
    expect(jobLevelIf(prTree, "e2e")).toBe(null);
  });

  test("wraps the bdd and spec suites in the workload wrapper with fixed window names before finalize", () => {
    const steps = jobSteps(prTree, "e2e");
    const bdd = steps.find((s) => s.name === "BDD golden paths (generated from Gherkin features)");
    const spec = steps.find((s) => s.name === "Spec suite across the browser matrix");
    const finalizeIndex = steps.findIndex((s) => s.name === "Finalize Compose");
    expect(bdd.runLines).toEqual([
      'node scripts/compose-e2e-finalizer.mjs workload --name bdd -- xvfb-run -a -s "-screen 0 1920x1080x24 -nolisten tcp" pnpm -C apps/web e2e:bdd:ci',
    ]);
    expect(spec.runLines).toEqual([
      'node scripts/compose-e2e-finalizer.mjs workload --name spec -- xvfb-run -a -s "-screen 0 1920x1080x24 -nolisten tcp" pnpm -C apps/web e2e:ci',
    ]);
    const bddIndex = steps.findIndex((s) => s === bdd);
    const specIndex = steps.findIndex((s) => s === spec);
    expect(bddIndex).toBeLessThan(specIndex);
    expect(specIndex).toBeLessThan(finalizeIndex);
  });

  test("uploads the playwright report last on failure only", () => {
    const steps = jobSteps(prTree, "e2e");
    const upload = steps.at(-1);
    expect(upload.name).toBe("Upload Playwright report on failure");
    expect(upload.if).toBe("failure()");
    expect(upload.uses.startsWith("actions/upload-artifact@")).toBe(true);
  });

  test("keeps the pinned action set to exactly checkout, pnpm setup and artifact upload", () => {
    const uses = jobSteps(prTree, "e2e")
      .map((s) => s.uses)
      .filter(Boolean)
      .sort();
    expect(uses).toEqual(PINNED_ACTIONS);
  });

  test("keeps permissions at contents read", () => {
    const permissions = child(prTree, "permissions");
    expect(childValue(permissions, "contents")).toBe("read");
  });

  test("keeps dispatch inputs and the self-test fixture out of the pr event", () => {
    const onContent = collectContent(child(prTree, "on")).join("\n");
    expect(onContent.includes("workflow_dispatch")).toBe(false);
    const text = readFileSync(path.join(WORKFLOW_DIR, "pr.yml"), "utf8");
    expect(text.includes("compose-mode")).toBe(false);
    expect(text.includes("finalizer-self-test")).toBe(false);
  });
});

describe("full workflow compose wiring", () => {
  test("declares the compose-mode dispatch choice with the three fixed options", () => {
    const on = child(fullTree, "on");
    const dispatch = child(on, "workflow_dispatch");
    const inputs = child(dispatch, "inputs");
    const mode = child(inputs, "compose-mode");
    expect(mode).not.toBeNull();
    expect(childValue(mode, "type")).toBe("choice");
    expect(childValue(mode, "default")).toBe("matrix");
    expect(childValue(mode, "required")).toBe(null);
    const options = child(mode, "options");
    expect(options.children.map((c) => c.content.replace(/^- /, ""))).toEqual([
      "matrix",
      "default-budget",
      "finalizer-self-test",
    ]);
  });

  test("orders the e2e steps with checkout first, validation and the diagnostic notice right after it, and finalize before the failure-only upload", () => {
    const names = jobSteps(fullTree, "e2e").map((s) => s.name);
    expect(names).toEqual([
      "Checkout",
      "Validate compose-mode input",
      "Announce the diagnostic budget mode",
      "Install pnpm + Node.js (pinned via package.json packageManager)",
      "Install dependencies (frozen lockfile)",
      "Install Playwright browsers + system deps",
      "Production-build probe (adapter-node CSP + headers)",
      "Record Compose observation start",
      "Boot API + web with Docker Compose",
      "Show Compose services and boot checkpoint",
      "BDD golden paths (generated from Gherkin features)",
      "Spec suite across the browser matrix",
      "Finalize Compose",
      "Upload Playwright report on failure",
    ]);
  });

  test("runs the validation step as the step directly after checkout", () => {
    const steps = jobSteps(fullTree, "e2e");
    expect(steps[0].name).toBe("Checkout");
    expect(steps[1].name).toBe("Validate compose-mode input");
  });

  test("rejects unknown compose-mode values with a fixed message and a failing step", () => {
    const validate = jobSteps(fullTree, "e2e")[1];
    expect(validate.if).toBe(
      "github.event.inputs.compose-mode != '' && github.event.inputs.compose-mode != 'matrix' && github.event.inputs.compose-mode != 'finalizer-self-test' && github.event.inputs.compose-mode != 'default-budget'",
    );
    expect(
      validate.runLines
        .join("\n")
        .includes("compose-mode must be one of: matrix, finalizer-self-test, default-budget"),
    ).toBe(true);
    expect(validate.runLines.at(-1)).toBe("exit 1");
    expect(validate.runLines.join("\n").includes("inputs.")).toBe(false);
  });

  test("accepts every listed dispatch value and rejects an unknown one", () => {
    const validate = jobSteps(fullTree, "e2e")[1];
    for (const mode of ["", "matrix", "finalizer-self-test", "default-budget"]) {
      expect(evaluateIf(validate.if, { mode })).toBe(false);
    }
    expect(evaluateIf(validate.if, { mode: "tiny-artificial-limit" })).toBe(true);
  });

  test("prints a fixed diagnostic notice gated to the default-budget mode", () => {
    const notice = jobSteps(fullTree, "e2e")[2];
    expect(notice.name).toBe("Announce the diagnostic budget mode");
    expect(notice.if).toBe("github.event.inputs.compose-mode == 'default-budget'");
    expect(evaluateIf(notice.if, { mode: "default-budget" })).toBe(true);
    for (const mode of ["matrix", "", "finalizer-self-test"]) {
      expect(evaluateIf(notice.if, { mode })).toBe(false);
    }
    const lines = notice.runLines.join("\n");
    expect(lines.includes("${{")).toBe(false);
    expect(lines).toContain(
      "Diagnostic run: compose-mode=default-budget boots Compose at exactly 100 requests per 60 s; its rate-limit counts are reported, not enforced, and the run never counts as acceptance.",
    );
  });

  test("keeps the production probe gated to the strict matrix-or-default condition", () => {
    const probe = jobSteps(fullTree, "e2e").find(
      (s) => s.name === "Production-build probe (adapter-node CSP + headers)",
    );
    expect(probe.if).toBe(MATRIX_ONLY_IF);
    for (const mode of ["matrix", ""]) {
      expect(evaluateIf(probe.if, { mode })).toBe(true);
    }
    for (const mode of ["finalizer-self-test", "default-budget"]) {
      expect(evaluateIf(probe.if, { mode })).toBe(false);
    }
  });

  test("runs the boot-side steps in the diagnostic mode while the sibling jobs stay matrix-only", () => {
    for (const name of [
      "Record Compose observation start",
      "Boot API + web with Docker Compose",
      "Show Compose services and boot checkpoint",
      "BDD golden paths (generated from Gherkin features)",
    ]) {
      const step = jobSteps(fullTree, "e2e").find((s) => s.name === name);
      expect(step.if).toBe(BOOT_SIDE_IF);
      for (const [mode, expected] of [
        ["matrix", true],
        ["", true],
        ["finalizer-self-test", false],
        ["default-budget", true],
      ]) {
        expect(evaluateIf(step.if, { mode }), `${name} under ${JSON.stringify(mode)}`).toBe(
          expected,
        );
      }
    }
    for (const job of ["audit", "determinism", "mutation"]) {
      const condition = jobLevelIf(fullTree, job);
      expect(condition).toBe(MATRIX_ONLY_IF);
      expect(evaluateIf(condition, { mode: "default-budget" })).toBe(false);
      expect(evaluateIf(condition, { mode: "matrix" })).toBe(true);
    }
    expect(jobLevelIf(fullTree, "e2e")).toBe(null);
  });

  test("runs the spec suite on the exact fixed truth table: fixture mode never, matrix iff success, diagnostic iff a successful boot without cancellation", () => {
    const spec = jobSteps(fullTree, "e2e").find(
      (s) => s.name === "Spec suite across the browser matrix",
    );
    expect(spec.if).toBe(SPEC_IF);
    // mode, BDD outcome (success()), cancelled, boot outcome, expected
    const truthTable = [
      ["matrix", true, false, "success", true],
      ["matrix", false, false, "success", false],
      ["matrix", false, true, "success", false],
      ["", true, false, "success", true],
      ["", false, false, "success", false],
      ["", false, true, "success", false],
      // the fixture mode never runs the suites: no Compose boot exists there
      ["finalizer-self-test", true, false, "success", false],
      ["finalizer-self-test", false, false, "success", false],
      ["finalizer-self-test", false, true, "success", false],
      ["finalizer-self-test", true, false, "failure", false],
      // the diagnostic mode keeps collecting spec evidence regardless of the
      // BDD outcome, but only behind a successful boot and no cancellation
      ["default-budget", true, false, "success", true],
      ["default-budget", false, false, "success", true],
      ["default-budget", true, false, "failure", false],
      ["default-budget", false, false, "failure", false],
      ["default-budget", false, true, "success", false],
    ];
    for (const [mode, success, cancelled, bootOutcome, expected] of truthTable) {
      expect(
        evaluateIf(spec.if, { mode, success, cancelled, bootOutcome }),
        `spec suite for mode=${JSON.stringify(mode)} success=${success} cancelled=${cancelled} boot=${bootOutcome}`,
      ).toBe(expected);
    }
  });

  test("boots the diagnostic mode at exactly 100 requests per 60 seconds with the window left at the application default", () => {
    const boot = jobSteps(fullTree, "e2e").find(
      (s) => s.name === "Boot API + web with Docker Compose",
    );
    expect(boot.id).toBe("boot");
    const budget = boot.env.API_RATE_LIMIT_MAX;
    expect(budget).toMatch(/^\$\{\{ (.+) \}\}$/);
    const mapping = budget.slice(3, -3);
    expect(evaluateIf(mapping, { mode: "default-budget" })).toBe("100");
    for (const mode of ["matrix", "", "finalizer-self-test"]) {
      expect(evaluateIf(mapping, { mode }), `budget under ${JSON.stringify(mode)}`).toBe("100000");
    }
    // the 60 s window must stay the application default: nothing in the
    // workflow may set the window variable on any step or job
    const fullText = readFileSync(path.join(WORKFLOW_DIR, "full.yml"), "utf8");
    expect(fullText.includes("API_RATE_LIMIT_TIME_WINDOW_MS")).toBe(false);
    const jobEnv = child(jobNode(fullTree, "e2e"), "env");
    expect(childValue(jobEnv, "API_RATE_LIMIT_MAX")).toBe('"100000"');
  });

  test("wraps the bdd and spec suites in the workload wrapper with fixed window names before finalize", () => {
    const steps = jobSteps(fullTree, "e2e");
    const bdd = steps.find((s) => s.name === "BDD golden paths (generated from Gherkin features)");
    const spec = steps.find((s) => s.name === "Spec suite across the browser matrix");
    const finalizeIndex = steps.findIndex((s) => s.name === "Finalize Compose");
    expect(bdd.runLines).toEqual([
      'node scripts/compose-e2e-finalizer.mjs workload --name bdd -- xvfb-run -a -s "-screen 0 1920x1080x24 -nolisten tcp" pnpm -C apps/web e2e:bdd:ci',
    ]);
    expect(spec.runLines).toEqual([
      'node scripts/compose-e2e-finalizer.mjs workload --name spec -- xvfb-run -a -s "-screen 0 1920x1080x24 -nolisten tcp" pnpm -C apps/web e2e:ci',
    ]);
    const bddIndex = steps.findIndex((s) => s === bdd);
    const specIndex = steps.findIndex((s) => s === spec);
    expect(bddIndex).toBeLessThan(specIndex);
    expect(specIndex).toBeLessThan(finalizeIndex);
  });

  test("hands each suite child verbatim to the wrapper with no masking or suppression", () => {
    for (const tree of [prTree, fullTree]) {
      const steps = jobSteps(tree, "e2e");
      for (const [name, childTail] of [
        ["BDD golden paths (generated from Gherkin features)", "pnpm -C apps/web e2e:bdd:ci"],
        ["Spec suite across the browser matrix", "pnpm -C apps/web e2e:ci"],
      ]) {
        const step = steps.find((s) => s.name === name);
        const line = step.runLines.join("\n");
        expect(line, `${name} must run through the workload wrapper`).toContain("workload --name ");
        expect(line, `${name} keeps the xvfb child verbatim after the separator`).toContain(
          '-- xvfb-run -a -s "-screen 0 1920x1080x24 -nolisten tcp"',
        );
        expect(line.endsWith(childTail), `${name} keeps the suite command intact`).toBe(true);
        expect(line).not.toMatch(/\|\|\s*true|;\s*true/);
        // the PR gate keeps the default step condition; the Full workflow
        // gates BDD with the boot-side condition and spec with its own
        // diagnostic-aware condition
        const expectedIf = tree === prTree ? null : name.startsWith("BDD") ? BOOT_SIDE_IF : SPEC_IF;
        expect(step.if).toBe(expectedIf);
      }
    }
  });

  test("passes the compose-mode input to finalize through the env mapping only", () => {
    const finalize = jobSteps(fullTree, "e2e").find((s) => s.name === "Finalize Compose");
    expect(finalize.if).toBe("always()");
    expect(finalize.runLines).toEqual(["node scripts/compose-e2e-finalizer.mjs finalize"]);
    expect(finalize.env.COMPOSE_E2E_MODE).toBe("${{ github.event.inputs.compose-mode }}");
  });

  test("keeps workflow input interpolation out of every run block", () => {
    for (const job of ["e2e", "audit", "determinism", "mutation"]) {
      for (const s of jobSteps(fullTree, job)) {
        for (const line of s.runLines) {
          expect(line.includes("inputs."), `run line must not interpolate inputs: ${line}`).toBe(
            false,
          );
        }
      }
    }
  });

  test("skips the sibling jobs for the finalizer self-test value", () => {
    for (const job of ["audit", "determinism", "mutation"]) {
      expect(jobLevelIf(fullTree, job)).toBe(MATRIX_ONLY_IF);
    }
    expect(jobLevelIf(fullTree, "e2e")).toBe(null);
  });

  test("uploads the playwright report on failure outside the self-test fixture", () => {
    const upload = jobSteps(fullTree, "e2e").at(-1);
    expect(upload.name).toBe("Upload Playwright report on failure");
    expect(upload.if).toBe(UPLOAD_IF);
    expect(upload.uses.startsWith("actions/upload-artifact@")).toBe(true);
    // a failed diagnostic keeps its report for review; the self-test fixture
    // still gets nothing
    for (const [mode, expected] of [
      ["matrix", true],
      ["", true],
      ["finalizer-self-test", false],
      ["default-budget", true],
    ]) {
      expect(
        evaluateIf(upload.if, { mode, failure: true }),
        `upload under ${JSON.stringify(mode)}`,
      ).toBe(expected);
    }
  });

  test("runs only the finalize step under always and keeps the e2e job free of masking", () => {
    const steps = jobSteps(fullTree, "e2e");
    expect(steps.filter((s) => (s.if ?? "").includes("always()")).map((s) => s.name)).toEqual([
      "Finalize Compose",
    ]);
    const text = readFileSync(path.join(WORKFLOW_DIR, "full.yml"), "utf8");
    const e2eText = text.slice(text.indexOf("  e2e:"), text.indexOf("  audit:"));
    expect(e2eText.includes("continue-on-error")).toBe(false);
    expect(e2eText.includes("|| true")).toBe(false);
    expect(e2eText.includes("; true")).toBe(false);
    for (const s of steps) {
      for (const line of s.runLines) {
        if (s.name === "Validate compose-mode input") continue;
        expect(line).not.toMatch(/exit 0\s*$/);
      }
    }
  });

  test("keeps the pinned action set and permissions unchanged", () => {
    const uses = jobSteps(fullTree, "e2e")
      .map((s) => s.uses)
      .filter(Boolean)
      .sort();
    expect(uses).toEqual(PINNED_ACTIONS);
    const permissions = child(fullTree, "permissions");
    expect(childValue(permissions, "contents")).toBe("read");
  });
});
