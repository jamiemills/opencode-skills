"use strict";

import { posix } from "node:path";
import { buildClaim, buildEvidence, makeEvidenceId } from "./contracts.mjs";
import { redactText } from "./redact.mjs";

const CODE_RE = /\.(mjs|js|ts|py|go)$/;
const MODULE_SUFFIXES = [
  "",
  ".mjs",
  ".js",
  ".ts",
  ".cjs",
  "/index.mjs",
  "/index.js",
  "/index.ts",
  "/index.cjs",
];

function parentDir(path) {
  return path.includes("/") ? path.split("/").slice(0, -1).join("/") : ".";
}

function topDirs(files) {
  const counts = new Map();
  for (const file of files) {
    if (!CODE_RE.test(file)) continue;
    const dir = file.includes("/") ? file.split("/").slice(0, -1).join("/") : ".";
    if (dir === "." || dir.startsWith(".github")) continue;
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...counts.keys()].toSorted();
}

function representativeFile(files, dir) {
  return files.find((f) => f.startsWith(`${dir}/`) && CODE_RE.test(f)) ?? null;
}

// Map an import specifier to the repository file it names, or null. A match on
// the file name alone is not enough: "node/path" is not util/path.mjs.
function resolveImport(fileSet, goModules, fromPath, spec) {
  const fromDir = posix.dirname(fromPath);
  const first = (candidates) => candidates.find((c) => fileSet.has(c)) ?? null;
  if (fromPath.endsWith(".py")) {
    const [, dots, name] = /^(\.*)(.*)$/.exec(spec);
    const module = name.replaceAll(".", "/");
    // Inside a package an absolute import does not name a sibling; a script
    // directory or namespace package (no __init__.py) can.
    const inPackage = fileSet.has(posix.join(fromDir, "__init__.py"));
    const bases = dots
      ? [posix.join(fromDir, "../".repeat(dots.length - 1), module)]
      : [module, ...(inPackage ? [] : [posix.join(fromDir, module)])];
    return first(bases.flatMap((base) => [`${base}.py`, posix.join(base, "__init__.py")]));
  }
  if (fromPath.endsWith(".go")) {
    // Without a go.mod module prefix, "encoding/json" would name a local json/.
    for (const { dir: moduleDir, module } of goModules) {
      if (!spec.startsWith(`${module}/`)) continue;
      const target = posix.join(moduleDir, spec.slice(module.length + 1));
      for (const file of fileSet)
        if (file.endsWith(".go") && posix.dirname(file) === target) return file;
    }
    return null;
  }
  // A bare specifier names a builtin or a package, not a repository path.
  if (!spec.startsWith(".")) return null;
  const base = posix.join(fromDir, spec);
  const typescript = base.replace(/\.([cm]?)js$/, ".$1ts");
  return first([...MODULE_SUFFIXES.map((suffix) => `${base}${suffix}`), typescript]);
}

