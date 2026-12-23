// Data Architecture dimension — declaration-backed extractors.
//
// T212 owns this module. It is a pure text extractor: it consumes bounded
// artifact content (`{ path, text, value, format, ecosystem }`) and returns
// candidate records, unresolved edge candidates, and explicit diagnostics. It
// never connects to a database, executes migrations, inspects query plans,
// classifies PII, or infers lineage.
//
// Supported literal subsets (conservative):
//   - SQL DDL: `CREATE DATABASE`/`CREATE SCHEMA`/`CREATE TABLE`/`CREATE INDEX`/
//     `ALTER TABLE ... ADD` plus inline and table-level `PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY`, and
//     `REFERENCES` constraints. No function calls, expressions, defaults, or
//     procedural blocks are interpreted; dollar-quoted bodies are skipped.
//   - ORM models (literal subset): SQLAlchemy `__tablename__`/`Column`/
//     `ForeignKey`/`relationship`; Django `models.Model` fields and relation
//     fields; Prisma `model` blocks and `@relation`; Sequelize
//     `define`/`init`/association calls; Diesel `table!` schemas and
//     `#[belongs_to]`; SQLx via SQL DDL migrations.
//   - Migrations: Django `dependencies`, Alembic `revision`/`down_revision`,
//     Prisma/SQLx/Diesel migration files, and Sequelize
//     `queryInterface.createTable`.
//   - Caches/queues: Django `CACHES` and `CELERY_TASK_QUEUES`/`CELERY_QUEUES`,
//     RQ `Queue('name')`, BullMQ `new Queue('name')`/`createQueue`, and
//     `new Cache('name')`/`createCache`.
//
// Resolution policy (no false edges):
//   - ER edges require explicit relation evidence (SQL FOREIGN KEY /
//     REFERENCES, ORM foreign-key-bearing declarations). Name-only relations
//     (SQLAlchemy `relationship` without an FK, Prisma relations without
//     `fields`/`references`, Sequelize `hasMany`/`hasOne`) produce an
//     `unverified NAME_ONLY` diagnostic and NO edge.
//   - Edges resolve at model build time only when both endpoints are unique
//     declared entities in the scan; ambiguity stays unresolved.
//   - Migration order uses explicit predecessor declarations only (Django
//     `dependencies`, Alembic `down_revision`); filenames never infer order.
//
// ESM only. Zero npm deps. node: builtins only. Pure DATA; no filesystem,
// network, child-process, or executable access.
//
// Source-policy note (T201): this module imports only the data model; it never
// touches node:fs / node:child_process / node:process / node:vm / node:module,
// so the recurring capability gate remains closed.

import { DATA_LIMITS, isAdmissibleEdge, isAdmissibleRecord } from "./model.mjs";

const RECORD_LABEL = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

const MIGRATION_PATTERNS = Object.freeze([
  { re: /(?:^|\/)alembic\/versions\/[^/]+\.py$/, dialect: "alembic" },
  { re: /(?:^|\/)versions\/[^/]+\.py$/, dialect: "alembic" },
  { re: /(?:^|\/)prisma\/migrations\/[^/]+\/migration\.sql$/, dialect: "prisma" },
  { re: /(?:^|\/)migrations\/[^/]+\.py$/, dialect: "django" },
  { re: /(?:^|\/)migrations\/[^/]+\.(?:js|ts)$/, dialect: "sequelize" },
  { re: /(?:^|\/)migrations\/[^/]+\.sql$/, dialect: "sqlx" },
  { re: /(?:^|\/)db\/migrations\/[^/]+\.sql$/, dialect: "sqlx" },
  { re: /(?:^|\/)migrate\/[^/]+\.sql$/, dialect: "sqlx" },
  { re: /(?:^|\/)migrations\/[^/]+\/(?:up|down)\.sql$/, dialect: "diesel" },
]);

function basenameOf(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? path : path.slice(index + 1);
}

function dirnameOf(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

function extensionOf(path) {
  const base = basenameOf(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/**
 * Whether a repository-relative path is excluded from data-source extraction
 * because it lives under a test or fixture directory. Test and fixture trees
 * hold assertions and sample data, never production data architecture.
 * @param {string} path
 * @returns {boolean} true for a `tests/` path segment or any `fixtures/` path
 *   segment.
 */
export function isExcludedDataPath(path) {
  return /(?:^|\/)tests\//.test(path) || /(?:^|\/)fixtures\//.test(path);
}

/**
 * Classify a repository-relative path for data extraction.
 * @param {string} path
 * @returns {object} `{ kind, format, ecosystem }` where kind is one of
 *   `sql`, `python`, `javascript`, `typescript`, `rust`, `prisma`, or `other`.
 */
export function classifyDataPath(path) {
  const base = basenameOf(path);
  const ext = extensionOf(path);
  if (base === "schema.prisma" || ext === ".prisma") {
    return { kind: "prisma", format: "text", ecosystem: null };
  }
  if (ext === ".sql") return { kind: "sql", format: "text", ecosystem: null };
  if (ext === ".py") return { kind: "python", format: "text", ecosystem: "python" };
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
    return { kind: "javascript", format: "text", ecosystem: "javascript" };
  }
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
    return { kind: "typescript", format: "text", ecosystem: "typescript" };
  }
  if (ext === ".rs") return { kind: "rust", format: "text", ecosystem: "rust" };
  return { kind: "other", format: "text", ecosystem: null };
}

/**
 * Detect whether a path is a supported migration artifact and which dialect.
 * @param {string} path
 * @returns {string|null} migration dialect or null.
 */
export function migrationKindOf(path) {
  for (const { re, dialect } of MIGRATION_PATTERNS) {
    if (re.test(path)) return dialect;
  }
  return null;
}

// Newline offsets of the most recently indexed text, so that resolving many
// evidence lines in one file stays linear instead of rescanning from the start.
let lineCache = { text: null, breaks: [] };

function lineIndexOf(text, offset) {
  if (lineCache.text !== text) {
    const breaks = [];
    for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) breaks.push(at);
    lineCache = { text, breaks };
  }
  let low = 0;
  let high = lineCache.breaks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lineCache.breaks[middle] < offset) low = middle + 1;
    else high = middle;
  }
  return low + 1;
}

