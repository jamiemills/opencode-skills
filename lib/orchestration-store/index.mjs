"use strict";

import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateProgressDocument as validateCanonicalProgressDocument } from "../../csm-orchestrate/lib/progress.mjs";

// T006 SQLite WAL durable coordination store.
//
// Driver decision (prerequisite spike, recorded in docs/config-inventory.md):
// the built-in `node:sqlite` DatabaseSync is the preferred driver — zero
// dependencies, WAL-capable, available without a flag since Node 22.13.
// When `node:sqlite` is unavailable (Node < 22.13, or a runtime without the
// builtin), the same store interface runs on a pure-JS single-process engine
// so the seam stays testable; multi-process durability requires the sqlite
// backend. The store INTERFACE is the contract; the driver is swappable.

export const STORE_SCHEMA_VERSION = 2;

const CURSOR_ID = /^cursor-[a-z0-9][a-z0-9-]{1,127}$/;
const RUN_ID = /^run-[a-z0-9][a-z0-9-]{1,127}$/;
const PROGRESS_ID = /^progress-[a-z0-9][a-z0-9-]{1,127}$/;
const PHASE_ID = /^phase-[a-z0-9][a-z0-9-]{1,127}$/;
const CHILD_RUN_ID = /^run-[a-z0-9][a-z0-9-]{1,127}$/;
const WORKER_ID = /^worker-[a-z0-9][a-z0-9-]{1,127}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const RESOLVED_OUTCOME = /^RESOLVED-[A-Z0-9-]+$/;
const INTENT_STATUSES = new Set(["dispatched", "completed", "failed", "cancelled"]);
const TERMINAL_RECORD_STATUS = new Map([
  ["VERIFIED", "completed"],
  ["completed", "completed"],
  ["REJECTED", "failed"],
  ["failed", "failed"],
  ["BLOCKED", "blocked"],
  ["blocked", "blocked"],
  ["REQUIRES_REVIEW", "blocked"],
  ["incomplete", "incomplete"],
]);

export class OrchestrationStoreError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = "OrchestrationStoreError";
    this.info = info;
  }
}

export class StoreClosedError extends OrchestrationStoreError {
  constructor() {
    super("orchestration store is closed");
    this.name = "StoreClosedError";
  }
}

export class CasMismatchError extends OrchestrationStoreError {
  constructor(info) {
    super(`cursor revision mismatch for ${info.cursorId}`, info);
    this.name = "CasMismatchError";
  }
}

export class StaleFenceError extends OrchestrationStoreError {
  constructor(info) {
    super(`stale fencing token for ${info.cursorId}`, info);
    this.name = "StaleFenceError";
  }
}

export class ApprovalAlreadyConsumedError extends OrchestrationStoreError {
  constructor(info) {
    super(`approval ${info.approvalId} was already consumed`, info);
    this.name = "ApprovalAlreadyConsumedError";
  }
}

export class DuplicateIdempotencyError extends OrchestrationStoreError {
  constructor(info) {
    super(`idempotency key ${info.key} already recorded`, info);
    this.name = "DuplicateIdempotencyError";
  }
}

export class MonotonicTerminalError extends OrchestrationStoreError {
  constructor(info) {
    super(`terminal record ${info.receiptId ?? info.reconciliationId} cannot be overwritten`, info);
    this.name = "MonotonicTerminalError";
  }
}

export class ReconciliationRequiredError extends OrchestrationStoreError {
  constructor(info) {
    super(`reconciliation required before dispatch for ${info.childRunId}`, info);
    this.name = "ReconciliationRequiredError";
  }
}

export class IntentResolutionError extends OrchestrationStoreError {
  constructor(info) {
    super(`dispatch intent ${info.intentId} cannot be resolved to ${info.status}`, info);
    this.name = "IntentResolutionError";
  }
}

export class WorkerLeaseError extends OrchestrationStoreError {
  constructor(info) {
    super(
      info.reason === "expired"
        ? `worker lease for ${info.workerId} has expired`
        : `worker lease for ${info.workerId} is held until ${info.heldUntil}`,
      info,
    );
    this.name = "WorkerLeaseError";
  }
}

let cachedDriver;

export function resolveSqliteDriver() {
  if (cachedDriver) return cachedDriver;
  const require = createRequire(import.meta.url);
  try {
    const sqlite = require("node:sqlite");
    if (sqlite && typeof sqlite.DatabaseSync === "function") {
      cachedDriver = { available: true, module: "node:sqlite", DatabaseSync: sqlite.DatabaseSync };
      return cachedDriver;
    }
  } catch {
    // Unavailable (Node < 22.13 or builtin disabled): fall through.
  }
  cachedDriver = { available: false, module: null, DatabaseSync: null };
  return cachedDriver;
}

