"use strict";

// T003 (pure policy): decide whether a run's missing trace is a failure. Kept
// dependency-free so it is trivially unit-tested. Its one side effect is the
// warning printed for an unrecognised CSM_TRACE_ENFORCE value.
//
// Policy precedence (a repo-controlled config file must NEVER be able to force
// enforcement off):
//   1. explicit flag --require-trace (required) / --no-require-trace (off)
//   2. CSM_TRACE_ENFORCE env (off | auto | required)
//   3. default: auto
//
// The env value is matched case-insensitively. An unrecognised value fails
// closed to `required`, with a warning, so a typo never weakens enforcement.
//
// Semantics:
//   off       -> never fail
//   required  -> fail unless the run produced >= 1 trace
//   auto      -> fail only when the run actually scheduled tracing (>= 1 hook
//                emitted) but produced none

export const TRACE_ENFORCEMENT_POLICIES = Object.freeze(["off", "auto", "required"]);
export const DEFAULT_TRACE_ENFORCEMENT = "auto";

export function resolveTracePolicy({
  flag = null,
  env = process.env,
  jevActive = false,
  warn = console.error,
} = {}) {
  // When Jev is opted in the layer is being trusted for advisory judgements, so
  // trace emission becomes strict (`required`) regardless of the softer default.
  // Only an explicit host-side `off` flag can still opt out.
  if (jevActive) return flag === "off" ? "off" : "required";
  if (flag === "required" || flag === "off") return flag;
  const raw = env?.CSM_TRACE_ENFORCE;
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "") return DEFAULT_TRACE_ENFORCEMENT;
  if (TRACE_ENFORCEMENT_POLICIES.includes(value)) return value;
  warn(
    `unrecognised CSM_TRACE_ENFORCE value "${raw}" (expected ${TRACE_ENFORCEMENT_POLICIES.join(" | ")}); enforcing "required"`,
  );
  return "required";
}

export function evaluateTraceGate({
  policy = DEFAULT_TRACE_ENFORCEMENT,
  scheduled = 0,
  matched = 0,
} = {}) {
  if (policy === "off") return Object.freeze({ enforce: false, ok: true, reason: "policy-off" });
  if (policy === "required")
    return matched >= 1
      ? Object.freeze({ enforce: true, ok: true, reason: "ok" })
      : Object.freeze({ enforce: true, ok: false, reason: "no-trace-for-run" });
  // auto
  if (scheduled < 1) return Object.freeze({ enforce: false, ok: true, reason: "not-scheduled" });
  return matched >= 1
    ? Object.freeze({ enforce: true, ok: true, reason: "ok" })
    : Object.freeze({ enforce: true, ok: false, reason: "no-trace-for-run" });
}

export default {
  TRACE_ENFORCEMENT_POLICIES,
  DEFAULT_TRACE_ENFORCEMENT,
  resolveTracePolicy,
  evaluateTraceGate,
};