function safeLabel(value) {
  if (typeof value !== "string") return null;
  const candidate = value.replace(/^["'`[]/, "").replace(/["'`\]]$/, "");
  return RECORD_LABEL.test(candidate) && !candidate.endsWith(".") ? candidate : null;
}

function diagnostic(path, status, reason, line = null) {
  return { path, status, reason, line };
}

function recordCandidate({
  category,
  dialect,
  signature,
  details,
  path,
  line,
  status = "observed",
}) {
  return { category, dialect, signature, details, path, line, status };
}

function relationEdgeCandidate({ from, to, kind, path, line, matchedKey }) {
  return { from, to, kind, path, line, matchedKey };
}

function migrationEdgeCandidate({ fromAlias, toPath, path, line, matchedKey }) {
  return { fromAlias, toPath, kind: "migration_predecessor", path, line, matchedKey };
}

function entitySignature(label) {
  return `${label}`;
}

function fieldSignature(entity, name) {
  return `${entity}:${name}`;
}

function keySignature(entity, keyName, kind) {
  return `${entity}:${keyName}:${kind}`;
}

function relationSignature(from, to, kind) {
  return `${from}:${to}:${kind}`;
}

function migrationSignature(path) {
  return `${basenameOf(path)}`;
}

function matchedKeyForRecord(category, signature) {
  return `${category}:${signature}`;
}

// A declaration the model cannot hold (over-long name, unprintable token, ...)
// is rejected on its own and disclosed; it never reaches `buildDataModel`, which
// would otherwise throw and lose every record in the scan.
function boundedCollections(result, path) {
  const rejected = [];
  const reject = (line) =>
    rejected.push(
      diagnostic(
        path,
        "unverified",
        "INVALID_RECORD",
        Number.isSafeInteger(line) && line >= 1 && line <= 1_000_000 ? line : null,
      ),
    );
  const keep = (accepts) => (candidate) => {
    if (accepts(candidate)) return true;
    reject(candidate.line);
    return false;
  };
  const records = result.records.filter(keep(isAdmissibleRecord));
  const edges = result.edges.filter(keep(isAdmissibleEdge));
  const diagnostics = [...rejected, ...result.diagnostics];
  let capped = { records: false };
  if (records.length > DATA_LIMITS.perFileRecords) {
    records.length = DATA_LIMITS.perFileRecords;
    capped.records = true;
    diagnostics.unshift(diagnostic(path, "unverified", "CAP"));
  }
  if (diagnostics.length > DATA_LIMITS.perFileDiagnostics) {
    diagnostics.length = DATA_LIMITS.perFileDiagnostics;
  }
  return { records, edges, diagnostics, capped };
}

// ---------------------------------------------------------------------------
// SQL DDL
// ---------------------------------------------------------------------------

const DOLLAR_TAG = /\$(?:[A-Za-z_]\w*)?\$/y;

// Returns `closingTag(tag, from)`: the offset of the next `tag` at or after
// `from`, or -1. Every tag position is indexed once, and `from` only grows, so
// many unmatched tags stay linear instead of each searching to the end.
function dollarTagIndex(source) {
  const positions = new Map();
  for (let at = source.indexOf("$"); at !== -1; at = source.indexOf("$", at + 1)) {
    DOLLAR_TAG.lastIndex = at;
    const tag = DOLLAR_TAG.exec(source)?.[0];
    if (!tag) continue;
    if (!positions.has(tag)) positions.set(tag, { offsets: [], next: 0 });
    positions.get(tag).offsets.push(at);
  }
  return (tag, from) => {
    const entry = positions.get(tag);
    while (entry.next < entry.offsets.length && entry.offsets[entry.next] < from) entry.next++;
    return entry.offsets[entry.next] ?? -1;
  };
}

// Comments and dollar-quoted bodies are blanked but keep their newlines, so
// offsets in the result still resolve to the original source lines.
// `hiddenDdl` lists the offsets of skipped bodies that mention table DDL.
function stripSqlComments(text) {
  const source = String(text ?? "");
  const hiddenDdl = [];
  let out = "";
  let inQuote = null;
  let escaped = false;
  const closingTag = dollarTagIndex(source);
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (inQuote) {
      out += c;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        continue;
      }
      if (c === inQuote) inQuote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      inQuote = c;
      out += c;
      continue;
    }
    if (c === "$" && !/[\w$]/.test(source[i - 1] ?? "")) {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(source)?.[0];
      const end = tag ? closingTag(tag, i + tag.length) : -1;
      if (end !== -1) {
        const body = source.slice(i + tag.length, end);
        if (/\b(?:CREATE|ALTER)\s+(?:[A-Za-z]+\s+){0,4}?TABLE\b/i.test(body)) {
          hiddenDdl.push(out.length);
        }
        out += tag + body.replace(/[^\n]/g, "") + tag;
        i = end + tag.length - 1;
        continue;
      }
    }
    if (c === "-" && source[i + 1] === "-") {
      while (i < source.length && source[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i += 2;
      let newlines = "";
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") newlines += "\n";
        i++;
      }
      i += 1;
      out += ` ${newlines}`;
      continue;
    }
    out += c;
  }
  return { source: out, hiddenDdl };
}

function splitTopLevel(text, sep, openers = "([{", closers = ")]}") {
  return splitTopLevelWithOffsets(text, sep, openers, closers).map(({ text: part }) => part);
}

// F-055: splitTopLevel variant that also records each part's start offset in
// the ORIGINAL text, so callers that resolve evidence lines (SQL DDL) can
// search the full source instead of statement-relative offsets.
function splitTopLevelWithOffsets(text, sep, openers = "([{", closers = ")]}") {
  const parts = [];
  const stack = [];
  let cur = "";
  let curStart = 0;
  let inQuote = null;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const c = text[index];
    if (inQuote) {
      cur += c;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        continue;
      }
      if (c === inQuote) inQuote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      inQuote = c;
      cur += c;
      continue;
    }
    const opener = openers.indexOf(c);
    if (opener !== -1) {
      stack.push(closers[opener]);
      cur += c;
      continue;
    }
    if (stack.length > 0) {
      if (c === stack[stack.length - 1]) stack.pop();
      cur += c;
      continue;
    }
    if (c === sep) {
      parts.push({ text: cur, start: curStart });
      cur = "";
      curStart = index + 1;
      continue;
    }
    cur += c;
  }
  parts.push({ text: cur, start: curStart });
  return parts;
}