export function synthesize(extraction) {
  const { files, inventory, git } = extraction;
  const out = {
    capabilities: [],
    terms: [],
    ambiguities: [],
    workflows: [],
    contextHypotheses: [],
    seams: [],
    slices: [],
    ordering: [],
    claims: [],
    evidence: [],
    nodes: [],
    edges: [],
  };
  let seq = 0;
  const id = (slug) => `${slug}-${String((seq += 1)).padStart(4, "0")}`;
  const addClaim = (slug, spec, evidenceSpecs = []) => {
    const claimId = id(`cl-${slug}`);
    const evidenceIds = [];
    for (const evSpec of evidenceSpecs) {
      const record = buildEvidence({ claimId, ...evSpec });
      out.evidence.push(record);
      evidenceIds.push(record.id);
    }
    const claim = buildClaim({ id: claimId, ...spec, evidenceIds });
    out.claims.push(claim);
    return claim;
  };
  const dirs = topDirs(files);
  const dirSet = new Set(dirs);
  const fileSet = new Set(files);
  const importsByDir = new Map();
  const consumersByTarget = new Map();
  const seenImports = new Set();
  for (const consumer of inventory.consumers) {
    // Imports quoted in prose or data files are not dependencies.
    if (!CODE_RE.test(consumer.path)) continue;
    const targetFile = resolveImport(fileSet, inventory.goModules, consumer.path, consumer.key);
    if (!targetFile || targetFile === consumer.path) continue;
    const seen = `${consumer.path}\u0000${targetFile}`;
    if (seenImports.has(seen)) continue;
    seenImports.add(seen);
    const sites = consumersByTarget.get(targetFile) ?? [];
    sites.push(consumer);
    consumersByTarget.set(targetFile, sites);
    const fromDir = parentDir(consumer.path);
    const targetDir = parentDir(targetFile);
    if (!dirSet.has(fromDir) || !dirSet.has(targetDir) || targetDir === fromDir) continue;
    const key = `${fromDir}->${targetDir}`;
    importsByDir.set(key, (importsByDir.get(key) ?? 0) + 1);
  }

  // "lib/a" and "lib-a" flatten to the same id, as can two redacted names.
  const nodeIds = new Map();
  const usedNodeIds = new Set();
  for (const dir of dirs) {
    const base = redactText(`node-${dir.replaceAll("/", "-")}`);
    let nodeId = base;
    for (let n = 2; usedNodeIds.has(nodeId); n += 1) nodeId = `${base}-${n}`;
    usedNodeIds.add(nodeId);
    nodeIds.set(dir, nodeId);
  }

  for (const dir of dirs) {
    const repFile = representativeFile(files, dir);
    const inbound = [...importsByDir.entries()]
      .filter(([k]) => k.endsWith(`->${dir}`))
      .reduce((sum, [, n]) => sum + n, 0);
    const outbound = [...importsByDir.entries()]
      .filter(([k]) => k.startsWith(`${dir}->`))
      .reduce((sum, [, n]) => sum + n, 0);
    const classification =
      outbound > 0 && inbound === 0 ? "supporting" : inbound > 0 ? "core" : "isolated";
    const capClaim = addClaim(
      "capability",
      {
        claimKind: "capability",
        status: "observed",
        subject: dir,
        basis: "static_analysis",
        confidence: "medium",
        note: `classification ${classification}: inbound=${inbound} outbound=${outbound} cross-directory imports`,
      },
      repFile
        ? [
            {
              sourceKind: "walk",
              path: repFile,
              locator: `capability-dir:${dir}`,
              matchedKey: `${classification}`,
            },
          ]
        : [],
    );
    const hypothesis = addClaim(
      "context-hypothesis",
      {
        claimKind: "context_hypothesis",
        status: "inferred",
        subject: dir,
        basis: "static_analysis",
        confidence: "low",
        note: `directory cohesion suggests a bounded-context CANDIDATE; requires domain and ownership validation`,
      },
      repFile
        ? [
            {
              sourceKind: "walk",
              path: repFile,
              locator: `cohesion:${dir}`,
              matchedKey: "directory-cluster",
            },
          ]
        : [],
    );
    out.capabilities.push({
      dir,
      classification,
      inbound,
      outbound,
      claimId: capClaim.id,
      hypothesisId: hypothesis.id,
    });
    out.nodes.push({ id: nodeIds.get(dir), kind: "capability", label: dir });
    out.contextHypotheses.push(hypothesis);
  }

  for (const [key, count] of importsByDir.entries()) {
    const [from, to] = key.split("->");
    const relation = count >= 3 ? "conformist" : "upstream-downstream";
    const edgeClaim = addClaim(
      "relationship",
      {
        claimKind: "relationship",
        status: "inferred",
        subject: `${from} -> ${to}`,
        basis: "static_analysis",
        confidence: "medium",
        note: `${count} cross-directory import(s) suggest a ${relation} relationship`,
      },
      [
        {
          sourceKind: "import",
          path: files.find((f) => f.startsWith(`${from}/`)) ?? from,
          locator: `imports:${key}`,
          matchedKey: String(count),
        },
      ],
    );
    out.edges.push({
      source: nodeIds.get(from),
      target: nodeIds.get(to),
      relation,
    });
    out.workflows.push(edgeClaim);
  }

  const termLocations = new Map();
  for (const decl of inventory.declarations) {
    const list = termLocations.get(decl.name) ?? [];
    list.push(decl.path);
    termLocations.set(decl.name, list);
  }
  for (const [term, locations] of termLocations.entries()) {
    const uniqueDirs = [...new Set(locations.map((l) => l.split("/").slice(0, -1).join("/")))];
    if (uniqueDirs.length > 1) {
      const ambiguity = addClaim(
        "term-conflict",
        {
          claimKind: "term",
          status: "unverified",
          subject: term,
          basis: "static_analysis",
          confidence: "low",
          note: `same name declared in ${uniqueDirs.length} directories (${uniqueDirs.join(", ")}); recorded as explicit AMBIGUITY — may be one concept or competing meanings`,
        },
        [
          {
            sourceKind: "declaration",
            path: locations[0],
            locator: `term:${term}`,
            matchedKey: String(locations.length),
          },
        ],
      );
      out.ambiguities.push(ambiguity);
      out.terms.push({ term, locations, ambiguous: true });
    } else {
      out.terms.push({ term, locations, ambiguous: false });
    }
  }

  for (const decl of inventory.declarations) {
    const consumers = consumersByTarget.get(decl.path) ?? [];
    if (consumers.length === 0) continue;
    const seam = {
      id: id("seam"),
      subject: `${fileStem(decl.path)}.${decl.name}`,
      path: decl.path,
      consumerCount: consumers.length,
      enablingPoint: `exported symbol ${decl.name} in ${decl.path}`,
      observableBehavior: `consumers import it from ${consumers.length} site(s)`,
      sideEffects: inventory.events.some((e) => e.path === decl.path)
        ? "event emission observed in same module"
        : "none observed statically",
      redirectableSlice: `redirect the ${consumers.length} importer(s) of ${decl.name} to an alternative implementation`,
      rollbackOption: `restore original import paths (single-module revert; no data or schema change involved)`,
      claimId: null,
    };
    const seamClaim = addClaim(
      "seam",
      {
        claimKind: "seam",
        status: "inferred",
        subject: seam.subject,
        basis: "static_analysis",
        confidence: "medium",
        note: `enabling point with ${consumers.length} observable consumer(s)`,
      },
      [
        {
          sourceKind: "declaration",
          path: decl.path,
          locator: `export:${decl.name}`,
          matchedKey: `consumers:${consumers.length}`,
        },
      ],
    );
    seam.claimId = seamClaim.id;
    out.seams.push(seam);
  }

  const orderedSeams = [...out.seams].toSorted((a, b) => b.consumerCount - a.consumerCount);
  orderedSeams.forEach((seam, index) => {
    const sliceClaim = addClaim(
      "slice-ordering",
      {
        claimKind: "ordering",
        status: "inferred",
        subject: seam.subject,
        basis: "static_analysis",
        confidence: "low",
        note: `rank ${index + 1}; UNCERTAINTY: consumer-count ranking ignores runtime traffic and team ownership — validate before any refactor`,
      },
      [
        {
          sourceKind: "declaration",
          path: seam.path,
          locator: `order:${index + 1}`,
          matchedKey: seam.subject,
        },
      ],
    );
    out.slices.push(sliceClaim);
    out.ordering.push({ rank: index + 1, subject: seam.subject, claimId: sliceClaim.id });
  });

  if (git?.available) {
    const coupling = addClaim(
      "git-coupling",
      {
        claimKind: "workflow",
        status: "inferred",
        subject: "git-co-change",
        basis: "git_history",
        confidence: "medium",
        note: `${git.coChangePairs.length} co-change pair(s); strongest: ${
          git.coChangePairs
            .slice(0, 3)
            .map((p) => `${p.a}<->${p.b}(x${p.count})`)
            .join(", ") || "none"
        }`,
      },
      [
        {
          sourceKind: "git-log",
          path: git.coChangePairs[0]?.a ?? ".",
          locator: "git:co-change",
          matchedKey: String(git.commitCount),
        },
      ],
    );
    out.workflows.push(coupling);
  }

  return out;
}

function fileStem(path) {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.[^.]+$/, "");
}

export { makeEvidenceId };
