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
const UPLOAD_IF = `failure() && (${MATRIX_ONLY_IF})`;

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
  const step = { name: "", if: null, uses: null, runLines: [], env: {} };
  const named = node.content.match(/^- name:\s*(.*)$/);
  step.name = named ? named[1].trim() : node.content.replace(/^- /, "");
  for (const c of node.children) {
    const { key, value } = splitKv(c.content);
    if (c.content.startsWith("run:")) {
      if (/^(run:\s*[|>])/.test(c.content)) step.runLines = c.children.map((x) => x.content);
      else step.runLines = [value];
    } else if (key === "if") {
      step.if = value;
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
  test("declares the compose-mode dispatch choice with the two fixed options", () => {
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
      "finalizer-self-test",
    ]);
  });

  test("orders the e2e steps with checkout first, validation right after it, and finalize before the failure-only upload", () => {
    const names = jobSteps(fullTree, "e2e").map((s) => s.name);
    expect(names).toEqual([
      "Checkout",
      "Validate compose-mode input",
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
      "github.event.inputs.compose-mode != '' && github.event.inputs.compose-mode != 'matrix' && github.event.inputs.compose-mode != 'finalizer-self-test'",
    );
    expect(
      validate.runLines
        .join("\n")
        .includes("compose-mode must be one of: matrix, finalizer-self-test"),
    ).toBe(true);
    expect(validate.runLines.at(-1)).toBe("exit 1");
    expect(validate.runLines.join("\n").includes("inputs.")).toBe(false);
  });

  test("gates the matrix-only workload steps to the strict matrix-or-default condition", () => {
    const steps = jobSteps(fullTree, "e2e");
    for (const name of [
      "Production-build probe (adapter-node CSP + headers)",
      "Record Compose observation start",
      "Boot API + web with Docker Compose",
      "Show Compose services and boot checkpoint",
      "BDD golden paths (generated from Gherkin features)",
      "Spec suite across the browser matrix",
    ]) {
      expect(steps.find((s) => s.name === name).if).toBe(MATRIX_ONLY_IF);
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
