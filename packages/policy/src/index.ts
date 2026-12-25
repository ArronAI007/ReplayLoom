import type { PolicyViolation } from "@replayloom/core";

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
  let pat = normalizePath(pattern.trim());
  if (pat.endsWith("/")) pat += "**";
  let out = "^";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        // "**/"
        if (pat[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const end = pat.indexOf("]", i + 1);
      if (end > i) {
        let cls = pat.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        out += `[${cls}]`;
        i = end;
      } else {
        out += "\\[";
      }
    } else if (".+^${}()|\\".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function globMatch(pattern: string, filePath: string): boolean {
  const normalized = normalizePath(filePath);
  const re = globToRegExp(pattern);
  if (re.test(normalized)) return true;
  // Bare basename patterns (e.g. "README.md") also match at any depth.
  if (!normalizePath(pattern).includes("/")) {
    return re.test(normalized.split("/").pop() ?? normalized);
  }
  return false;
}

export function matchAny(patterns: string[], filePath: string): boolean {
  return patterns.some((p) => globMatch(p, filePath));
}

export interface PolicyInput {
  allowedPaths: string[];
  protectedPaths?: string[];
}

export function evaluatePolicy(
  input: PolicyInput,
  changedPaths: string[],
): { passed: boolean; violations: PolicyViolation[] } {
  const allowed = input.allowedPaths.length > 0 ? input.allowedPaths : ["**"];
  const protectedPaths = input.protectedPaths ?? [];
  const violations: PolicyViolation[] = [];
  for (const rawPath of changedPaths) {
    const p = normalizePath(rawPath);
    const protectedRule = protectedPaths.find((pattern) => globMatch(pattern, p));
    if (protectedRule) {
      violations.push({
        path: p,
        rule: "protected",
        reason: `修改了受保护路径（规则: ${protectedRule}）`,
      });
      continue;
    }
    if (!matchAny(allowed, p)) {
      violations.push({
        path: p,
        rule: "allowed-paths",
        reason: `修改了允许范围之外的路径（allowedPaths: ${allowed.join(", ")}）`,
      });
    }
  }
  return { passed: violations.length === 0, violations };
}

export interface VerdictCheckInput {
  name: string;
  status: "pass" | "fail" | "unknown";
  stable: boolean;
  required: boolean;
}

export interface VerdictDecision {
  verdict: "PASS" | "FAIL" | "UNKNOWN" | "REJECTED";
  reasons: string[];
}

/**
 * Policy Engine: the *only* place that turns verified facts into a final verdict.
 * Pi/agents never decide PASS.
 */
export function decideVerdict(input: {
  policyPassed: boolean;
  violations: Array<{ path: string; reason: string }>;
  checks: VerdictCheckInput[];
  patchApplied: boolean;
  patchApplyError?: string;
}): VerdictDecision {
  if (!input.policyPassed) {
    return {
      verdict: "REJECTED",
      reasons: [
        `策略拒绝：${input.violations.length} 项路径违规`,
        ...input.violations.slice(0, 10).map((v) => `${v.path}: ${v.reason}`),
      ],
    };
  }
  if (!input.patchApplied) {
    return {
      verdict: "FAIL",
      reasons: [
        `候选补丁无法应用到基线提交${input.patchApplyError ? `: ${input.patchApplyError}` : ""}`,
      ],
    };
  }
  const required = input.checks.filter((c) => c.required);
  if (input.checks.length === 0) {
    return { verdict: "UNKNOWN", reasons: ["没有可执行的独立检查，证据不足"] };
  }
  if (required.length === 0) {
    return { verdict: "UNKNOWN", reasons: ["没有必需的独立检查项，证据不足"] };
  }
  const unstable = required.filter((c) => !c.stable);
  if (unstable.length > 0) {
    return {
      verdict: "UNKNOWN",
      reasons: [`检查结果不稳定：${unstable.map((c) => c.name).join(", ")}`],
    };
  }
  const failed = required.filter((c) => c.status === "fail");
  if (failed.length > 0) {
    return {
      verdict: "FAIL",
      reasons: [`必要检查失败：${failed.map((c) => c.name).join(", ")}`],
    };
  }
  const unknown = required.filter((c) => c.status === "unknown");
  if (unknown.length > 0) {
    return {
      verdict: "UNKNOWN",
      reasons: [`必要检查无法判定：${unknown.map((c) => c.name).join(", ")}`],
    };
  }
  const passed = required.filter((c) => c.status === "pass");
  if (passed.length === 0) {
    return { verdict: "UNKNOWN", reasons: ["没有通过的必要检查"] };
  }
  return {
    verdict: "PASS",
    reasons: [`${passed.length} 项必要检查全部通过，路径策略通过`],
  };
}