// Column whitelists double as the migration-v1 table registry. Identifiers are
// only ever interpolated from this map; values are always bound parameters.
const TABLES = {
  schema_version: { pk: "version", autoPk: true, columns: ["version"] },
  cursors: {
    pk: "cursor_id",
    columns: [
      "cursor_id",
      "run_id",
      "phase_id",
      "revision",
      "state",
      "child_run_id",
      "attempt",
      "idempotency_key",
      "updated_at",
      "document",
    ],
  },
  fencing_tokens: {
    pk: "token_id",
    autoPk: true,
    columns: ["token_id", "cursor_id", "run_id", "token", "issued_at"],
  },
  approvals: { pk: "approval_id", columns: ["approval_id", "consumed_at", "consumed_by_cursor"] },
  idempotency: { pk: "key", columns: ["key", "cursor_id", "created_at"] },
  dispatch_intents: {
    pk: "intent_id",
    columns: [
      "intent_id",
      "cursor_id",
      "child_run_id",
      "fencing_token",
      "status",
      "created_at",
      "resolved_at",
    ],
  },
  events: {
    pk: "sequence",
    autoPk: true,
    columns: ["sequence", "cursor_id", "event_type", "payload", "occurred_at"],
  },
  terminal_receipts: {
    pk: "receipt_id",
    columns: ["receipt_id", "run_id", "phase_id", "status", "payload", "published_at"],
  },
  reconciliations: {
    pk: "reconciliation_id",
    columns: ["reconciliation_id", "child_run_id", "outcome", "resolved_at", "details"],
  },
  worker_leases: {
    pk: "worker_id",
    columns: [
      "worker_id",
      "run_id",
      "task_id",
      "attempt",
      "state",
      "fencing_token",
      "lease_token",
      "heartbeat_at",
      "acquired_at",
      "expires_at",
      "released_at",
    ],
  },
  child_attempts: {
    pk: "attempt_id",
    columns: [
      "attempt_id",
      "logical_key",
      "request_digest",
      "parent_run_id",
      "child_run_id",
      "phase_id",
      "attempt",
      "capability_digest",
      "contract_digest",
      "handler_digest",
      "receipt_schema_digest",
      "evidence_schema_digest",
      "config_digest",
      "side_effect_class",
      "dispatch_intent_id",
      "state",
      "response",
      "created_at",
      "completed_at",
    ],
  },
};

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS cursors (
  cursor_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  child_run_id TEXT,
  attempt INTEGER DEFAULT 0,
  idempotency_key TEXT,
  updated_at TEXT NOT NULL,
  document TEXT NOT NULL,
  UNIQUE(cursor_id)
);
CREATE TABLE IF NOT EXISTS fencing_tokens (
  token_id INTEGER PRIMARY KEY AUTOINCREMENT,
  cursor_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  token INTEGER NOT NULL,
  issued_at TEXT NOT NULL,
  UNIQUE(cursor_id)
);
CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  consumed_at TEXT,
  consumed_by_cursor TEXT,
  UNIQUE(approval_id)
);
CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  cursor_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_intents (
  intent_id TEXT PRIMARY KEY,
  cursor_id TEXT NOT NULL,
  child_run_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  cursor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS terminal_receipts (
  receipt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL,
  published_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reconciliations (
  reconciliation_id TEXT PRIMARY KEY,
  child_run_id TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'UNKNOWN',
  resolved_at TEXT,
  details TEXT
);
CREATE TABLE IF NOT EXISTS child_attempts (
  attempt_id TEXT PRIMARY KEY,
  logical_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  parent_run_id TEXT NOT NULL,
  child_run_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  capability_digest TEXT NOT NULL,
  contract_digest TEXT NOT NULL,
  handler_digest TEXT NOT NULL,
  receipt_schema_digest TEXT NOT NULL,
  evidence_schema_digest TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  side_effect_class TEXT NOT NULL,
  dispatch_intent_id TEXT,
  state TEXT NOT NULL,
  response TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(logical_key, attempt)
);
CREATE INDEX IF NOT EXISTS idx_events_cursor ON events(cursor_id);
CREATE INDEX IF NOT EXISTS idx_terminal_receipts_run ON terminal_receipts(run_id);
CREATE INDEX IF NOT EXISTS idx_reconciliations_child ON reconciliations(child_run_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_intents_cursor ON dispatch_intents(cursor_id);
CREATE INDEX IF NOT EXISTS idx_child_attempts_key ON child_attempts(logical_key);
CREATE INDEX IF NOT EXISTS idx_child_attempts_child ON child_attempts(child_run_id);
`;

const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS worker_leases (
  worker_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  fencing_token INTEGER NOT NULL DEFAULT 1,
  lease_token TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  UNIQUE(worker_id)
);
CREATE INDEX IF NOT EXISTS idx_worker_leases_run ON worker_leases(run_id);
CREATE INDEX IF NOT EXISTS idx_worker_leases_state ON worker_leases(state);
`;

const MIGRATIONS = [
  { version: 1, sql: MIGRATION_V1 },
  { version: 2, sql: MIGRATION_V2 },
];

function table(name) {
  const def = TABLES[name];
  if (!def) throw new OrchestrationStoreError(`unknown table ${name}`);
  return def;
}

function assertBindable(row, name) {
  const def = table(name);
  for (const column of Object.keys(row)) {
    if (!def.columns.includes(column))
      throw new OrchestrationStoreError(`unknown column ${name}.${column}`);
  }
}

function sqliteBusy(error) {
  return /SQLITE_BUSY|database is locked/i.test(String(error?.message ?? error));
}

function createSqliteEngine({ databasePath, synchronous = "FULL", busyTimeoutMs = 5000 }) {
  const { DatabaseSync } = resolveSqliteDriver();
  const db = new DatabaseSync(databasePath);
  const statements = new Map();
  let depth = 0;

  db.exec(`PRAGMA busy_timeout=${Number(busyTimeoutMs)}`);
  if (databasePath !== ":memory:") {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec(`PRAGMA synchronous=${synchronous === "NORMAL" ? "NORMAL" : "FULL"}`);
  } else {
    db.exec("PRAGMA synchronous=FULL");
  }
  db.exec("PRAGMA foreign_keys=ON");

  const prepare = (sql) => {
    let statement = statements.get(sql);
    if (!statement) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };

  const engine = {
    backend: "sqlite",

    migrate() {
      // Bootstrap the version ledger before reading it; the table itself is
      // idempotent DDL so concurrent openers converge on the same shape.
      db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)");
      engine.transaction(() => {
        const row = db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_version").get();
        const applied = Number(row?.v ?? 0);
        for (const migration of MIGRATIONS) {
          if (migration.version <= applied) continue;
          db.exec(migration.sql);
          // Idempotent under concurrent first-open: a racing opener that already
          // recorded this version must not fail the whole migration.
          db.prepare("INSERT OR IGNORE INTO schema_version (version) VALUES (?)").run(
            migration.version,
          );
        }
      });
      return engine.currentVersion();
    },

    currentVersion() {
      const row = db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_version").get();
      return Number(row?.v ?? 0);
    },

    transaction(fn) {
      if (depth > 0) return fn();
      let attempts = 0;
      for (;;) {
        try {
          db.exec("BEGIN IMMEDIATE");
        } catch (error) {
          attempts += 1;
          if (sqliteBusy(error) && attempts < 8) continue;
          throw error;
        }
        break;
      }
      depth += 1;
      try {
        const result = fn();
        depth -= 1;
        db.exec("COMMIT");
        return result;
      } catch (error) {
        depth -= 1;
        try {
          db.exec("ROLLBACK");
        } catch {
          // Connection may already be unwinding; surface the original error.
        }
        throw error;
      }
    },

    insert(name, row) {
      assertBindable(row, name);
      const def = table(name);
      const columns = Object.keys(row);
      const sql = `INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns
        .map(() => "?")
        .join(", ")})`;
      const result = prepare(sql).run(...columns.map((column) => row[column]));
      const lastId = def.autoPk ? Number(result.lastInsertRowid) : row[def.pk];
      return { lastId };
    },

    get(name, key) {
      const def = table(name);
      const row = prepare(`SELECT * FROM ${name} WHERE ${def.pk} = ?`).get(key);
      return row ? normalizeRow(row) : null;
    },

    updateWhere(name, where, patch) {
      assertBindable(where, name);
      assertBindable(patch, name);
      const whereColumns = Object.keys(where);
      if (!whereColumns.length)
        throw new OrchestrationStoreError("updateWhere requires a predicate");
      const patchColumns = Object.keys(patch);
      if (!patchColumns.length) return 0;
      const sql =
        `UPDATE ${name} SET ${patchColumns.map((c) => `${c} = ?`).join(", ")} ` +
        `WHERE ${whereColumns.map((c) => `${c} = ?`).join(" AND ")}`;
      const result = prepare(sql).run(
        ...patchColumns.map((c) => patch[c]),
        ...whereColumns.map((c) => where[c]),
      );
      return Number(result.changes);
    },

    selectWhere(name, where) {
      assertBindable(where, name);
      const def = table(name);
      const columns = Object.keys(where);
      const clauses = columns.length
        ? ` WHERE ${columns.map((c) => `${c} = ?`).join(" AND ")}`
        : "";
      const rows = prepare(`SELECT * FROM ${name}${clauses} ORDER BY ${def.pk} ASC`).all(
        ...columns.map((c) => where[c]),
      );
      return rows.map(normalizeRow);
    },

    journalMode() {
      const row = db.prepare("PRAGMA journal_mode").get();
      return String(row?.journal_mode ?? row?.journalMode ?? "unknown");
    },

    backup(targetPath) {
      // VACUUM INTO writes a consistent, self-contained snapshot; it cannot
      // run inside a transaction and refuses to clobber an existing file.
      db.prepare("VACUUM INTO ?").run(targetPath);
    },

    close() {
      db.close();
    },
  };

  return engine;
}

function createMemoryJsEngine() {
  const tables = new Map(Object.keys(TABLES).map((name) => [name, new Map()]));
  const counters = new Map();
  let depth = 0;
  let closed = false;
  // Inverse operations for the open transaction, newest last.
  let undo = null;

  const rows = (name) => {
    const t = tables.get(name);
    if (!t) throw new OrchestrationStoreError(`unknown table ${name}`);
    return t;
  };

  const engine = {
    backend: "memory-js",

    migrate() {
      const applied = rows("schema_version");
      const current = Math.max(0, ...[...applied.keys()].map(Number));
      for (const migration of MIGRATIONS) {
        if (migration.version <= current) continue;
        applied.set(migration.version, { version: migration.version });
      }
      return engine.currentVersion();
    },

    currentVersion() {
      const applied = rows("schema_version");
      return Math.max(0, ...[...applied.keys()].map(Number));
    },

    transaction(fn) {
      // Matches the sqlite engine: a throw rolls back the whole outermost
      // transaction. Store operations are synchronous, so nothing interleaves.
      if (depth > 0) return fn();
      depth += 1;
      undo = [];
      try {
        return fn();
      } catch (error) {
        for (const revert of undo.toReversed()) revert();
        throw error;
      } finally {
        undo = null;
        depth -= 1;
      }
    },

    insert(name, row) {
      assertBindable(row, name);
      const def = table(name);
      const record = { ...row };
      if (def.autoPk && record[def.pk] === undefined) {
        const previous = counters.get(name) ?? 0;
        const next = previous + 1;
        counters.set(name, next);
        undo?.push(() => counters.set(name, previous));
        record[def.pk] = next;
      }
      const key = record[def.pk];
      if (rows(name).has(key))
        throw new OrchestrationStoreError(`constraint failed: ${name}.${def.pk} exists`);
      rows(name).set(key, record);
      undo?.push(() => rows(name).delete(key));
      return { lastId: key };
    },

    get(name, key) {
      const record = rows(name).get(key);
      return record ? { ...record } : null;
    },

    updateWhere(name, where, patch) {
      let changes = 0;
      for (const [key, record] of rows(name)) {
        const matches = Object.entries(where).every(([column, value]) => record[column] === value);
        if (!matches) continue;
        rows(name).set(key, { ...record, ...patch });
        undo?.push(() => rows(name).set(key, record));
        changes += 1;
      }
      return changes;
    },

    selectWhere(name, where) {
      const result = [];
      for (const record of rows(name).values()) {
        if (Object.entries(where).every(([column, value]) => record[column] === value))
          result.push({ ...record });
      }
      return result;
    },

    journalMode() {
      return "memory";
    },

    backup(targetPath) {
      const snapshot = {
        schema: "csm-orchestration-store-backup/1",
        backend: "memory-js",
        schemaVersion: engine.currentVersion(),
        createdAt: new Date().toISOString(),
        tables: Object.fromEntries(
          [...tables.entries()].map(([name, tableRows]) => [name, [...tableRows.values()]]),
        ),
      };
      fs.writeFileSync(targetPath, JSON.stringify(snapshot));
    },

    close() {
      closed = true;
      tables.clear();
    },

    isClosed() {
      return closed;
    },
  };

  return engine;
}

function normalizeRow(row) {
  const copy = {};
  for (const [key, value] of Object.entries(row)) copy[key] = value === undefined ? null : value;
  return copy;
}

function fail(message) {
  throw new OrchestrationStoreError(message);
}

function assertCanonical(value, pattern, label) {
  if (!pattern.test(String(value ?? ""))) fail(`${label} is not canonical`);
}

function assertNonEmptyString(value, label, maxLength = 512) {
  if (typeof value !== "string" || !value.length || value.length > maxLength)
    fail(`${label} must be a non-empty string`);
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    return fail(`${label} is not valid JSON`);
  }
}

function terminalRecordStatus(receipt) {
  const { outcome } = receipt;
  const declared = outcome && typeof outcome === "object" ? outcome.status : outcome;
  // A declared but non-string status fails closed; statuses must not override it.
  if (outcome !== null && declared !== undefined && typeof declared !== "string") return "blocked";
  const raw =
    (typeof declared === "string" ? declared : null) ??
    (Array.isArray(receipt.statuses) ? receipt.statuses[0] : null);
  return TERMINAL_RECORD_STATUS.get(raw) ?? "blocked";
}

// A resolved reconciliation is never rewritten: a later UNKNOWN for the same
// child opens `recon:<childRunId>:<n>`, and the highest generation is current.
const reconciliationGeneration = (row) =>
  Number(row.reconciliation_id.slice(`recon:${row.child_run_id}:`.length) || 1);

function childAttemptFromRow(row) {
  if (!row) return null;
  return {
    schema: "csm-orchestrate-child-attempt/1",
    attemptId: row.attempt_id,
    logicalKey: row.logical_key,
    requestDigest: row.request_digest,
    parentRunId: row.parent_run_id,
    childRunId: row.child_run_id,
    phaseId: row.phase_id,
    attempt: Number(row.attempt),
    capabilityDigest: row.capability_digest,
    contractDigest: row.contract_digest,
    handlerDigest: row.handler_digest,
    receiptSchemaDigest: row.receipt_schema_digest,
    evidenceSchemaDigest: row.evidence_schema_digest,
    configDigest: row.config_digest,
    sideEffectClass: row.side_effect_class,
    dispatchIntentId: row.dispatch_intent_id,
    state: row.state,
    response: row.response === null ? null : parseJson(row.response, "child attempt response"),
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

const statOf = (file) => fs.statSync(file, { throwIfNoEntry: false, bigint: true });
const canonicalPath = (file) => path.join(fs.realpathSync(path.dirname(file)), path.basename(file));

// True when `target` names the database or a sidecar, including through a
// symlinked directory, a symlink, a hard link or a case-insensitive spelling.
function isDatabaseFile(target, databasePath) {
  const targetStat = statOf(target);
  return ["", "-wal", "-shm", "-journal"].some((suffix) => {
    const file = `${path.resolve(databasePath)}${suffix}`;
    if (canonicalPath(target) === canonicalPath(file)) return true;
    const fileStat = targetStat && statOf(file);
    return Boolean(fileStat && fileStat.dev === targetStat.dev && fileStat.ino === targetStat.ino);
  });
}

export function createSqliteStore(options = {}) {
  const mode = options.mode === "memory" ? "memory" : "wal";
  const driverPreference =
    options.driver === "memory-js"
      ? "memory-js"
      : options.driver === "node-sqlite"
        ? "node-sqlite"
        : "auto";
  const driver = resolveSqliteDriver();
  const now =
    typeof options.now === "function" ? () => options.now() : () => new Date().toISOString();

  let engineBackend;
  let databasePath = null;
  if (!driver.available) {
    if (driverPreference === "memory-js" || mode === "memory") {
      engineBackend = createMemoryJsEngine();
    } else {
      throw new OrchestrationStoreError(
        "node:sqlite unavailable; durable WAL mode requires Node >= 22.13. Use mode:'memory' or driver:'memory-js' for non-durable testing.",
      );
    }
  } else if (driverPreference === "memory-js") {
    engineBackend = createMemoryJsEngine();
  } else if (mode === "memory") {
    engineBackend = createSqliteEngine({ ...options, databasePath: ":memory:" });
  } else {
    databasePath =
      options.databasePath ??
      path.join(os.tmpdir(), `csm-orchestration-${process.pid}-${randomUUID()}.db`);
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    engineBackend = createSqliteEngine({ databasePath, ...options });
  }
  const schemaVersion = engineBackend.migrate();

  let closed = false;
  const guard = () => {
    if (closed || engineBackend.isClosed?.()) throw new StoreClosedError();
  };

  const appendEventTx = (cursorId, eventType, payload) => {
    const occurredAt = now();
    let encoded;
    try {
      encoded = JSON.stringify(payload ?? {});
    } catch {
      return fail("event payload is not JSON-serializable");
    }
    const { lastId } = engineBackend.insert("events", {
      cursor_id: cursorId,
      event_type: eventType,
      payload: encoded,
      occurred_at: occurredAt,
    });
    return { sequence: Number(lastId), cursorId, eventType, occurredAt };
  };

  const fencingRow = (cursorId) =>
    engineBackend.selectWhere("fencing_tokens", { cursor_id: cursorId })[0] ?? null;

  const reconciliationRow = (childRunId) =>
    engineBackend
      .selectWhere("reconciliations", { child_run_id: childRunId })
      .toSorted((a, b) => reconciliationGeneration(a) - reconciliationGeneration(b))
      .at(-1) ?? null;

  const store = {
    backend: engineBackend.backend,
    databasePath,
    schemaVersion,

    getBackendInfo() {
      return {
        backend: engineBackend.backend,
        journalMode: engineBackend.journalMode(),
        databasePath,
        schemaVersion: engineBackend.currentVersion(),
        durable: engineBackend.backend === "sqlite" && databasePath !== null,
      };
    },

    async saveCursor(cursor, saveOptions = {}) {
      guard();
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor))
        fail("cursor document is required");
      assertCanonical(cursor.cursorId, CURSOR_ID, "cursorId");
      assertCanonical(cursor.runId, RUN_ID, "runId");
      assertCanonical(cursor.phaseId, PHASE_ID, "phaseId");
      if (cursor.childRunId !== undefined && cursor.childRunId !== null)
        assertCanonical(cursor.childRunId, CHILD_RUN_ID, "childRunId");

      const { revision: cursorRevision, fencingToken: cursorFence, ...document } = cursor;
      const expectedRevision = saveOptions.expectedRevision ?? cursorRevision;
      const providedToken = saveOptions.fencingToken ?? cursorFence;
      const updatedAt = now();

      return engineBackend.transaction(() => {
        const existing = engineBackend.get("cursors", cursor.cursorId);
        const currentRevision = Number(existing?.revision ?? 0);
        if (expectedRevision !== undefined && expectedRevision !== currentRevision)
          throw new CasMismatchError({
            cursorId: cursor.cursorId,
            expectedRevision,
            currentRevision,
          });
        const fence = fencingRow(cursor.cursorId);
        // Once a cursor is claimed, only the holder of the issued token writes it.
        if (fence && providedToken !== Number(fence.token))
          throw new StaleFenceError({
            cursorId: cursor.cursorId,
            providedToken: providedToken ?? null,
            currentToken: Number(fence.token),
          });
        const nextRevision = currentRevision + 1;
        const row = {
          cursor_id: cursor.cursorId,
          run_id: cursor.runId,
          phase_id: cursor.phaseId,
          revision: nextRevision,
          state: String(cursor.checkpointState ?? cursor.routeState ?? "unknown"),
          child_run_id: cursor.childRunId ?? null,
          attempt: Number(cursor.attempt ?? 0),
          idempotency_key: cursor.idempotencyKey ?? null,
          updated_at: updatedAt,
          document: JSON.stringify(document),
        };
        if (existing) engineBackend.updateWhere("cursors", { cursor_id: row.cursor_id }, row);
        else engineBackend.insert("cursors", row);
        appendEventTx(cursor.cursorId, "cursor-saved", { revision: nextRevision });
        return { ...document, cursorId: cursor.cursorId };
      });
    },

    async loadCursor(cursorId) {
      guard();
      assertCanonical(cursorId, CURSOR_ID, "cursorId");
      const row = engineBackend.get("cursors", cursorId);
      return row ? parseJson(row.document, "cursor document") : null;
    },

    async saveProgress(progress, saveOptions = {}) {
      guard();
      if (!progress || progress.schema !== "csm-progress/1") fail("progress document is required");
      validateCanonicalProgressDocument(progress);
      assertCanonical(progress.runId, RUN_ID, "runId");
      assertCanonical(progress.progressId, PROGRESS_ID, "progressId");
      if (!Number.isInteger(progress.revision) || progress.revision < 0)
        fail("progress revision must be a non-negative integer");
      const cursorId = `progress:${progress.progressId}`;
      const expectedRevision = saveOptions.expectedRevision ?? progress.revision - 1;
      const providedToken = saveOptions.fencingToken ?? null;
      return engineBackend.transaction(() => {
        const rows = engineBackend
          .selectWhere("events", { cursor_id: cursorId })
          .filter((row) => row.event_type === "progress-snapshot")
          .toSorted((a, b) => Number(b.sequence) - Number(a.sequence));
        const current = rows[0] ? parseJson(rows[0].payload, "progress snapshot") : null;
        const currentRevision = Number(current?.revision ?? 0);
        if (expectedRevision !== currentRevision)
          throw new CasMismatchError({ cursorId, expectedRevision, currentRevision });
        const fence = fencingRow(cursorId);
        if (fence && providedToken === null)
          throw new StaleFenceError({
            cursorId,
            providedToken: null,
            currentToken: Number(fence.token),
          });
        if (providedToken !== null && (!Number.isInteger(providedToken) || providedToken < 1))
          throw new StaleFenceError({
            cursorId,
            providedToken,
            currentToken: Number(fence?.token ?? 1),
          });
        if (providedToken !== null && fence && providedToken < Number(fence.token))
          throw new StaleFenceError({ cursorId, providedToken, currentToken: Number(fence.token) });
        if (providedToken !== null && !fence)
          engineBackend.insert("fencing_tokens", {
            cursor_id: cursorId,
            run_id: progress.runId,
            token: providedToken,
            issued_at: now(),
          });
        else if (providedToken !== null && providedToken > Number(fence.token))
          engineBackend.updateWhere(
            "fencing_tokens",
            { cursor_id: cursorId },
            { token: providedToken, issued_at: now() },
          );
        if (progress.revision !== currentRevision + 1)
          fail("progress revision must advance exactly once");
        appendEventTx(cursorId, "progress-snapshot", progress);
        return { ...progress };
      });
    },

    peekFencingToken(cursorId) {
      guard();
      const fence = fencingRow(cursorId);
      return fence ? Number(fence.token) : null;
    },
    async loadProgress(progressId, loadOptions = {}) {
      guard();
      assertCanonical(progressId, PROGRESS_ID, "progressId");
      const rows = engineBackend
        .selectWhere("events", { cursor_id: `progress:${progressId}` })
        .filter((row) => row.event_type === "progress-snapshot")
        .toSorted((a, b) => Number(b.sequence) - Number(a.sequence));
      if (!rows[0]) return null;
      const progress = parseJson(rows[0].payload, "progress snapshot");
      validateCanonicalProgressDocument(progress);
      assertCanonical(progress.progressId, PROGRESS_ID, "progressId");
      if (progress.progressId !== progressId) fail("progressId does not match lookup key");
      const fence = fencingRow(`progress:${progressId}`);
      const providedToken = loadOptions.fencingToken ?? null;
      if (fence && providedToken === null)
        throw new StaleFenceError({
          cursorId: `progress:${progressId}`,
          providedToken: null,
          currentToken: Number(fence.token),
        });
      if (
        providedToken !== null &&
        (!Number.isInteger(providedToken) || providedToken < Number(fence?.token ?? 1))
      )
        throw new StaleFenceError({
          cursorId: `progress:${progressId}`,
          providedToken,
          currentToken: Number(fence?.token ?? 1),
        });
      return progress;
    },

    async listCursorIds(runId) {
      guard();
      if (runId !== undefined) assertCanonical(runId, RUN_ID, "runId");
      const rows = engineBackend.selectWhere(
        "cursors",
        runId === undefined ? {} : { run_id: runId },
      );
      return rows.map((row) => row.cursor_id);
    },

    async getCursorMeta(cursorId) {
      guard();
      assertCanonical(cursorId, CURSOR_ID, "cursorId");
      const row = engineBackend.get("cursors", cursorId);
      if (!row) return null;
      const fence = fencingRow(cursorId);
      return {
        cursorId,
        revision: Number(row.revision),
        fencingToken: fence ? Number(fence.token) : null,
        updatedAt: row.updated_at,
      };
    },

    async claimCursor(cursorId, expectedRevision, meta = {}) {
      guard();
      assertCanonical(cursorId, CURSOR_ID, "cursorId");
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0)
        fail("expectedRevision must be a non-negative integer");
      const claimedAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("cursors", cursorId);
        if (!existing && !(meta.runId && meta.phaseId))
          throw new OrchestrationStoreError(`unknown cursor ${cursorId}; runId/phaseId required`, {
            cursorId,
          });
        const currentRevision = Number(existing?.revision ?? 0);
        if (expectedRevision !== currentRevision)
          throw new CasMismatchError({ cursorId, expectedRevision, currentRevision });
        const fence = fencingRow(cursorId);
        const token = Number(fence?.token ?? 0) + 1;
        if (fence) {
          engineBackend.updateWhere(
            "fencing_tokens",
            { cursor_id: cursorId },
            { token, issued_at: claimedAt },
          );
        } else {
          engineBackend.insert("fencing_tokens", {
            cursor_id: cursorId,
            run_id: existing?.run_id ?? meta.runId,
            token,
            issued_at: claimedAt,
          });
        }
        const nextRevision = currentRevision + 1;
        if (existing) {
          engineBackend.updateWhere(
            "cursors",
            { cursor_id: cursorId },
            { revision: nextRevision, updated_at: claimedAt },
          );
        } else {
          engineBackend.insert("cursors", {
            cursor_id: cursorId,
            run_id: meta.runId,
            phase_id: meta.phaseId,
            revision: nextRevision,
            state: meta.state ?? "claimed",
            child_run_id: meta.childRunId ?? null,
            attempt: Number(meta.attempt ?? 0),
            idempotency_key: meta.idempotencyKey ?? null,
            updated_at: claimedAt,
            document: JSON.stringify(
              meta.document ?? { cursorId, runId: meta.runId, phaseId: meta.phaseId },
            ),
          });
        }
        appendEventTx(cursorId, "cursor-claimed", { revision: nextRevision, fencingToken: token });
        return { cursorId, revision: nextRevision, fencingToken: token };
      });
    },

    async consumeApproval(approvalId, cursorId) {
      guard();
      assertNonEmptyString(approvalId, "approvalId");
      assertCanonical(cursorId, CURSOR_ID, "cursorId");
      const consumedAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("approvals", approvalId);
        if (existing)
          throw new ApprovalAlreadyConsumedError({
            approvalId,
            consumedAt: existing.consumed_at,
            consumedByCursor: existing.consumed_by_cursor,
          });
        engineBackend.insert("approvals", {
          approval_id: approvalId,
          consumed_at: consumedAt,
          consumed_by_cursor: cursorId,
        });
        appendEventTx(cursorId, "approval-consumed", { approvalId });
        return { approvalId, consumedAt, consumedByCursor: cursorId };
      });
    },

    async recordIdempotency(key, cursorId) {
      guard();
      assertNonEmptyString(key, "idempotency key");
      assertCanonical(cursorId, CURSOR_ID, "cursorId");
      const createdAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("idempotency", key);
        if (existing)
          throw new DuplicateIdempotencyError({
            key,
            cursorId: existing.cursor_id,
            createdAt: existing.created_at,
          });
        engineBackend.insert("idempotency", { key, cursor_id: cursorId, created_at: createdAt });
        appendEventTx(cursorId, "idempotency-recorded", { key });
        return { key, cursorId, createdAt };
      });
    },

    async beginChildAttempt(record) {
      guard();
      if (!record || typeof record !== "object" || Array.isArray(record))
        fail("child attempt is required");
      for (const field of [
        "attemptId",
        "logicalKey",
        "requestDigest",
        "parentRunId",
        "childRunId",
        "phaseId",
        "capabilityDigest",
        "contractDigest",
        "handlerDigest",
        "receiptSchemaDigest",
        "evidenceSchemaDigest",
        "configDigest",
        "sideEffectClass",
      ])
        assertNonEmptyString(record[field], `child attempt ${field}`);
      assertCanonical(record.parentRunId, RUN_ID, "parentRunId");
      assertCanonical(record.childRunId, CHILD_RUN_ID, "childRunId");
      assertCanonical(record.phaseId, PHASE_ID, "phaseId");
      if (!Number.isInteger(record.attempt) || record.attempt < 0)
        fail("child attempt number must be a non-negative integer");
      const createdAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend
          .selectWhere("child_attempts", { logical_key: record.logicalKey })
          .find((item) => Number(item.attempt) === record.attempt);
        if (existing) {
          const comparable = {
            requestDigest: existing.request_digest,
            capabilityDigest: existing.capability_digest,
            contractDigest: existing.contract_digest,
            handlerDigest: existing.handler_digest,
            receiptSchemaDigest: existing.receipt_schema_digest,
            evidenceSchemaDigest: existing.evidence_schema_digest,
            configDigest: existing.config_digest,
          };
          const changed = Object.entries(comparable).some(([key, value]) => value !== record[key]);
          if (changed)
            throw new DuplicateIdempotencyError({
              key: record.logicalKey,
              attemptId: existing.attempt_id,
              conflict: true,
            });
          return childAttemptFromRow(existing);
        }
        engineBackend.insert("child_attempts", {
          attempt_id: record.attemptId,
          logical_key: record.logicalKey,
          request_digest: record.requestDigest,
          parent_run_id: record.parentRunId,
          child_run_id: record.childRunId,
          phase_id: record.phaseId,
          attempt: record.attempt,
          capability_digest: record.capabilityDigest,
          contract_digest: record.contractDigest,
          handler_digest: record.handlerDigest,
          receipt_schema_digest: record.receiptSchemaDigest,
          evidence_schema_digest: record.evidenceSchemaDigest,
          config_digest: record.configDigest,
          side_effect_class: record.sideEffectClass,
          dispatch_intent_id: record.dispatchIntentId ?? null,
          state: record.state ?? "dispatched",
          response: record.response === undefined ? null : JSON.stringify(record.response),
          created_at: createdAt,
          completed_at: record.completedAt ?? null,
        });
        appendEventTx(`child:${record.childRunId}`, "child-attempt-started", {
          attemptId: record.attemptId,
          logicalKey: record.logicalKey,
          attempt: record.attempt,
        });
        return { ...record, state: record.state ?? "dispatched", createdAt };
      });
    },

    async saveChildAttemptResult(attemptId, response, state = "terminal") {
      guard();
      assertNonEmptyString(attemptId, "attemptId");
      if (!response || typeof response !== "object" || Array.isArray(response))
        fail("child response is required");
      if (!new Set(["terminal", "UNKNOWN"]).has(state)) fail("invalid child attempt state");
      const completedAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("child_attempts", attemptId);
        if (!existing) fail(`unknown child attempt ${attemptId}`);
        if (existing.response !== null) return childAttemptFromRow(existing);
        engineBackend.updateWhere(
          "child_attempts",
          { attempt_id: attemptId },
          { state, response: JSON.stringify(response), completed_at: completedAt },
        );
        appendEventTx(`child:${existing.child_run_id}`, "child-attempt-completed", {
          attemptId,
          state,
        });
        return childAttemptFromRow(engineBackend.get("child_attempts", attemptId));
      });
    },

    async loadChildAttempts(childRunId) {
      guard();
      assertCanonical(childRunId, CHILD_RUN_ID, "childRunId");
      return engineBackend
        .selectWhere("child_attempts", { child_run_id: childRunId })
        .map(childAttemptFromRow);
    },

    async loadChildAttemptByKey(logicalKey) {
      guard();
      assertNonEmptyString(logicalKey, "logical key");
      return (
        engineBackend
          .selectWhere("child_attempts", { logical_key: logicalKey })
          .toSorted((a, b) => Number(a.attempt) - Number(b.attempt))
          .map(childAttemptFromRow)
          .at(-1) ?? null
      );
    },

    async createDispatchIntent(cursorId, childRunId, fencingToken) {
      guard();
      assertCanonical(cursorId, CURSOR_ID, "cursorId");
      assertCanonical(childRunId, CHILD_RUN_ID, "childRunId");
      if (!Number.isInteger(fencingToken) || fencingToken < 1)
        fail("fencingToken must be a positive integer");
      const createdAt = now();
      const intentId = `intent:${cursorId}:${childRunId}:${fencingToken}`;
      return engineBackend.transaction(() => {
        const fence = fencingRow(cursorId);
        if (!fence)
          throw new OrchestrationStoreError(
            `cursor ${cursorId} has no fencing token; claim first`,
            {
              cursorId,
            },
          );
        if (fencingToken < Number(fence.token))
          throw new StaleFenceError({
            cursorId,
            providedToken: fencingToken,
            currentToken: Number(fence.token),
          });
        if (fencingToken > Number(fence.token))
          throw new OrchestrationStoreError(`fencing token ${fencingToken} was never issued`, {
            cursorId,
            providedToken: fencingToken,
            currentToken: Number(fence.token),
          });
        const reconciliation = reconciliationRow(childRunId);
        if (reconciliation && reconciliation.outcome === "UNKNOWN")
          throw new ReconciliationRequiredError({
            childRunId,
            reconciliationId: reconciliation.reconciliation_id,
          });
        const existing = engineBackend.get("dispatch_intents", intentId);
        if (existing)
          return {
            intentId,
            cursorId: existing.cursor_id,
            childRunId: existing.child_run_id,
            fencingToken: Number(existing.fencing_token),
            status: existing.status,
            createdAt: existing.created_at,
            resolvedAt: existing.resolved_at,
            created: false,
          };
        engineBackend.insert("dispatch_intents", {
          intent_id: intentId,
          cursor_id: cursorId,
          child_run_id: childRunId,
          fencing_token: fencingToken,
          status: "pending",
          created_at: createdAt,
          resolved_at: null,
        });
        appendEventTx(cursorId, "dispatch-intent-created", { intentId, childRunId, fencingToken });
        return {
          intentId,
          cursorId,
          childRunId,
          fencingToken,
          status: "pending",
          createdAt,
          resolvedAt: null,
          created: true,
        };
      });
    },

    async resolveDispatchIntent(intentId, status) {
      guard();
      assertNonEmptyString(intentId, "intentId");
      if (!INTENT_STATUSES.has(status)) fail(`unsupported dispatch intent status ${status}`);
      // "dispatched" is in flight, not settled: it carries no resolved_at.
      const resolvedAt = status === "dispatched" ? null : now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("dispatch_intents", intentId);
        if (!existing) throw new OrchestrationStoreError(`unknown dispatch intent ${intentId}`);
        // Rows written before this rule may hold "dispatched" with a resolved_at.
        const settled = existing.resolved_at !== null && existing.status !== "dispatched";
        if (settled && existing.status !== status)
          throw new IntentResolutionError({
            intentId,
            status,
            existingStatus: existing.status,
            resolvedAt: existing.resolved_at,
          });
        if (settled || existing.status === status)
          return {
            intentId,
            status: existing.status,
            resolvedAt: existing.resolved_at,
            changed: false,
          };
        engineBackend.updateWhere(
          "dispatch_intents",
          { intent_id: intentId },
          { status, resolved_at: resolvedAt },
        );
        appendEventTx(existing.cursor_id, "dispatch-intent-resolved", { intentId, status });
        return { intentId, status, resolvedAt, changed: true };
      });
    },

    async appendEvent(cursorId, eventType, payload) {
      guard();
      assertNonEmptyString(cursorId, "cursorId");
      assertNonEmptyString(eventType, "eventType", 128);
      return engineBackend.transaction(() => appendEventTx(cursorId, eventType, payload ?? {}));
    },

    async getHistory(cursorId) {
      guard();
      assertNonEmptyString(cursorId, "cursorId");
      return engineBackend.selectWhere("events", { cursor_id: cursorId }).map((row) => ({
        sequence: Number(row.sequence),
        cursorId: row.cursor_id,
        eventType: row.event_type,
        payload: parseJson(row.payload, "event payload"),
        occurredAt: row.occurred_at,
      }));
    },

    async saveTerminalReceipt(receipt) {
      guard();
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt))
        fail("terminal receipt is required");
      assertNonEmptyString(receipt.receiptId, "receiptId");
      assertCanonical(receipt.runId, RUN_ID, "runId");
      assertCanonical(receipt.phaseId, PHASE_ID, "phaseId");
      const status = terminalRecordStatus(receipt);
      const publishedAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("terminal_receipts", receipt.receiptId);
        if (existing)
          throw new MonotonicTerminalError({
            receiptId: receipt.receiptId,
            existingStatus: existing.status,
            existingPublishedAt: existing.published_at,
          });
        engineBackend.insert("terminal_receipts", {
          receipt_id: receipt.receiptId,
          run_id: receipt.runId,
          phase_id: receipt.phaseId,
          status,
          payload: JSON.stringify(receipt),
          published_at: publishedAt,
        });
        appendEventTx(`terminal:${receipt.receiptId}`, "terminal-receipt-published", {
          runId: receipt.runId,
          phaseId: receipt.phaseId,
          status,
        });
        return { ...receipt };
      });
    },

    async loadTerminalReceipt(receiptId) {
      guard();
      assertNonEmptyString(receiptId, "receiptId");
      const row = engineBackend.get("terminal_receipts", receiptId);
      return row ? parseJson(row.payload, "terminal receipt") : null;
    },

    // Terminal receipts are keyed by the run that produced them: the
    // run-level receipt's `runId`. A child run id is never a `terminal_receipts`
    // key, so this reader is run-scoped only. Child-run terminal state is
    // authoritative in `child_attempts.child_run_id` and is read via
    // loadChildAttempts/loadChildAttemptByKey; callers must not expect a
    // child-keyed result here (and this must not fabricate a childRunId from
    // run_id). The true-resume already-persisted check calls this with the
    // run-level `durable.runId`, which is the correct key.
    async loadTerminalRecords(runId) {
      guard();
      assertCanonical(runId, RUN_ID, "runId");
      return engineBackend.selectWhere("terminal_receipts", { run_id: runId }).map((row) => {
        const receipt = parseJson(row.payload, "terminal receipt");
        const status = terminalRecordStatus(receipt);
        return {
          receiptId: row.receipt_id,
          runId: row.run_id,
          status,
          publishedAt: row.published_at,
          result: { status, receiptId: row.receipt_id, outcome: receipt.outcome ?? null },
        };
      });
    },

    async recordReconciliation(childRunId, outcome, details = null) {
      guard();
      assertCanonical(childRunId, CHILD_RUN_ID, "childRunId");
      if (outcome !== "UNKNOWN" && !RESOLVED_OUTCOME.test(outcome))
        fail('outcome must be "UNKNOWN" or "RESOLVED-*"');
      const recordedAt = now();
      return engineBackend.transaction(() => {
        const existing = reconciliationRow(childRunId);
        const reopen = existing && existing.outcome !== "UNKNOWN" && outcome === "UNKNOWN";
        let reconciliationId = existing?.reconciliation_id ?? `recon:${childRunId}`;
        if (reopen)
          reconciliationId = `recon:${childRunId}:${reconciliationGeneration(existing) + 1}`;
        const resolvedAt = outcome === "UNKNOWN" ? null : recordedAt;
        const encodedDetails = details === null ? null : JSON.stringify(details);
        if (existing && !reopen) {
          if (existing.outcome !== "UNKNOWN") {
            if (outcome !== existing.outcome)
              throw new MonotonicTerminalError({
                reconciliationId,
                childRunId,
                existingOutcome: existing.outcome,
                requestedOutcome: outcome,
              });
          } else {
            engineBackend.updateWhere(
              "reconciliations",
              { reconciliation_id: reconciliationId },
              { outcome, resolved_at: resolvedAt, details: encodedDetails },
            );
          }
        } else {
          engineBackend.insert("reconciliations", {
            reconciliation_id: reconciliationId,
            child_run_id: childRunId,
            outcome,
            resolved_at: resolvedAt,
            details: encodedDetails,
          });
        }
        appendEventTx(`reconciliation:${childRunId}`, "reconciliation-recorded", { outcome });
        const row = engineBackend.get("reconciliations", reconciliationId);
        return {
          reconciliationId,
          childRunId,
          outcome: row.outcome,
          resolvedAt: row.resolved_at,
          details: row.details ? parseJson(row.details, "reconciliation details") : null,
        };
      });
    },

    async recordLateResult(childRunId, result) {
      guard();
      assertCanonical(childRunId, CHILD_RUN_ID, "childRunId");
      const recordedAt = now();
      return engineBackend.transaction(() => {
        appendEventTx(`reconciliation:${childRunId}`, "late-result", { result: result ?? null });
        const existing = reconciliationRow(childRunId);
        let resolved = false;
        if (existing && existing.outcome === "UNKNOWN") {
          engineBackend.updateWhere(
            "reconciliations",
            { reconciliation_id: existing.reconciliation_id },
            {
              outcome: "RESOLVED-LATE-RESULT",
              resolved_at: recordedAt,
              details: JSON.stringify({
                priorDetails: existing.details ? parseJson(existing.details, "details") : null,
                lateResult: result ?? null,
              }),
            },
          );
          resolved = true;
        }
        return {
          childRunId,
          recordedAsEvent: true,
          reconciliationResolved: resolved,
          terminalStateModified: false,
        };
      });
    },

    async getReconciliation(childRunId) {
      guard();
      assertCanonical(childRunId, CHILD_RUN_ID, "childRunId");
      const row = reconciliationRow(childRunId);
      if (!row) return null;
      return {
        reconciliationId: row.reconciliation_id,
        childRunId: row.child_run_id,
        outcome: row.outcome,
        resolvedAt: row.resolved_at,
        details: row.details ? parseJson(row.details, "reconciliation details") : null,
      };
    },

    async claimWorker({ workerId, runId, taskId = null, attempt = 0, leaseMs = 30_000 } = {}) {
      guard();
      assertCanonical(workerId, WORKER_ID, "workerId");
      assertCanonical(runId, RUN_ID, "runId");
      if (!Number.isInteger(leaseMs) || leaseMs < 1) fail("leaseMs must be a positive integer");
      const claimedAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("worker_leases", workerId);
        if (
          existing &&
          existing.released_at === null &&
          Date.parse(existing.expires_at) > Date.parse(claimedAt)
        )
          throw new WorkerLeaseError({ workerId, heldUntil: existing.expires_at });
        const leaseToken = randomUUID();
        const fencingToken = existing ? Number(existing.fencing_token) + 1 : 1;
        const expiresAt = new Date(Date.parse(claimedAt) + leaseMs).toISOString();
        const row = {
          worker_id: workerId,
          run_id: runId,
          task_id: taskId,
          attempt: Number(attempt ?? 0),
          state: "active",
          fencing_token: fencingToken,
          lease_token: leaseToken,
          heartbeat_at: claimedAt,
          acquired_at: claimedAt,
          expires_at: expiresAt,
          released_at: null,
        };
        if (existing) engineBackend.updateWhere("worker_leases", { worker_id: workerId }, row);
        else engineBackend.insert("worker_leases", row);
        return {
          workerId,
          runId,
          taskId,
          attempt: row.attempt,
          state: "active",
          leaseToken,
          fencingToken,
          heartbeatAt: claimedAt,
          acquiredAt: claimedAt,
          expiresAt,
        };
      });
    },

    async heartbeatWorker({ workerId, leaseToken, leaseMs = 30_000 } = {}) {
      guard();
      assertCanonical(workerId, WORKER_ID, "workerId");
      if (typeof leaseToken !== "string" || !leaseToken.length) fail("leaseToken is required");
      if (!Number.isInteger(leaseMs) || leaseMs < 1) fail("leaseMs must be a positive integer");
      const beatAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("worker_leases", workerId);
        if (!existing || existing.lease_token !== leaseToken || existing.released_at !== null)
          throw new WorkerLeaseError({
            workerId,
            reason: "expired",
            heldUntil: existing?.expires_at ?? null,
          });
        if (Date.parse(existing.expires_at) <= Date.parse(beatAt))
          throw new WorkerLeaseError({
            workerId,
            reason: "expired",
            heldUntil: existing.expires_at,
          });
        const expiresAt = new Date(Date.parse(beatAt) + leaseMs).toISOString();
        engineBackend.updateWhere(
          "worker_leases",
          { worker_id: workerId },
          { heartbeat_at: beatAt, expires_at: expiresAt },
        );
        return {
          workerId,
          heartbeatAt: beatAt,
          expiresAt,
          fencingToken: Number(existing.fencing_token),
        };
      });
    },

    async releaseWorker({ workerId, leaseToken, state = "completed" } = {}) {
      guard();
      assertCanonical(workerId, WORKER_ID, "workerId");
      if (typeof leaseToken !== "string" || !leaseToken.length) fail("leaseToken is required");
      const releasedAt = now();
      return engineBackend.transaction(() => {
        const existing = engineBackend.get("worker_leases", workerId);
        // A released or reaped lease is terminal; its token cannot rewrite it.
        if (!existing || existing.lease_token !== leaseToken || existing.released_at !== null)
          throw new WorkerLeaseError({
            workerId,
            reason: "expired",
            heldUntil: existing?.expires_at ?? null,
          });
        engineBackend.updateWhere(
          "worker_leases",
          { worker_id: workerId },
          { state: String(state), released_at: releasedAt, expires_at: releasedAt },
        );
        return { workerId, state: String(state), releasedAt };
      });
    },

    async loadWorker(workerId) {
      guard();
      assertCanonical(workerId, WORKER_ID, "workerId");
      const row = engineBackend.get("worker_leases", workerId);
      if (!row) return null;
      return {
        workerId: row.worker_id,
        runId: row.run_id,
        taskId: row.task_id,
        attempt: Number(row.attempt),
        state: row.state,
        fencingToken: Number(row.fencing_token),
        heartbeatAt: row.heartbeat_at,
        acquiredAt: row.acquired_at,
        expiresAt: row.expires_at,
        releasedAt: row.released_at,
      };
    },

    async reconcileStaleWorkers({ at = now() } = {}) {
      guard();
      // An unparseable time compares false with every expiry and would reap
      // live leases.
      if (typeof at !== "string" || !ISO_INSTANT.test(at) || !Number.isFinite(Date.parse(at)))
        fail("reconcile time must be an ISO-8601 timestamp");
      const resolvedAt = new Date(at).toISOString();
      return engineBackend.transaction(() => {
        const stale = [];
        for (const row of engineBackend.selectWhere("worker_leases", { state: "active" })) {
          if (row.released_at !== null) continue;
          if (Date.parse(row.expires_at) > Date.parse(resolvedAt)) continue;
          engineBackend.updateWhere(
            "worker_leases",
            { worker_id: row.worker_id },
            { state: "stale", released_at: resolvedAt },
          );
          stale.push({
            workerId: row.worker_id,
            runId: row.run_id,
            taskId: row.task_id,
            attempt: Number(row.attempt),
            expiresAt: row.expires_at,
          });
        }
        return stale;
      });
    },

    async getSchemaVersion() {
      guard();
      return engineBackend.currentVersion();
    },

    async backup(targetPath) {
      guard();
      if (typeof targetPath !== "string" || !targetPath.length)
        fail("backup target path must be a non-empty string");
      const resolved = path.resolve(targetPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      if (databasePath !== null && isDatabaseFile(resolved, databasePath))
        fail("backup target must not be the live database or one of its sidecar files");
      // VACUUM INTO refuses to overwrite an existing file, so write alongside
      // and rename: a prior snapshot survives until its replacement is whole.
      const staging = `${resolved}.tmp-${randomUUID()}`;
      const timestamp = now();
      try {
        engineBackend.backup(staging);
        const bytes = fs.statSync(staging).size;
        if (!Number.isFinite(bytes) || bytes <= 0) fail("backup produced an empty file");
        fs.renameSync(staging, resolved);
        return { path: resolved, bytes, timestamp };
      } finally {
        fs.rmSync(staging, { force: true });
      }
    },

    close() {
      if (closed) return;
      closed = true;
      engineBackend.close();
    },
  };

  return store;
}

export default { createSqliteStore, resolveSqliteDriver };
