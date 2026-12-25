import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decideVerdict, evaluatePolicy, globMatch } from "@replayloom/policy";
import { ArtifactStore } from "@replayloom/artifact-store";
import { normalizeTaskInput } from "@replayloom/contracts";
import { makeGitRepo } from "./helpers";

describe("policy glob & verdict", () => {
  it("matches allowed and protected globs", () => {
    expect(globMatch("src/**", "src/a.ts")).toBe(true);
    expect(globMatch("src/**", "src/nested/a.ts")).toBe(true);
    expect(globMatch("*.md", "README.md")).toBe(true);
    expect(globMatch("*.md", "docs/README.md")).toBe(true);
    expect(globMatch("tests/**", "app.txt")).toBe(false);
    expect(globMatch("src/?bc.ts", "src/abc.ts")).toBe(true);

    const result = evaluatePolicy(
      { allowedPaths: ["src/**"], protectedPaths: ["src/secret/**"] },
      ["src/a.ts", "src/secret/key.txt", "README.md"],
    );
    expect(result.passed).toBe(false);
    expect(result.violations.map((v) => v.rule)).toEqual(["protected", "allowed-paths"]);
  });

  it("policy engine is the final verdict authority", () => {
    const pass = decideVerdict({
      policyPassed: true,
      violations: [],
      patchApplied: true,
      checks: [{ name: "test", status: "pass", stable: true, required: true }],
    });
    expect(pass.verdict).toBe("PASS");

    const rejected = decideVerdict({
      policyPassed: false,
      violations: [{ path: "x", reason: "no" }],
      patchApplied: true,
      checks: [{ name: "test", status: "pass", stable: true, required: true }],
    });
    expect(rejected.verdict).toBe("REJECTED");

    const unstable = decideVerdict({
      policyPassed: true,
      violations: [],
      patchApplied: true,
      checks: [{ name: "test", status: "unknown", stable: false, required: true }],
    });
    expect(unstable.verdict).toBe("UNKNOWN");

    const failed = decideVerdict({
      policyPassed: true,
      violations: [],
      patchApplied: true,
      checks: [
        { name: "test", status: "fail", stable: true, required: true },
        { name: "optional", status: "fail", stable: true, required: false },
      ],
    });
    expect(failed.verdict).toBe("FAIL");

    const optionalOnly = decideVerdict({
      policyPassed: true,
      violations: [],
      patchApplied: true,
      checks: [
        { name: "required", status: "pass", stable: true, required: true },
        { name: "optional", status: "fail", stable: true, required: false },
      ],
    });
    expect(optionalOnly.verdict).toBe("PASS");
  });
});

describe("artifact store", () => {
  it("is content-addressed and deduplicated", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-art-"));
    const store = new ArtifactStore(dir);
    const a = store.put("hello");
    const b = store.put("hello");
    const c = store.put("world");
    expect(a.sha256).toBe(b.sha256);
    expect(a.sha256).not.toBe(c.sha256);
    expect(store.getText(a.sha256)).toBe("hello");
    expect(store.has(c.sha256)).toBe(true);
    expect(store.has("0".repeat(64))).toBe(false);
  });
});

describe("task contract validation", () => {
  it("normalizes hidden tests, protects their paths and requires checks", () => {
    const { repo, base } = makeGitRepo();
    const baseInput = {
      goal: "do something",
      repo: { path: repo, baseCommit: base },
      acceptance: {
        commands: [{ name: "check", command: ["node", "-e", "process.exit(0)"] }],
      },
    };
    const ok = normalizeTaskInput(baseInput);
    expect(ok.ok).toBe(true);
    expect(ok.contract?.mode).toBe("agent");
    expect(ok.contract?.agent.adapter).toBe("pi");
    expect(ok.contract?.acceptance.repeat).toBe(2);

    const withHidden = normalizeTaskInput({
      ...baseInput,
      allowedPaths: ["src/**"],
      acceptance: {
        commands: [],
        hiddenTests: [
          {
            name: "hidden",
            files: [{ path: "tests/hidden.test.mjs", content: "console.log('hidden')" }],
            commands: [{ name: "hidden-test", command: ["node", "tests/hidden.test.mjs"] }],
          },
        ],
      },
    });
    expect(withHidden.ok).toBe(true);
    expect(withHidden.contract?.protectedPaths).toContain("tests/hidden.test.mjs");
    expect(withHidden.contract?.acceptance.repeat).toBe(2);

    const bad = normalizeTaskInput({
      ...baseInput,
      repo: { path: repo, baseCommit: "deadbeefdeadbeef" },
      acceptance: { commands: [] },
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join("\n")).toContain("无法解析基线提交");
    expect(bad.errors.join("\n")).toContain("至少需要一条验收命令");

    const patchMissing = normalizeTaskInput({
      ...baseInput,
      mode: "patch",
    });
    expect(patchMissing.ok).toBe(false);
    expect(patchMissing.errors.join("\n")).toContain("candidatePatch");
  });
});