function findMatching(text, open, close, startIndex) {
  let depth = 0;
  let inQuote = null;
  let escaped = false;
  for (let i = startIndex; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        continue;
      }
      if (c === inQuote) inQuote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      inQuote = c;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// F-055: SQL statements carry their trimmed text plus the source offset of the
// trimmed start, so evidence line resolution searches the FULL source instead
// of statement-relative offsets (which previously reported nearly every SQL
// DDL record on line 1).
function sqlStatements(text) {
  return splitTopLevelWithOffsets(text, ";")
    .map(({ text: entry, start }) => {
      const trimmed = entry.trim();
      const leading = entry.length - entry.trimStart().length;
      return { text: trimmed, start: start + leading };
    })
    .filter(({ text: entry }) => entry.length > 0);
}

// One identifier segment. Bare segments exclude `.`, which only separates
// qualifiers: letting both consume it would backtrack exponentially.
const SQL_IDENT = String.raw`(?:"[^"\n]*"|'[^'\n]*'|\x60[^\x60\n]*\x60|\[[^\]\n]*\]|[A-Za-z0-9_-]+)`;
// An optionally schema-qualified, optionally quoted identifier.
const SQL_NAME = String.raw`(?:${SQL_IDENT}(?:\.${SQL_IDENT})*)`;
const sqlRe = (pattern) => new RegExp(pattern.replaceAll("NAME", SQL_NAME), "i");

const SQL = Object.freeze({
  createTable: sqlRe(
    String.raw`^CREATE(?:\s+OR\s+REPLACE)?(?:\s+(?:GLOBAL|LOCAL))?(?:\s+(?:TEMPORARY|TEMP|UNLOGGED))?\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(NAME)\s*\(`,
  ),
  anyTable: sqlRe(String.raw`^CREATE\s+(?:[A-Za-z]+\s+){0,4}?TABLE\b`),
  createIndex: sqlRe(
    String.raw`^CREATE(\s+UNIQUE)?(?:\s+(?:CLUSTERED|NONCLUSTERED|FULLTEXT|SPATIAL))?\s+INDEX(?:\s+CONCURRENTLY)?(?:\s+IF\s+NOT\s+EXISTS)?(?:\s+(?!ON\s)(NAME))?\s+ON\s+(?:ONLY\s+)?(NAME)(?:\s+USING\s+\w+)?\s*\(`,
  ),
  anyIndex: sqlRe(String.raw`^CREATE\s+(?:[A-Za-z]+\s+){0,3}?INDEX\b`),
  alterTable: sqlRe(
    String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(NAME)\s*\*?\s+(?=[\s\S])`,
  ),
  constraint: sqlRe(String.raw`^CONSTRAINT\s+(?!(?:PRIMARY|UNIQUE|FOREIGN|CHECK)\b)(NAME)\s+`),
  uniqueness: sqlRe(
    String.raw`^(?:CONSTRAINT\s+)?(PRIMARY\s+KEY|UNIQUE(?:\s+(?:KEY|INDEX))?)(?:\s+NULLS(?:\s+NOT)?\s+DISTINCT)?(?:\s+(?!USING\b|CLUSTERED\b|NONCLUSTERED\b)(NAME))?(?:\s+(?:USING\s+\w+|CLUSTERED|NONCLUSTERED))?\s*\(`,
  ),
  foreignKey: sqlRe(
    String.raw`^(?:CONSTRAINT\s+)?FOREIGN\s+KEY(?:\s+NAME)?\s*\(([^)]*)\)\s*REFERENCES\s+(NAME)`,
  ),
  plainIndex: sqlRe(
    String.raw`^(FULLTEXT\s+|SPATIAL\s+)?(KEY|INDEX)(?![\w.])(?:\s+(?!USING\b)(NAME))?(?:\s+USING\s+\w+)?\s*\(`,
  ),
  otherConstraint:
    /^(?:(?:CONSTRAINT|UNIQUE|DEFAULT|PRIMARY\s+KEY|NOT\s+NULL)\b|CHECK\s*\(|EXCLUDE\s*(?:USING\b|\())/i,
  vendorAdd: sqlRe(
    String.raw`^(?:GENERATED\s+(?:ALWAYS|BY)\b|VALUE\s+'|ROW\s+DELETION\s+POLICY\b|PROJECTION\s+(?:IF\s+NOT\s+EXISTS\s+)?NAME\s*\(\s*(?:SELECT|WITH)\b|CLUSTERING\s+KEY\s*\()`,
  ),
  like: sqlRe(String.raw`^LIKE\s+NAME(?:\s+(?:INCLUDING|EXCLUDING)\s+\w+)*$`),
  column: sqlRe(String.raw`^(NAME)\s+([\s\S]+)$`),
  references: sqlRe(String.raw`\bREFERENCES\s+(NAME)`),
  indexColumn: sqlRe(
    String.raw`^(NAME)(?:\s*\(\s*\d+\s*\))?(?:\s+COLLATE\s+\S+)?(?:\s+\w+_ops)?(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?$`,
  ),
});

// Type names that may follow a column called `key` or `index`.
const SQL_TYPE_NAMES =
  /^(?:n?varchar2?|n?char|character|(?:var)?binary|bit|(?:tiny|small|medium|big)?int(?:eger)?|decimal|numeric|number|float|double|real|(?:date)?time(?:stamp)?(?:tz|2)?|(?:tiny|medium|long)?(?:text|blob)|enum|set|vector|geometry|geography)$/i;
// T-SQL types that only mark a further column of a multi-column `ADD`.
const TSQL_TYPE_NAMES =
  /^(?:uniqueidentifier|(?:small)?money|datetimeoffset|smalldatetime|xml|sql_variant|rowversion|ntext|image|hierarchyid)$/i;
// ALTER TABLE actions whose next word can look like a type (`DROP date`).
const ALTER_ACTION =
  /^(?:(?:ADD|ALTER|CHANGE|CHARSET|COLLATE|DEFAULT|DROP|MODIFY|RENAME)\b|CHARACTER\s+SET\b)/i;

function sqlName(raw) {
  const parts = String(raw ?? "").match(new RegExp(SQL_IDENT, "g")) ?? [];
  return safeLabel(parts.map((part) => part.replace(/^["'`[]|["'`\]]$/g, "")).join("."));
}

// Content of the first balanced parenthesis group at or after `from`.
function parenContent(text, from = 0) {
  const open = text.indexOf("(", from);
  if (open === -1) return null;
  const close = findMatching(text, "(", ")", open);
  return close === -1 ? null : text.slice(open + 1, close);
}

// Column names of an index or constraint list; expressions are not columns.
function parseColumnList(inner) {
  const columns = splitTopLevel(inner ?? "", ",")
    .map((entry) => sqlName(entry.trim().match(SQL.indexColumn)?.[1]))
    .filter((entry) => entry !== null);
  return [...new Set(columns)];
}

function typeToken(text) {
  const match = String(text ?? "")
    .trim()
    .match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(\s*[^)]*\))?/);
  if (!match) return null;
  const value = match[0].replace(/\s+/g, "");
  // Arguments the model cannot hold (e.g. non-ASCII enum values) are dropped.
  const printable = value.length <= DATA_LIMITS.type && /^[\x21-\x7e]+$/.test(value);
  const token = printable ? value : match[1];
  return token.length > DATA_LIMITS.type ? null : token;
}

function extractSql(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const { source, hiddenDdl } = stripSqlComments(text);
  for (const offset of hiddenDdl) {
    diagnostics.push(diagnostic(path, "unsupported", "UNSUPPORTED", lineIndexOf(source, offset)));
  }
  const usedKeys = new Set();

  const push = (category, signature, details, line) => {
    records.push(recordCandidate({ category, dialect: "sql", signature, details, path, line }));
  };

  const emitKey = (entity, keyName, kind, columns, line) => {
    const name = safeLabel(keyName);
    if (name === null) return;
    usedKeys.add(keySignature(entity, name, kind));
    push("key", keySignature(entity, name, kind), { kind, columns }, line);
  };

  const emitRelation = (fromEntity, target, line) => {
    const signature = relationSignature(fromEntity, target, "foreign_key");
    push("relation", signature, { kind: "foreign_key", target }, line);
    edges.push(
      relationEdgeCandidate({
        from: fromEntity,
        to: target,
        kind: "foreign_key",
        path,
        line,
        matchedKey: matchedKeyForRecord("relation", signature),
      }),
    );
  };

  // One element of a CREATE TABLE body or of an ALTER TABLE ... ADD action.
  const tableElement = (table, definition, line) => {
    const named = definition.match(SQL.constraint);
    const constraintName = named ? sqlName(named[1]) : null;
    const core = named ? definition.slice(named[0].length) : definition;

    const uniqueness = core.match(SQL.uniqueness);
    if (uniqueness) {
      const kind = /^PRIMARY/i.test(uniqueness[1]) ? "primary" : "unique";
      const columns = parseColumnList(parenContent(core, uniqueness[0].length - 1));
      if (columns.length === 0) return;
      let name = constraintName ?? sqlName(uniqueness[2]) ?? kind;
      if (usedKeys.has(keySignature(table, name, kind))) {
        name = `${kind}_${columns.join("_")}`.slice(0, DATA_LIMITS.label);
      }
      emitKey(table, name, kind, columns, line);
      return;
    }
    if (/^(?:CONSTRAINT\s+)?FOREIGN\s+KEY\b/i.test(core)) {
      const fk = core.match(SQL.foreignKey);
      const target = fk ? sqlName(fk[2]) : null;
      if (target === null) {
        diagnostics.push(diagnostic(path, "unsupported", "UNSUPPORTED", line));
        return;
      }
      emitKey(table, "foreign_key", "foreign", parseColumnList(fk[1]), line);
      emitRelation(table, target, line);
      return;
    }
    // A constraint form not recognised above is dropped, never read as a column:
    // anything named, or led by an unquoted constraint keyword.
    if (named || SQL.otherConstraint.test(core)) return;
    if (/^PERIOD\s+FOR\b/i.test(core) || SQL.like.test(core)) return;
    // Oracle and Snowflake `ADD` forms that are settings, not columns.
    if (/^(?:SUPPLEMENTAL\s+LOG|SEARCH\s+OPTIMIZATION)\b/i.test(core)) return;
    // Other vendors' forms, matched whole so `value` or `row` stay column names.
    if (SQL.vendorAdd.test(core)) return;
    const plain = core.match(SQL.plainIndex);
    if (plain && (plain[1] !== undefined || !SQL_TYPE_NAMES.test(plain[3] ?? ""))) {
      const columns = parseColumnList(parenContent(core, plain[0].length - 1));
      if (columns.length > 0) {
        emitKey(table, sqlName(plain[3]) ?? plain[2].toLowerCase(), "index", columns, line);
      }
      return;
    }

    const columnMatch = core.match(SQL.column);
    if (!columnMatch) return;
    const columnName = sqlName(columnMatch[1]);
    if (columnName === null) return;
    const rest = columnMatch[2];
    // No type starts with a parenthesis (`FULLTEXT (a)`, `SPATIAL (a)`).
    if (rest.startsWith("(")) return;
    const bare = rest.replace(/'(?:[^']|'')*'/g, "''");
    push(
      "field",
      fieldSignature(table, columnName),
      { type: typeToken(rest), nullable: !/\bNOT\s+NULL\b/i.test(bare) },
      line,
    );
    if (/\bPRIMARY\s+KEY\b/i.test(bare)) {
      emitKey(table, columnName, "primary", [columnName], line);
    }
    if (/\bUNIQUE\b/i.test(bare)) {
      emitKey(table, columnName, "unique", [columnName], line);
    }
    const target = sqlName(bare.match(SQL.references)?.[1]);
    if (target !== null) {
      emitKey(table, `${columnName}_foreign`, "foreign", [columnName], line);
      emitRelation(table, target, line);
    }
  };

  // A further column of the unparenthesised `ADD a int, b int` form.
  const isAddedColumn = (definition) => {
    if (ALTER_ACTION.test(definition)) return false;
    const rest = definition.match(SQL.column)?.[2] ?? "";
    const type = rest.match(/^\[?([A-Za-z0-9_]+)/)?.[1] ?? "";
    return SQL_TYPE_NAMES.test(type) || TSQL_TYPE_NAMES.test(type);
  };

  // Comma-separated parts of `body`, which starts at `bodyOffset` in `source`.
  const elements = (body, bodyOffset) =>
    splitTopLevelWithOffsets(body, ",")
      .map(({ text: part, start }) => ({
        definition: part.trim(),
        line: lineIndexOf(source, bodyOffset + start + part.length - part.trimStart().length),
      }))
      .filter(({ definition }) => definition.length > 0);

  for (const statement of sqlStatements(source)) {
    const statementText = statement.text;
    const line = lineIndexOf(source, statement.start);
    const unsupported = () =>
      diagnostics.push(diagnostic(path, "unsupported", "UNSUPPORTED", line));

    if (/^CREATE\s+DATABASE\b/i.test(statementText)) {
      const match = statementText.match(/^CREATE\s+DATABASE\s+(["'`]?)([A-Za-z0-9_.-]+)\1/i);
      const store = match ? safeLabel(match[2]) : null;
      if (store !== null) push("store", store, { kind: "database", label: store }, line);
      continue;
    }
    if (/^CREATE\s+SCHEMA\b/i.test(statementText)) {
      const match = statementText.match(/^CREATE\s+SCHEMA\s+(["'`]?)([A-Za-z0-9_.-]+)\1/i);
      const schema = match ? safeLabel(match[2]) : null;
      if (schema !== null) push("schema", schema, { label: schema }, line);
      continue;
    }

    const index = statementText.match(SQL.createIndex);
    if (index) {
      const table = sqlName(index[3]);
      const columns = parseColumnList(parenContent(statementText, index[0].length - 1));
      if (table === null) {
        unsupported();
        continue;
      }
      const name =
        sqlName(index[2]) ??
        `${table.split(".").pop()}_${columns.join("_")}_idx`.slice(0, DATA_LIMITS.label);
      emitKey(table, name, index[1] ? "unique" : "index", columns, line);
      continue;
    }
    if (SQL.anyIndex.test(statementText)) {
      unsupported();
      continue;
    }

    const alter = statementText.match(SQL.alterTable);
    if (alter) {
      const table = sqlName(alter[1]);
      if (table === null) {
        unsupported();
        continue;
      }
      const actions = elements(
        statementText.slice(alter[0].length),
        statement.start + alter[0].length,
      );
      // True while the actions still list columns of one unparenthesised `ADD`.
      let addingColumns = false;
      for (const action of actions) {
        const add = action.definition.match(
          /^(?:WITH\s+(?:NO)?CHECK\s+)?ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?/i,
        );
        if (!add) {
          addingColumns &&= isAddedColumn(action.definition);
          if (addingColumns) tableElement(table, action.definition, action.line);
          continue;
        }
        addingColumns = false;
        const added = action.definition.slice(add[0].length);
        if (/^(?:PARTITION|PERIOD|SYSTEM)\b/i.test(added)) continue;
        if (added.startsWith("(")) {
          for (const part of splitTopLevel(parenContent(added) ?? "", ",")) {
            tableElement(table, part.trim(), action.line);
          }
          continue;
        }
        tableElement(table, added, action.line);
        addingColumns = true;
      }
      continue;
    }

    const tableMatch = statementText.match(SQL.createTable);
    if (!tableMatch) {
      if (SQL.anyTable.test(statementText)) unsupported();
      continue;
    }
    const table = sqlName(tableMatch[1]);
    const openIndex = tableMatch[0].length - 1;
    const closeIndex = findMatching(statementText, "(", ")", openIndex);
    if (table === null || closeIndex === -1) {
      unsupported();
      continue;
    }
    push("entity", entitySignature(table), { table }, line);
    const body = statementText.slice(openIndex + 1, closeIndex);
    for (const element of elements(body, statement.start + openIndex + 1)) {
      tableElement(table, element.definition, element.line);
    }
  }

  return { records, edges, diagnostics, capped: {} };
}

function migrationRecord({
  dialect,
  path,
  alias,
  revision = null,
  downRevision = null,
  dependencies = [],
  line = 1,
}) {
  return recordCandidate({
    category: "migration",
    dialect,
    signature: migrationSignature(path),
    details: { alias, revision, downRevision, dependencies },
    path,
    line,
  });
}

// ---------------------------------------------------------------------------
// Django migrations
// ---------------------------------------------------------------------------

function extractDjangoMigration(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const dirs = dirnameOf(path).split("/");
  const migrationsIndex = dirs.lastIndexOf("migrations");
  const app = migrationsIndex > 0 && dirs[migrationsIndex - 1] ? dirs[migrationsIndex - 1] : "app";
  const name = basenameOf(path).replace(/\.py$/, "");
  if (!RECORD_LABEL.test(app) || !RECORD_LABEL.test(name)) {
    return {
      records,
      edges,
      diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")],
      capped: {},
    };
  }
  const alias = `django:${app}:${name}`;
  const dependencies = [];
  const depsMatch = source.match(/\bdependencies\s*=\s*\[([\s\S]*?)\]/);
  let line = 1;
  if (depsMatch) {
    line = lineIndexOf(source, depsMatch.index);
    for (const entry of depsMatch[1].matchAll(
      /\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g,
    )) {
      const depApp = safeLabel(entry[1]);
      const depName = safeLabel(entry[2]);
      if (depApp !== null && depName !== null) {
        const dependency = `django:${depApp}:${depName}`;
        if (!dependencies.includes(dependency)) dependencies.push(dependency);
      }
    }
  }
  if (dependencies.length > DATA_LIMITS.dependencies) {
    // The record lists the bounded prefix; every dependency still yields an edge.
    diagnostics.push(diagnostic(path, "unverified", "CAP", line));
  }
  records.push(
    migrationRecord({
      dialect: "django",
      path,
      alias,
      dependencies: dependencies.slice(0, DATA_LIMITS.dependencies),
      line,
    }),
  );
  for (const dependency of dependencies) {
    edges.push(
      migrationEdgeCandidate({
        fromAlias: dependency,
        toPath: path,
        path,
        line,
        matchedKey: matchedKeyForRecord("migration", migrationSignature(path)),
      }),
    );
  }
  return { records, edges, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// Alembic migrations
// ---------------------------------------------------------------------------

function extractAlembic(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const revisionMatch = source.match(/^[ \t]*revision[ \t]*(?::[^=\n]*)?=[ \t]*['"]([^'"]+)['"]/m);
  const revision = revisionMatch ? revisionMatch[1] : null;
  const downMatch = source.match(
    /^[ \t]*down_revision[ \t]*(?::[^=\n]*)?=[ \t]*(?:['"]([^'"]+)['"]|None)/m,
  );
  const downRevision = downMatch ? downMatch[1] : null;
  if (revision === null) {
    return {
      records,
      edges,
      diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")],
      capped: {},
    };
  }
  const alias = `alembic:${revision}`;
  const line = revisionMatch ? lineIndexOf(source, revisionMatch.index) : 1;
  records.push(
    migrationRecord({
      dialect: "alembic",
      path,
      alias,
      revision,
      downRevision,
      dependencies: [],
      line,
    }),
  );
  if (downRevision !== null) {
    const downLine = downMatch ? lineIndexOf(source, downMatch.index) : line;
    edges.push(
      migrationEdgeCandidate({
        fromAlias: `alembic:${downRevision}`,
        toPath: path,
        path,
        line: downLine,
        matchedKey: matchedKeyForRecord("migration", migrationSignature(path)),
      }),
    );
  }
  return { records, edges, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// Sequelize migrations (queryInterface.createTable)
// ---------------------------------------------------------------------------

function attributeEntriesFromBlock(block) {
  const entries = [];
  for (const { text: part, start } of splitTopLevelWithOffsets(block, ",")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const key = part
      .slice(0, colon)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (!RECORD_LABEL.test(key)) continue;
    entries.push({ key, value: part.slice(colon + 1), offset: start + part.indexOf(key) });
  }
  return entries;
}

// The declared type of a Sequelize attribute: shorthand (`DataTypes.STRING`) or
// the `type` property of the object form.
function sequelizeType(value) {
  let expression = value.trim();
  if (expression.startsWith("{")) {
    const close = findMatching(expression, "{", "}", 0);
    const inner = expression.slice(1, close === -1 ? expression.length : close);
    expression =
      attributeEntriesFromBlock(inner)
        .find(({ key }) => key === "type")
        ?.value.trim() ?? "";
  }
  return typeToken(expression.replace(/^(?:DataTypes|DataType|Sequelize)\./, "")) ?? "Unknown";
}

// Field and key records for an attribute block starting at `offset` in `source`.
function sequelizeAttributeRecords(entity, block, offset, source, path) {
  const records = [];
  for (const entry of attributeEntriesFromBlock(block)) {
    const line = lineIndexOf(source, offset + entry.offset);
    const push = (category, signature, details) =>
      records.push(
        recordCandidate({ category, dialect: "sequelize", signature, details, path, line }),
      );
    push("field", fieldSignature(entity, entry.key), {
      type: sequelizeType(entry.value),
      nullable: !/\ballowNull\s*:\s*false\b/.test(entry.value),
    });
    for (const [kind, flag] of [
      ["primary", /\bprimaryKey\s*:\s*true\b/],
      ["unique", /\bunique\s*:\s*true\b/],
    ]) {
      if (flag.test(entry.value)) {
        push("key", keySignature(entity, entry.key, kind), { kind, columns: [entry.key] });
      }
    }
  }
  return records;
}

function extractSequelizeMigration(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const source = String(text ?? "");
  records.push(migrationRecord({ dialect: "sequelize", path, alias: `path:${path}` }));
  const pattern = /\bqueryInterface\.createTable\s*\(/g;
  for (const match of source.matchAll(pattern)) {
    const parenIndex = source.indexOf("(", match.index + match[0].length - 1);
    const closeIndex = findMatching(source, "(", ")", parenIndex);
    if (closeIndex === -1) continue;
    const call = source.slice(parenIndex + 1, closeIndex);
    const nameMatch = call.match(/^\s*['"]([^'"]+)['"]\s*,/);
    if (!nameMatch) continue;
    const table = safeLabel(nameMatch[1]);
    if (table === null) continue;
    const line = lineIndexOf(source, match.index);
    const braceIndex = call.indexOf("{");
    if (braceIndex === -1) continue;
    const braceEnd = findMatching(call, "{", "}", braceIndex);
    if (braceEnd === -1) continue;
    records.push(
      recordCandidate({
        category: "entity",
        dialect: "sequelize",
        signature: entitySignature(table),
        details: { table },
        path,
        line,
      }),
    );
    records.push(
      ...sequelizeAttributeRecords(
        table,
        call.slice(braceIndex + 1, braceEnd),
        parenIndex + 1 + braceIndex + 1,
        source,
        path,
      ),
    );
  }
  return { records, edges, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// Generic SQL migrations (Prisma / SQLx / Diesel)
// ---------------------------------------------------------------------------

function extractSqlMigration(text, path, dialect) {
  const records = [];
  const sqlResult = extractSql(text, path);
  records.push(...sqlResult.records);
  records.push(
    migrationRecord({
      dialect,
      path,
      alias: `path:${path}`,
    }),
  );
  return {
    records,
    edges: sqlResult.edges,
    diagnostics: sqlResult.diagnostics,
    capped: sqlResult.capped,
  };
}

// ---------------------------------------------------------------------------
// Prisma schema
// ---------------------------------------------------------------------------

function extractPrisma(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const datasourcePattern = /\bdatasource\s+([A-Za-z_]\w*)\s*\{/g;
  for (const match of source.matchAll(datasourcePattern)) {
    const braceIndex = source.indexOf("{", match.index + match[0].length - 1);
    const braceEnd = findMatching(source, "{", "}", braceIndex);
    if (braceEnd === -1) continue;
    const label = safeLabel(match[1]);
    if (label === null) continue;
    records.push(
      recordCandidate({
        category: "store",
        dialect: "prisma",
        signature: label,
        details: { kind: "datasource", label },
        path,
        line: lineIndexOf(source, match.index),
      }),
    );
  }

  const modelPattern = /\bmodel\s+([A-Za-z_]\w*)\s*\{/g;
  for (const match of source.matchAll(modelPattern)) {
    const braceIndex = source.indexOf("{", match.index + match[0].length - 1);
    const braceEnd = findMatching(source, "{", "}", braceIndex);
    if (braceEnd === -1) continue;
    const block = source.slice(braceIndex + 1, braceEnd);
    const entity = safeLabel(match[1]);
    if (entity === null) continue;
    const line = lineIndexOf(source, match.index);
    records.push(
      recordCandidate({
        category: "entity",
        dialect: "prisma",
        signature: entitySignature(entity),
        details: { table: entity },
        path,
        line,
      }),
    );
    const bodyLines = block.split(/\r?\n/);
    const braceLine = lineIndexOf(source, braceIndex);
    const fields = [];
    for (const [bodyIndex, rawLine] of bodyLines.entries()) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0 || trimmed.startsWith("//")) continue;
      if (trimmed.startsWith("@@")) {
        const compound = trimmed.match(
          /^@@(id|unique|index)\s*\(\s*(?:fields\s*:\s*)?\[([^\]]*)\]/,
        );
        if (compound) {
          const columns = [
            ...new Set(
              splitTopLevel(compound[2], ",")
                .map((entry) => safeLabel(entry.replace(/\(.*$/, "").trim()))
                .filter((entry) => entry !== null),
            ),
          ];
          const kind = compound[1] === "id" ? "primary" : compound[1];
          if (columns.length > 0) {
            records.push(
              recordCandidate({
                category: "key",
                dialect: "prisma",
                signature: keySignature(entity, compound[1], kind),
                details: { kind, columns },
                path,
                line: braceLine + bodyIndex,
              }),
            );
          }
        }
        continue;
      }
      const fieldMatch = trimmed.match(
        /^([A-Za-z_]\w*)\s+([A-Za-z_]\w*(?:\?|\[\])?)(?:\s+(@.*))?$/,
      );
      if (!fieldMatch) continue;
      const name = safeLabel(fieldMatch[1]);
      if (name === null) continue;
      const type = fieldMatch[2];
      const attributes = fieldMatch[3] ?? "";
      const arrayType = type.endsWith("[]");
      const optional = type.endsWith("?");
      const baseType = arrayType ? type.slice(0, -2) : optional ? type.slice(0, -1) : type;
      fields.push({
        name,
        type: baseType,
        arrayType,
        optional,
        attributes,
        line: braceLine + bodyIndex,
      });
    }
    for (const field of fields) {
      records.push(
        recordCandidate({
          category: "field",
          dialect: "prisma",
          signature: fieldSignature(entity, field.name),
          details: { type: field.type, nullable: field.optional },
          path,
          line: field.line,
        }),
      );
      if (field.attributes.includes("@id")) {
        records.push(
          recordCandidate({
            category: "key",
            dialect: "prisma",
            signature: keySignature(entity, field.name, "primary"),
            details: { kind: "primary", columns: [field.name] },
            path,
            line: field.line,
          }),
        );
      }
      if (field.attributes.includes("@unique")) {
        records.push(
          recordCandidate({
            category: "key",
            dialect: "prisma",
            signature: keySignature(entity, field.name, "unique"),
            details: { kind: "unique", columns: [field.name] },
            path,
            line: field.line,
          }),
        );
      }
      if (field.attributes.includes("@index") || field.attributes.includes("@@index")) {
        records.push(
          recordCandidate({
            category: "key",
            dialect: "prisma",
            signature: keySignature(entity, field.name, "index"),
            details: { kind: "index", columns: [field.name] },
            path,
            line: field.line,
          }),
        );
      }
      const relationAt = field.attributes.search(/@relation\s*\(/);
      const relationArgs = relationAt === -1 ? null : parenContent(field.attributes, relationAt);
      // `name`, `onDelete`, `map`, ... may appear in any order around these.
      const relationAttr = /\breferences\s*:\s*\[/.test(relationArgs ?? "")
        ? relationArgs.match(/\bfields\s*:\s*\[([^\]]*)\]/)
        : null;
      if (relationAttr) {
        const target = safeLabel(field.type);
        if (target !== null) {
          const columns = relationAttr[1]
            .split(",")
            .map((entry) => safeLabel(entry.trim()))
            .filter((entry) => entry !== null);
          records.push(
            recordCandidate({
              category: "relation",
              dialect: "prisma",
              signature: relationSignature(entity, target, "foreign_key"),
              details: { kind: "foreign_key", target },
              path,
              line: field.line,
            }),
          );
          if (columns.length > 0) {
            records.push(
              recordCandidate({
                category: "key",
                dialect: "prisma",
                signature: keySignature(entity, `${field.name}_foreign`, "foreign"),
                details: { kind: "foreign", columns },
                path,
                line: field.line,
              }),
            );
          }
          edges.push(
            relationEdgeCandidate({
              from: entity,
              to: target,
              kind: "foreign_key",
              path,
              line: field.line,
              matchedKey: matchedKeyForRecord(
                "relation",
                relationSignature(entity, target, "foreign_key"),
              ),
            }),
          );
        }
      } else if (/@relation/.test(field.attributes)) {
        diagnostics.push(diagnostic(path, "unverified", "NAME_ONLY", field.line));
      } else if (field.arrayType) {
        diagnostics.push(diagnostic(path, "unverified", "NAME_ONLY", field.line));
      }
    }
  }
  return { records, edges, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// Python models (SQLAlchemy + Django)
// ---------------------------------------------------------------------------

function pythonClassBlocks(text) {
  const blocks = [];
  const source = String(text ?? "");
  const lines = source.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const header = line.match(/^class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:\s*(?:#.*)?$/);
    if (!header) {
      index++;
      continue;
    }
    const indent = line.match(/^ */)[0].length;
    const body = [];
    let cursor = index + 1;
    while (cursor < lines.length) {
      const next = lines[cursor];
      if (next.trim() === "" || next.startsWith("\t")) {
        body.push(next);
        cursor++;
        continue;
      }
      const nextIndent = next.match(/^ */)[0].length;
      // A comment at or left of the `class` column does not end the body
      // (X-G1-4). It is kept as an empty line: commented-out code is not code.
      if (nextIndent <= indent && next.trimStart().startsWith("#")) {
        body.push("");
        cursor++;
        continue;
      }
      if (nextIndent > indent) {
        body.push(next);
        cursor++;
        continue;
      }
      break;
    }
    blocks.push({
      name: header[1],
      base: (header[2] ?? "").trim(),
      startLine: index + 1,
      body: body.join("\n"),
    });
    index = cursor;
  }
  return blocks;
}

function hasDjangoImport(source) {
  return /^[ \t]*(?:from\s+django(?:\.[A-Za-z_]\w*)*\s+import\s+[\w., ]*\bmodels\b|import\s+django(?:\.[A-Za-z_]\w*)*)/m.test(
    source,
  );
}

function djangoModelSignals(baseClasses, body, source) {
  const inheritsModel = /(?:^|[\s,])(?:models\.Model|django\.db\.models\.Model)(?:\s*[,)]|$)/.test(
    baseClasses,
  );
  if (inheritsModel) return true;
  const hasFieldAssignment = /^[ \t]*[A-Za-z_]\w*\s*=\s*models\.[A-Za-z_]\w*(?:Field)?\s*\(/m.test(
    body,
  );
  return hasFieldAssignment && hasDjangoImport(source);
}

// The related model of a Django relation field (`to=` or the first positional
// argument). Settings indirection and calls are not statically resolvable.
function djangoTarget(argsText) {
  const args = splitTopLevel(argsText, ",").map((entry) =>
    entry.replace(/^\s*(?:#[^\n]*\n\s*)*/, "").trim(),
  );
  const keyword = args.find((entry) => /^to\s*=/.test(entry));
  const value = keyword ? keyword.replace(/^to\s*=\s*/, "") : (args[0] ?? "");
  const literal = value.match(/^['"]([^'"]+)['"]/);
  if (literal) return safeLabel(literal[1]);
  const reference = value.match(/^([A-Za-z_][\w.]*)\s*(?:#|$)/)?.[1];
  if (reference === undefined || reference.startsWith("settings.")) return null;
  const last = reference.split(".").pop();
  return /^[A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(last) ? null : safeLabel(last);
}

function findCallArgsFrom(text, tokenIndex) {
  const nameMatch = text.slice(tokenIndex).match(/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/);
  if (!nameMatch) return null;
  const nameEnd = tokenIndex + nameMatch[0].length;
  const skip = text.slice(nameEnd).match(/^\s*/)[0].length;
  const parenIndex = nameEnd + skip;
  if (text[parenIndex] !== "(") return null;
  const close = findMatching(text, "(", ")", parenIndex);
  if (close === -1) return null;
  return { line: lineIndexOf(text, tokenIndex), args: text.slice(parenIndex + 1, close) };
}

function pythonColumnInfo(body, _path) {
  const columns = [];
  const fkTargets = [];
  const relationships = [];
  const pattern =
    /^[ \t]*([A-Za-z_]\w*)[ \t]*(?::([^=\n]+))?=\s*(?:(?:db|sa|sqlalchemy|orm)\.)?(Column|mapped_column)\s*\(/gm;
  for (const match of body.matchAll(pattern)) {
    const call = findCallArgsFrom(body, match.index + match[0].lastIndexOf(match[3]));
    if (call === null) continue;
    const name = match[1];
    const argText = call.args.trim();
    let explicitName = null;
    let rest = argText;
    const quoted = argText.match(/^['"]([^'"]+)['"]\s*(?:,|$)/);
    if (quoted) {
      explicitName = quoted[1];
      rest = argText.slice(quoted[0].length);
    }
    const columnName = safeLabel(explicitName ?? name);
    // The first positional argument is the type unless it is a keyword or a
    // constraint; a `Mapped[...]` annotation supplies it otherwise.
    const positional = rest.trim().match(/^([A-Za-z_][\w.]*)(?![\w.])(?!\s*=)/)?.[1] ?? null;
    const annotated =
      match[2]?.match(/\bMapped\[\s*(?:Optional\[\s*)?["']?([A-Za-z_][\w.]*)/)?.[1] ?? null;
    const type =
      positional !== null && !/(?:^|\.)ForeignKey$/.test(positional) ? positional : annotated;
    const foreign = argText.match(/ForeignKey\s*\(\s*['"]([^'"]+)['"]/);
    const primary = /\bprimary_key\s*=\s*True\b/.test(argText);
    const unique = /\bunique\s*=\s*True\b/.test(argText);
    const indexed = /\bindex\s*=\s*True\b/.test(argText);
    columns.push({ name: columnName, type, primary, unique, indexed, line: call.line });
    if (foreign) {
      const parts = foreign[1].split(".");
      const target = safeLabel(parts[0]);
      if (target !== null) fkTargets.push({ column: columnName, target, line: call.line });
    }
  }
  const relPattern =
    /^[ \t]*[A-Za-z_]\w*[ \t]*(?::[^=\n]+)?=\s*(?:(?:db|sa|orm)\.)?relationship\s*\(/gm;
  for (const match of body.matchAll(relPattern)) {
    relationships.push({ line: lineIndexOf(body, match.index) });
  }
  return { columns, fkTargets, relationships };
}

function extractPythonModels(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const source = String(text ?? "");

  const cachePattern = /\bCACHES\s*=\s*\{/g;
  for (const match of source.matchAll(cachePattern)) {
    const braceIndex = source.indexOf("{", match.index + match[0].length - 1);
    const braceEnd = findMatching(source, "{", "}", braceIndex);
    if (braceEnd === -1) continue;
    const block = source.slice(braceIndex + 1, braceEnd);
    const line = lineIndexOf(source, match.index);
    const seen = new Set();
    for (const keyMatch of block.matchAll(/^[ \t]*['"]?([A-Za-z0-9_-]+)['"]?\s*:/gm)) {
      const name = safeLabel(keyMatch[1]);
      if (name === null || seen.has(name)) continue;
      seen.add(name);
      records.push(
        recordCandidate({
          category: "cache",
          dialect: "django",
          signature: name,
          details: { scope: "config" },
          path,
          line,
        }),
      );
    }
  }

  const queueDictPattern = /\b(?:CELERY_TASK_QUEUES|CELERY_QUEUES)\s*=\s*\{/g;
  for (const match of source.matchAll(queueDictPattern)) {
    const braceIndex = source.indexOf("{", match.index + match[0].length - 1);
    const braceEnd = findMatching(source, "{", "}", braceIndex);
    if (braceEnd === -1) continue;
    const block = source.slice(braceIndex + 1, braceEnd);
    const line = lineIndexOf(source, match.index);
    const seen = new Set();
    for (const keyMatch of block.matchAll(/^[ \t]*['"]?([A-Za-z0-9_-]+)['"]?\s*:/gm)) {
      const name = safeLabel(keyMatch[1]);
      if (name === null || seen.has(name)) continue;
      seen.add(name);
      records.push(
        recordCandidate({
          category: "queue",
          dialect: "django",
          signature: name,
          details: { scope: "config" },
          path,
          line,
        }),
      );
    }
  }

  const queuePattern = /\bQueue\s*\(\s*['"]([^'"]+)['"]\s*,?/g;
  for (const match of source.matchAll(queuePattern)) {
    const name = safeLabel(match[1]);
    if (name === null) continue;
    records.push(
      recordCandidate({
        category: "queue",
        dialect: "rq",
        signature: name,
        details: { scope: "constructor" },
        path,
        line: lineIndexOf(source, match.index),
      }),
    );
  }

  for (const block of pythonClassBlocks(source)) {
    const classLine = block.startLine;
    const tableMatch = block.body.match(/^[ \t]*__tablename__\s*=\s*['"]([^'"]+)['"]/m);
    const isDjango = djangoModelSignals(block.base, block.body, source);
    const isSqlAlchemy = tableMatch !== null || /\b(?:Column|mapped_column)\s*\(/.test(block.body);
    if (!isDjango && !isSqlAlchemy) continue;

    const table = tableMatch ? safeLabel(tableMatch[1]) : null;
    const entity =
      table !== null ? table : isDjango ? safeLabel(block.name) : safeLabel(block.name);
    if (entity === null) continue;

    records.push(
      recordCandidate({
        category: "entity",
        dialect: isSqlAlchemy ? "sqlalchemy" : "django",
        signature: entitySignature(entity),
        details: { table: table ?? entity },
        path,
        line: classLine,
      }),
    );

    if (isSqlAlchemy) {
      const { columns, fkTargets, relationships } = pythonColumnInfo(block.body, path);
      for (const column of columns) {
        if (column.name === null) continue;
        records.push(
          recordCandidate({
            category: "field",
            dialect: "sqlalchemy",
            signature: fieldSignature(entity, column.name),
            details: { type: column.type, nullable: !column.primary },
            path,
            line: classLine + column.line,
          }),
        );
        if (column.primary) {
          records.push(
            recordCandidate({
              category: "key",
              dialect: "sqlalchemy",
              signature: keySignature(entity, column.name, "primary"),
              details: { kind: "primary", columns: [column.name] },
              path,
              line: classLine + column.line,
            }),
          );
        }
        if (column.unique) {
          records.push(
            recordCandidate({
              category: "key",
              dialect: "sqlalchemy",
              signature: keySignature(entity, column.name, "unique"),
              details: { kind: "unique", columns: [column.name] },
              path,
              line: classLine + column.line,
            }),
          );
        }
        if (column.indexed) {
          records.push(
            recordCandidate({
              category: "key",
              dialect: "sqlalchemy",
              signature: keySignature(entity, column.name, "index"),
              details: { kind: "index", columns: [column.name] },
              path,
              line: classLine + column.line,
            }),
          );
        }
      }
      for (const fk of fkTargets) {
        records.push(
          recordCandidate({
            category: "key",
            dialect: "sqlalchemy",
            signature: keySignature(entity, `${fk.column}_foreign`, "foreign"),
            details: { kind: "foreign", columns: [fk.column] },
            path,
            line: classLine + fk.line,
          }),
        );
        const signature = relationSignature(entity, fk.target, "foreign_key");
        records.push(
          recordCandidate({
            category: "relation",
            dialect: "sqlalchemy",
            signature,
            details: { kind: "foreign_key", target: fk.target },
            path,
            line: classLine + fk.line,
          }),
        );
        edges.push(
          relationEdgeCandidate({
            from: entity,
            to: fk.target,
            kind: "foreign_key",
            path,
            line: classLine + fk.line,
            matchedKey: matchedKeyForRecord("relation", signature),
          }),
        );
      }
      for (const relationship of relationships) {
        diagnostics.push(
          diagnostic(path, "unverified", "NAME_ONLY", classLine + relationship.line),
        );
      }
      continue;
    }

    if (isDjango) {
      // Managers and other `models.*()` attributes are not fields.
      const fieldPattern =
        /^[ \t]*([A-Za-z_]\w*)\s*=\s*(models\.\w*(?:Field|ForeignKey|ForeignObject))\s*\(/gm;
      for (const match of block.body.matchAll(fieldPattern)) {
        const call = findCallArgsFrom(block.body, match.index + match[0].indexOf("models."));
        const argsText = call ? call.args : "";
        const name = safeLabel(match[1]);
        const type = match[2].split(".").pop() ?? null;
        if (name === null) continue;
        const fieldLine = lineIndexOf(block.body, match.index) + classLine;
        const primary = /\bprimary_key\s*=\s*True\b/.test(argsText);
        const unique = /\bunique\s*=\s*True\b/.test(argsText);
        const indexed = /\bdb_index\s*=\s*True\b/.test(argsText);
        records.push(
          recordCandidate({
            category: "field",
            dialect: "django",
            signature: fieldSignature(entity, name),
            details: { type, nullable: !primary },
            path,
            line: fieldLine,
          }),
        );
        if (primary) {
          records.push(
            recordCandidate({
              category: "key",
              dialect: "django",
              signature: keySignature(entity, name, "primary"),
              details: { kind: "primary", columns: [name] },
              path,
              line: fieldLine,
            }),
          );
        }
        if (unique) {
          records.push(
            recordCandidate({
              category: "key",
              dialect: "django",
              signature: keySignature(entity, name, "unique"),
              details: { kind: "unique", columns: [name] },
              path,
              line: fieldLine,
            }),
          );
        }
        if (indexed) {
          records.push(
            recordCandidate({
              category: "key",
              dialect: "django",
              signature: keySignature(entity, name, "index"),
              details: { kind: "index", columns: [name] },
              path,
              line: fieldLine,
            }),
          );
        }
        if (
          match[2].includes("ForeignKey") ||
          match[2].includes("OneToOneField") ||
          match[2].includes("ManyToManyField")
        ) {
          const target = djangoTarget(argsText);
          const kind = match[2].includes("ManyToManyField")
            ? "many_to_many"
            : match[2].includes("OneToOneField")
              ? "one_to_one"
              : "foreign_key";
          if (target === null) {
            diagnostics.push(diagnostic(path, "unverified", "UNRESOLVED", fieldLine));
          } else {
            const signature = relationSignature(entity, target, kind);
            records.push(
              recordCandidate({
                category: "relation",
                dialect: "django",
                signature,
                details: { kind, target },
                path,
                line: fieldLine,
              }),
            );
            edges.push(
              relationEdgeCandidate({
                from: entity,
                to: target,
                kind,
                path,
                line: fieldLine,
                matchedKey: matchedKeyForRecord("relation", signature),
              }),
            );
          }
        }
      }
    }
  }

  return { records, edges, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// JavaScript / TypeScript models (Sequelize)
// ---------------------------------------------------------------------------

function sequelizeAttributes(text, startIndex) {
  const open = text.indexOf("{", startIndex);
  if (open === -1) return null;
  const close = findMatching(text, "{", "}", open);
  if (close === -1) return null;
  return { block: text.slice(open + 1, close), offset: open + 1 };
}

function extractJavascriptModels(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const source = String(text ?? "");

  const definePattern = /\bsequelize\.define\s*\(/g;
  for (const match of source.matchAll(definePattern)) {
    const parenIndex = source.indexOf("(", match.index + match[0].length - 1);
    const close = findMatching(source, "(", ")", parenIndex);
    if (close === -1) continue;
    const call = source.slice(parenIndex + 1, close);
    const nameMatch = call.match(/^\s*['"]([^'"]+)['"]\s*,/);
    if (!nameMatch) continue;
    const entity = safeLabel(nameMatch[1]);
    if (entity === null) continue;
    const line = lineIndexOf(source, match.index);
    const attrs = sequelizeAttributes(call, call.indexOf(nameMatch[0]) + nameMatch[0].length);
    records.push(
      recordCandidate({
        category: "entity",
        dialect: "sequelize",
        signature: entitySignature(entity),
        details: { table: entity },
        path,
        line,
      }),
    );
    if (!attrs) continue;
    records.push(
      ...sequelizeAttributeRecords(
        entity,
        attrs.block,
        parenIndex + 1 + attrs.offset,
        source,
        path,
      ),
    );
  }

  const classes = [
    ...source.matchAll(/\bclass\s+([A-Za-z_]\w*)(\s+extends\s+(?:[A-Za-z_]\w*\.)?Model\b)?/g),
  ];
  const initPattern = /\b([A-Za-z_]\w*)\.init\s*\(/g;
  for (const match of source.matchAll(initPattern)) {
    const parenIndex = match.index + match[0].length - 1;
    const close = findMatching(source, "(", ")", parenIndex);
    if (close === -1) continue;
    const call = source.slice(parenIndex + 1, close);
    if (!/^\s*\{/.test(call)) continue;
    const attrs = sequelizeAttributes(call, 0);
    if (!attrs) continue;
    // `User.init` names its class; `super.init`/`this.init` use the enclosing one.
    const receiver = match[1];
    const owner =
      receiver === "super" || receiver === "this"
        ? classes.findLast((entry) => entry.index < match.index)
        : classes.find((entry) => entry[1] === receiver && entry[2] !== undefined);
    const entity = owner?.[2] === undefined ? null : safeLabel(owner[1]);
    if (entity === null) continue;
    records.push(
      recordCandidate({
        category: "entity",
        dialect: "sequelize",
        signature: entitySignature(entity),
        details: { table: entity },
        path,
        line: lineIndexOf(source, match.index),
      }),
    );
    records.push(
      ...sequelizeAttributeRecords(
        entity,
        attrs.block,
        parenIndex + 1 + attrs.offset,
        source,
        path,
      ),
    );
  }

  const associationPattern =
    /([A-Za-z_]\w*)\.(belongsTo|belongsToMany|hasMany|hasOne)\s*\(\s*(?:['"]([^'"]+)['"]|([A-Za-z_]\w*))/g;
  for (const match of source.matchAll(associationPattern)) {
    const from = safeLabel(match[1]);
    const target = safeLabel(match[3] ?? match[4]);
    if (from === null || target === null) continue;
    const method = match[2];
    const line = lineIndexOf(source, match.index);
    const kind =
      method === "belongsTo"
        ? "belongs_to"
        : method === "belongsToMany"
          ? "belongs_to_many"
          : method === "hasOne"
            ? "has_one"
            : "has_many";
    if (kind === "belongs_to" || kind === "belongs_to_many") {
      const signature = relationSignature(from, target, kind);
      records.push(
        recordCandidate({
          category: "relation",
          dialect: "sequelize",
          signature,
          details: { kind, target },
          path,
          line,
        }),
      );
      edges.push(
        relationEdgeCandidate({
          from,
          to: target,
          kind,
          path,
          line,
          matchedKey: matchedKeyForRecord("relation", signature),
        }),
      );
    } else {
      diagnostics.push(diagnostic(path, "unverified", "NAME_ONLY", line));
    }
  }

  const queuePattern = /\bnew\s+(?:Bull\s+)?Queue\s*\(\s*['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(queuePattern)) {
    const name = safeLabel(match[1]);
    if (name === null) continue;
    records.push(
      recordCandidate({
        category: "queue",
        dialect: "bullmq",
        signature: name,
        details: { scope: "constructor" },
        path,
        line: lineIndexOf(source, match.index),
      }),
    );
  }
  const createQueuePattern = /\bcreateQueue\s*\(\s*['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(createQueuePattern)) {
    const name = safeLabel(match[1]);
    if (name === null) continue;
    records.push(
      recordCandidate({
        category: "queue",
        dialect: "bullmq",
        signature: name,
        details: { scope: "constructor" },
        path,
        line: lineIndexOf(source, match.index),
      }),
    );
  }
  const cachePattern = /\bnew\s+Cache\s*\(\s*['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(cachePattern)) {
    const name = safeLabel(match[1]);
    if (name === null) continue;
    records.push(
      recordCandidate({
        category: "cache",
        dialect: "js-cache",
        signature: name,
        details: { scope: "constructor" },
        path,
        line: lineIndexOf(source, match.index),
      }),
    );
  }
  const createCachePattern = /\bcreateCache\s*\(\s*['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(createCachePattern)) {
    const name = safeLabel(match[1]);
    if (name === null) continue;
    records.push(
      recordCandidate({
        category: "cache",
        dialect: "js-cache",
        signature: name,
        details: { scope: "constructor" },
        path,
        line: lineIndexOf(source, match.index),
      }),
    );
  }

  return { records, edges, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// Rust models (Diesel)
// ---------------------------------------------------------------------------

function extractRustModels(text, path) {
  const records = [];
  const edges = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const structTable = new Map();

  const tableNamePattern =
    /#\[table_name\s*=\s*"([^"]+)"\]\s*(?:#\[[^\]]*\]\s*)*pub\s+struct\s+([A-Za-z_]\w*)/g;
  for (const match of source.matchAll(tableNamePattern)) {
    const table = safeLabel(match[1]);
    if (table !== null) structTable.set(match[2], table);
  }

  const tablePattern = /\btable!\s*\{\s*([A-Za-z0-9_]+)\s*\(\s*([^)]*)\)\s*\{([\s\S]*?)\}\s*\}/dg;
  for (const match of source.matchAll(tablePattern)) {
    const entity = safeLabel(match[1]);
    if (entity === null) continue;
    const line = lineIndexOf(source, match.index);
    records.push(
      recordCandidate({
        category: "entity",
        dialect: "diesel",
        signature: entitySignature(entity),
        details: { table: entity },
        path,
        line,
      }),
    );
    const primaryColumns = [
      ...new Set(
        match[2]
          .split(",")
          .map((entry) => safeLabel(entry.trim()))
          .filter((entry) => entry !== null),
      ),
    ];
    if (primaryColumns.length > 0) {
      records.push(
        recordCandidate({
          category: "key",
          dialect: "diesel",
          signature: keySignature(entity, "primary_key", "primary"),
          details: { kind: "primary", columns: primaryColumns },
          path,
          line,
        }),
      );
    }
    const body = match[3];
    const bodyLine = lineIndexOf(source, match.indices[3][0]);
    for (const [bodyIndex, rawLine] of body.split(/\r?\n/).entries()) {
      const trimmed = rawLine.trim();
      const columnMatch = trimmed.match(/^([A-Za-z0-9_]+)\s+->\s+([A-Za-z_][\w<>:]*)/);
      if (!columnMatch) continue;
      const name = safeLabel(columnMatch[1]);
      if (name === null) continue;
      const type = columnMatch[2];
      records.push(
        recordCandidate({
          category: "field",
          dialect: "diesel",
          signature: fieldSignature(entity, name),
          details: { type, nullable: false },
          path,
          line: bodyLine + bodyIndex,
        }),
      );
    }
  }

  const belongsPattern =
    /#\[belongs_to\s*\(\s*([A-Za-z_]\w*)\s*\)\]\s*(?:#\[[^\]]*\]\s*)*pub\s+struct\s+([A-Za-z_]\w*)/g;
  for (const match of source.matchAll(belongsPattern)) {
    const from = structTable.get(match[2]) ?? safeLabel(match[2]);
    const targetStruct = match[1];
    const target = structTable.get(targetStruct) ?? safeLabel(targetStruct);
    if (from === null || target === null) continue;
    const line = lineIndexOf(source, match.index);
    const signature = relationSignature(from, target, "belongs_to");
    records.push(
      recordCandidate({
        category: "relation",
        dialect: "diesel",
        signature,
        details: { kind: "belongs_to", target },
        path,
        line,
      }),
    );
    edges.push(
      relationEdgeCandidate({
        from,
        to: target,
        kind: "belongs_to",
        path,
        line,
        matchedKey: matchedKeyForRecord("relation", signature),
      }),
    );
  }

  return { records, edges, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// Per-file dispatch
// ---------------------------------------------------------------------------

/**
 * Extract data-architecture candidate records from one bounded artifact.
 *
 * @param {object} input - `{ path, text, value, format, ecosystem }`.
 * @returns {{ records: object[], edges: object[], diagnostics: object[],
 *   capped: object }} Candidate records (not yet frozen; the model validates
 *   and freezes them), unresolved edge candidates, diagnostics, and per-file
 *   cap flags. Never throws on content; malformed or unsupported content
 *   produces diagnostics.
 */
export function extractDataArtifact({ path, text, _value, _format, _ecosystem }) {
  const classification = classifyDataPath(path);
  const migration = migrationKindOf(path);
  const source = String(text ?? "");
  const other = {
    records: [],
    edges: [],
    diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")],
    capped: {},
  };

  if (isExcludedDataPath(path)) {
    return { records: [], edges: [], diagnostics: [], capped: {} };
  }

  if (migration !== null) {
    if (migration === "django")
      return boundedCollections(extractDjangoMigration(source, path), path);
    if (migration === "alembic") return boundedCollections(extractAlembic(source, path), path);
    if (migration === "sequelize")
      return boundedCollections(extractSequelizeMigration(source, path), path);
    if (migration === "prisma")
      return boundedCollections(extractSqlMigration(source, path, "prisma"), path);
    return boundedCollections(extractSqlMigration(source, path, migration), path);
  }

  switch (classification.kind) {
    case "sql":
      return boundedCollections(extractSql(source, path), path);
    case "prisma":
      return boundedCollections(extractPrisma(source, path), path);
    case "python":
      return boundedCollections(extractPythonModels(source, path), path);
    case "javascript":
    case "typescript":
      return boundedCollections(extractJavascriptModels(source, path), path);
    case "rust":
      return boundedCollections(extractRustModels(source, path), path);
    default:
      return other;
  }
}
