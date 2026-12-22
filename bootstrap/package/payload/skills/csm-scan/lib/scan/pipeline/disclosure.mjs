// What the survey could not see, written into the dimensions it affects, so the
// artifact and the claim grader never present a partial search as a complete
// one (F-09, F-11, F-18, G2-01).

import { omittedByName } from "../shared/artifacts.mjs";

// Git facts are reported by these dimensions.
const GIT_DIMENSIONS = new Set(["git", "practices", "governance"]);

const EMPTY_SEARCH_SPACE = Object.freeze({
  supported: true,
  readable: true,
  complete: false,
  capped: false,
  error: false,
  malformed: false,
  ambiguous: false,
  filesInspected: 0,
  fileLimit: 0,
  bytesInspected: 0,
  byteLimit: 0,
  recordsInspected: 0,
  recordLimit: 0,
  omittedCount: 0,
});

function reasonsFor(entry, overview, hasOmittedName) {
  const reasons = [];
  // The file list feeds every dimension.
  if (overview.enumerationIncomplete) reasons.push("ENUMERATION_INCOMPLETE");
  if (overview.ignoreRulesUnread) reasons.push("IGNORE_RULES_UNREAD");
  if (overview.gitTrackedUnavailable) reasons.push("GIT_TRACKED_LIST_UNAVAILABLE");
  if (overview.gitError && GIT_DIMENSIONS.has(entry.dimension)) reasons.push("GIT_UNAVAILABLE");
  // Either the survey listed such a name, or the scanner found a hidden one.
  const reported = entry.findings?.diagnostics?.some(
    (diagnostic) => diagnostic?.reason === "UNREPRESENTABLE_PATH",
  );
  if (reported || (hasOmittedName && entry.findings?.searchSpace?.omittedCount > 0)) {
    reasons.push("UNREPRESENTABLE_PATH");
  }
  return reasons;
}

function disclose(entry, reasons) {
  const findings = entry.findings ?? {};
  const diagnostics = Array.isArray(findings.diagnostics) ? [...findings.diagnostics] : [];
  for (const reason of reasons) {
    if (diagnostics.some((diagnostic) => diagnostic?.reason === reason)) continue;
    diagnostics.push({ path: "repository", status: "unverified", reason, line: null });
  }
  return {
    ...entry,
    ...(entry.confidence === "unverified" ? {} : { confidence: "incomplete" }),
    ...(typeof entry.coverage === "number" ? { coverage: Math.min(entry.coverage, 99) } : {}),
    findings: {
      ...findings,
      searchSpace: {
        ...(findings.searchSpace ?? EMPTY_SEARCH_SPACE),
        supported: true,
        complete: false,
      },
      diagnostics,
    },
  };
}

export function discloseSurveyGaps(deep, overview) {
  const hasOmittedName = (overview.files ?? []).some(omittedByName);
  return deep.map((entry) => {
    const reasons = reasonsFor(entry, overview, hasOmittedName);
    return reasons.length > 0 ? disclose(entry, reasons) : entry;
  });
}
