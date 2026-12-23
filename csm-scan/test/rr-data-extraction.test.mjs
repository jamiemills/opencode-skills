// Regression tests for review findings G1-02, G1-03, G1-06, G1-14, G1-15 and
// G1-18 (Data Architecture dimension).

import assert from "node:assert/strict";
import { test } from "node:test";

import { maskRustCommentsAndStrings } from "../lib/scan/deep/architecture/rust-mask.mjs";
import { extractDataArtifact } from "../lib/scan/deep/data/extractor.mjs";
import { buildDataModel } from "../lib/scan/deep/data/model.mjs";
import { scan } from "../lib/scan/deep/data/scanner.mjs";
import { withFixture } from "./harness.mjs";

function extract(path, text) {
  return extractDataArtifact({ path, text, value: null, format: "text", ecosystem: null });
}

const of = (result, category) => result.records.filter((record) => record.category === category);
const signatures = (result, category) => of(result, category).map((record) => record.signature);
const edges = (result) => result.edges.map(({ from, to, kind }) => `${from}>${to}:${kind}`);
const keys = (result) =>
  of(result, "key").map((r) => `${r.signature}(${r.details.columns.join(",")})`);
const lineOf = (result, signature, category = "field") =>
  of(result, category).find((record) => record.signature === signature)?.line;

// ---------------------------------------------------------------------------
// G1-02 — table-level constraints
// ---------------------------------------------------------------------------

test("G1-02: table-level PRIMARY KEY, UNIQUE, KEY and INDEX constraints are recorded", () => {
  const result = extract(
    "a.sql",
    [
      "CREATE TABLE t (",
      "  a int, b int,",
      "  PRIMARY KEY (a, b),",
      "  UNIQUE (b),",
      "  UNIQUE (a),",
      "  KEY ix (a),",
      "  INDEX (b DESC),",
      "  FULLTEXT KEY ft (a)",
      ");",
    ].join("\n"),
  );
  assert.deepEqual(keys(result), [
    "t:primary:primary(a,b)",
    "t:unique:unique(b)",
    "t:unique_a:unique(a)",
    "t:ix:index(a)",
    "t:index:index(b)",
    "t:ft:index(a)",
  ]);
  assert.deepEqual(signatures(result, "field"), ["t:a", "t:b"]);
});

test("G1-02: lowercase primary key is primary, and named constraints keep their name", () => {
  const result = extract(
    "a.sql",
    'create table t (a int, b int, primary key (a), constraint "uq_b" unique (b));',
  );
  assert.deepEqual(keys(result), ["t:primary:primary(a)", "t:uq_b:unique(b)"]);
  assert.deepEqual(signatures(result, "field"), ["t:a", "t:b"]);
});

test("G1-02: columns named key/index are columns; CHECK, EXCLUDE and LIKE are not", () => {
  const result = extract(
    "a.sql",
    [
      "create table t (",
      "  key text not null,",
      "  index int,",
      "  check (index > 0),",
      "  exclude using gist (index WITH =),",
      "  like other including all",
      ");",
      "create table u (key varchar(10), index decimal(10,2));",
    ].join("\n"),
  );
  assert.deepEqual(signatures(result, "field"), ["t:key", "t:index", "u:key", "u:index"]);
  assert.deepEqual(keys(result), []);
});

// ---------------------------------------------------------------------------
// G1-03 — one unusual declaration must not wipe the dimension
// ---------------------------------------------------------------------------

const LONG = "a".repeat(129);

test("G1-03: a non-ASCII enum value keeps the field and builds a model", () => {
  const result = extract("a.sql", "CREATE TABLE t (s ENUM('naïve','x'), n int);");
  const model = buildDataModel(result);
  assert.deepEqual(
    model.fields.map((f) => `${f.signature}:${f.details.type}`),
    ["t:n:int", "t:s:ENUM"],
  );
});

test("G1-03: an out-of-bounds declaration is rejected alone, with a diagnostic", () => {
  const result = extract(
    "a.sql",
    `CREATE TABLE ${LONG} (id int);\nCREATE TABLE ok (id int REFERENCES ${LONG}(id));\nCREATE TABLE d (a int, PRIMARY KEY (a, a));`,
  );
  const model = buildDataModel(result);
  assert.deepEqual(
    model.entities.map((e) => e.signature),
    ["d", "ok"],
  );
  assert.ok(model.diagnostics.some((d) => d.reason === "INVALID_RECORD"));
  // A repeated column in a key is collapsed rather than rejected.
  assert.deepEqual(model.keys.find((k) => k.signature === "d:primary:primary").details.columns, [
    "a",
  ]);
});

test("G1-03: Django merge migrations with many dependencies and long names survive", () => {
  const deps = Array.from({ length: 33 }, (_, i) => `("a","m${i}")`).join(",");
  const many = extract(
    "app/migrations/0002_merge.py",
    `class Migration:\n    dependencies = [${deps}, ("a","m0")]\n`,
  );
  const manyModel = buildDataModel(many);
  assert.equal(manyModel.migrations.length, 1);
  assert.equal(manyModel.migrations[0].details.dependencies.length, 32);
  assert.ok(manyModel.diagnostics.some((d) => d.reason === "CAP"));

  const app = "averyveryveryveryverylongapplicationname_for_reporting";
  const name = "0042_alter_customerreportconfiguration_default_export_format_and_more_fields_x";
  const first = extract(`${app}/migrations/${name}.py`, "dependencies = []\n");
  const next = extract(
    `${app}/migrations/0043_next.py`,
    `dependencies = [("${app}", "${name}")]\n`,
  );
  const model = buildDataModel({
    records: [...first.records, ...next.records],
    edges: [...first.edges, ...next.edges],
  });
  assert.equal(model.migrations.length, 2);
  assert.equal(model.edges.length, 1);
});

test("G1-03: scan keeps the other declarations and does not claim a complete search", async () => {
  await withFixture(
    "rr-data-bad-record",
    {
      "db/bad.sql": `CREATE TABLE ${LONG} (id int);\n`,
      "db/good.sql": "CREATE TABLE good (s ENUM('naïve'));\n",
    },
    async (dir) => {
      const { findings } = await scan(dir, {});
      assert.deepEqual(
        findings.entities.map((e) => e.signature),
        ["good"],
      );
      assert.equal(findings.searchSpace.complete, false);
      assert.ok(findings.diagnostics.some((d) => d.reason === "INVALID_RECORD"));
    },
  );
});

// ---------------------------------------------------------------------------
// G1-06 — common syntax
// ---------------------------------------------------------------------------

test("G1-06: ALTER TABLE ADD CONSTRAINT / ADD COLUMN (pg_dump and Prisma style)", () => {
  const result = extract(
    "db/schema.sql",
    [
      "CREATE TABLE public.users (id int);",
      "CREATE TABLE public.posts (id int, author_id int);",
      "ALTER TABLE ONLY public.posts ADD CONSTRAINT posts_pkey PRIMARY KEY (id);",
      "ALTER TABLE ONLY public.posts",
      "    ADD CONSTRAINT fk FOREIGN KEY (author_id) REFERENCES public.users(id) ON DELETE CASCADE;",
      "ALTER TABLE public.users ADD COLUMN email text NOT NULL, ADD nick text, OWNER TO x;",
      'CREATE TABLE "Post" ("id" int, "authorId" int);',
      'CREATE TABLE "public"."User" ("id" int);',
      'ALTER TABLE "Post" ADD CONSTRAINT "Post_fkey" FOREIGN KEY ("authorId") REFERENCES "public"."User"("id");',
    ].join("\n"),
  );
  assert.deepEqual(edges(result), [
    "public.posts>public.users:foreign_key",
    "Post>public.User:foreign_key",
  ]);
  assert.ok(signatures(result, "field").includes("public.users:email"));
  assert.ok(signatures(result, "field").includes("public.users:nick"));
  assert.ok(keys(result).includes("public.posts:posts_pkey:primary(id)"));
  // Schema-qualified endpoints survive the privacy gate too.
  assert.deepEqual(
    buildDataModel(result).edges.map(({ from, to }) => `${from}>${to}`),
    ["entity@Post>entity@public/User", "entity@public/posts>entity@public/users"],
  );
});

test("G1-06: ALTER TABLE ADD of a constraint never records a column", () => {
  const forms = [
    "ADD CONSTRAINT q UNIQUE USING INDEX ix",
    "ADD CONSTRAINT p PRIMARY KEY USING INDEX ix",
    "ADD CONSTRAINT nn NOT NULL a",
    "ADD CONSTRAINT [DF_Orders_Status] DEFAULT ((0)) FOR [Status]",
    "ADD CONSTRAINT df$x DEFAULT 0 FOR a",
    "ADD CONSTRAINT q SOMETHING_NEW (a)",
    "ADD DEFAULT ((0)) FOR [Id]",
    "ADD PRIMARY KEY USING INDEX ix",
    "ADD UNIQUE USING INDEX ix",
    "ADD NOT NULL a",
    "ADD FULLTEXT (a)",
    "ADD SPATIAL (a)",
    "ADD SUPPLEMENTAL LOG DATA (ALL) COLUMNS",
    "ADD SEARCH OPTIMIZATION",
    "ADD (CONSTRAINT df DEFAULT 0 FOR a)",
  ];
  for (const form of forms) {
    const result = extract("a.sql", `ALTER TABLE [dbo].[Orders] ${form};`);
    assert.deepEqual(signatures(result, "field"), [], form);
  }
  // Quoted identifiers that spell a keyword are still columns.
  const quoted = extract("a.sql", 'ALTER TABLE t ADD "default" int, ADD [unique] int;');
  assert.deepEqual(signatures(quoted, "field"), ["t:default", "t:unique"]);
});

test("G1-06: CREATE TABLE modifiers, CREATE INDEX variants and bare REFERENCES", () => {
  const result = extract(
    "a.sql",
    [
      "CREATE UNLOGGED TABLE a (id int);",
      "CREATE TEMPORARY TABLE b (id int);",
      "CREATE OR REPLACE TABLE c (id int);",
      "CREATE INDEX CONCURRENTLY i1 ON a (id);",
      "CREATE INDEX i2 ON ONLY a USING btree (id DESC);",
      "CREATE UNIQUE INDEX ON a (id);",
      "CREATE TABLE d (u int REFERENCES a, v int, FOREIGN KEY (v) REFERENCES b);",
    ].join("\n"),
  );
  assert.deepEqual(signatures(result, "entity"), ["a", "b", "c", "d"]);
  assert.deepEqual(keys(result).slice(0, 3), [
    "a:i1:index(id)",
    "a:i2:index(id)",
    "a:a_id_idx:unique(id)",
  ]);
  assert.deepEqual(edges(result), ["d>a:foreign_key", "d>b:foreign_key"]);
});

test("G1-06: tables inside dollar-quoted bodies are not reported as tables", () => {
  const result = extract(
    "a.sql",
    "CREATE FUNCTION f() RETURNS void AS $fn$\nBEGIN;\nCREATE TABLE ghost (id int);\nEND;\n$fn$ LANGUAGE plpgsql;\nCREATE TABLE real (id int);",
  );
  assert.deepEqual(signatures(result, "entity"), ["real"]);
  assert.equal(lineOf(result, "real", "entity"), 6);
  assert.deepEqual(
    result.diagnostics.map((d) => `${d.reason}@${d.line}`),
    ["UNSUPPORTED@1"],
  );
});

test("G1-06: many unmatched dollar tags are processed in linear time", () => {
  const tags = Array.from({ length: 80_000 }, (_, i) => `$a${i}$ `).join("");
  const started = performance.now();
  const result = extract("a.sql", `${tags}\n;CREATE TABLE after_tags (id int);`);
  // Linear work takes well under a second; the quadratic lookup took over 15 s.
  assert.ok(performance.now() - started < 4_000, "dollar-tag lookup is not linear");
  assert.deepEqual(signatures(result, "entity"), ["after_tags"]);
});

test("G1-06: a dollar body closes at the next matching tag, even an overlapping one", () => {
  const result = extract(
    "a.sql",
    "SELECT $x$ $y$ $x$;\nSELECT $a$a$;\nSELECT $$ $z$ $$;\nCREATE TABLE real_one (id int);",
  );
  assert.deepEqual(signatures(result, "entity"), ["real_one"]);
  assert.equal(lineOf(result, "real_one", "entity"), 4);
});

test("G1-06: Prisma @relation with a name or onDelete makes an edge", () => {
  const result = extract(
    "prisma/schema.prisma",
    [
      "model User {",
      "  id Int @id",
      "}",
      "model Post {",
      "  id Int @id",
      "  authorId Int",
      "  author User @relation(fields: [authorId], references: [id], onDelete: Cascade)",
      "  editorId Int",
      '  editor User @relation("ed", fields: [editorId], references: [id])',
      '  @@index([authorId], map: "x")',
      "}",
    ].join("\n"),
  );
  assert.deepEqual(edges(result), ["Post>User:foreign_key", "Post>User:foreign_key"]);
  assert.deepEqual(result.diagnostics, []);
  assert.ok(keys(result).includes("Post:index:index(authorId)"));
});

test("G1-06: Flask-SQLAlchemy db.Column and SQLAlchemy 2.0 mapped_column", () => {
  const result = extract(
    "app/models.py",
    [
      "class User(db.Model):",
      '    __tablename__ = "users"',
      "    id = db.Column(db.Integer, primary_key=True)",
      '    org_id = db.Column(db.Integer, db.ForeignKey("orgs.id"))',
      "",
      "class Post(Base):",
      '    __tablename__ = "posts"',
      "    id: Mapped[int] = mapped_column(primary_key=True)",
      '    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))',
      "    title = mapped_column(String(10))",
      '    author: Mapped["User"] = relationship()',
    ].join("\n"),
  );
  assert.deepEqual(
    of(result, "field").map((f) => `${f.signature}:${f.details.type}`),
    [
      "users:id:db.Integer",
      "users:org_id:db.Integer",
      "posts:id:int",
      "posts:user_id:int",
      "posts:title:String",
    ],
  );
  assert.deepEqual(edges(result), ["users>orgs:foreign_key", "posts>users:foreign_key"]);
  assert.deepEqual(
    result.diagnostics.map((d) => `${d.reason}@${d.line}`),
    ["NAME_ONLY@11"],
  );
});

test("G1-06: Sequelize class extends Model with U.init and super.init", () => {
  const result = extract(
    "src/user.js",
    [
      "class User extends Model {}",
      "User.init({ name: DataTypes.STRING, email: { type: DataTypes.STRING, unique: true } }, { sequelize });",
      "class Org extends Sequelize.Model {",
      "  static setup(sequelize) {",
      "    return super.init({ id: DataTypes.INTEGER }, { sequelize });",
      "  }",
      "}",
      "cache.init({ size: 1 });",
    ].join("\n"),
  );
  assert.deepEqual(signatures(result, "entity"), ["User", "Org"]);
  assert.deepEqual(signatures(result, "field"), ["User:name", "User:email", "Org:id"]);
  assert.ok(keys(result).includes("User:email:unique(email)"));
});

test("G1-06: current Alembic template with annotated revision variables", () => {
  const result = extract(
    "alembic/versions/abc_x.py",
    "from typing import Union\n\nrevision: str = 'abc'\ndown_revision: Union[str, None] = 'def'\n",
  );
  assert.deepEqual(result.diagnostics, []);
  assert.equal(of(result, "migration")[0].details.alias, "alembic:abc");
  assert.equal(of(result, "migration")[0].line, 3);
  assert.equal(result.edges[0].fromAlias, "alembic:def");
  assert.equal(result.edges[0].line, 4);
});

test("G1-06: a long dotted name cannot stall identifier matching", () => {
  const started = performance.now();
  extract("a.sql", `CREATE TABLE ${"a.".repeat(5000)}! (id int);`);
  extract("a.sql", `ALTER TABLE ${"a.".repeat(5000)}!`);
  assert.ok(performance.now() - started < 5000);
});

// ---------------------------------------------------------------------------
// G1-14 — Django targets, managers, Sequelize types
// ---------------------------------------------------------------------------

test("G1-14: Django settings targets, to= keyword and managers", () => {
  const result = extract(
    "app/models.py",
    [
      "from django.db import models",
      "",
      "class Post(models.Model):",
      "    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)",
      '    tag = models.ForeignKey(to="Tag", on_delete=models.CASCADE)',
      "    cat = models.ForeignKey(on_delete=models.CASCADE, to=Category)",
      "    objects = models.Manager()",
    ].join("\n"),
  );
  assert.deepEqual(edges(result), ["Post>Tag:foreign_key", "Post>Category:foreign_key"]);
  assert.deepEqual(signatures(result, "field"), ["Post:owner", "Post:tag", "Post:cat"]);
  assert.deepEqual(
    result.diagnostics.map((d) => `${d.reason}@${d.line}`),
    ["UNRESOLVED@4"],
  );
});

test("G1-14: Sequelize shorthand and object-form types", () => {
  const result = extract(
    "src/m.js",
    [
      "const U = sequelize.define('users', {",
      "  name: DataTypes.STRING,",
      "  age: { allowNull: false, type: DataTypes.INTEGER },",
      "  code: DataTypes.STRING(64),",
      "  other: { field: 'x' },",
      "});",
    ].join("\n"),
  );
  const migration = extract(
    "migrations/001.js",
    "queryInterface.createTable('t', { a: Sequelize.INTEGER, b: { type: Sequelize.TEXT } });",
  );
  const types = (r) => of(r, "field").map((f) => f.details.type);
  assert.deepEqual(types(result), ["STRING", "INTEGER", "STRING(64)", "Unknown"]);
  assert.deepEqual(types(migration), ["INTEGER", "TEXT"]);
});

// ---------------------------------------------------------------------------
// G1-15 — evidence lines
// ---------------------------------------------------------------------------

test("G1-15: a multi-line block comment does not shift SQL lines", () => {
  const result = extract("a.sql", "/*\n 2\n 3\n 4\n*/\nCREATE TABLE t (id int);");
  assert.equal(lineOf(result, "t", "entity"), 6);
});

test("G1-15: SQL fields, keys and relations cite their own definition line", () => {
  const result = extract(
    "a.sql",
    "CREATE TABLE t (\n  id int,\n  u int REFERENCES v(id),\n\n  PRIMARY KEY (id)\n);",
  );
  assert.equal(lineOf(result, "t:id"), 2);
  assert.equal(lineOf(result, "t:u"), 3);
  assert.equal(lineOf(result, "t:v:foreign_key", "relation"), 3);
  assert.equal(lineOf(result, "t:primary:primary", "key"), 5);
  assert.equal(result.edges[0].line, 3);
});

test("G1-15: Prisma and Diesel fields whose name is a substring of an earlier one", () => {
  const prisma = extract("prisma/schema.prisma", "model A {\n  userid Int\n  x Int\n  id Int\n}");
  assert.equal(lineOf(prisma, "A:id"), 4);
  const diesel = extract(
    "src/schema.rs",
    "table! {\n  posts (id) {\n    user_id -> Int4,\n    title -> Text,\n    id -> Int4,\n  }\n}",
  );
  assert.equal(lineOf(diesel, "posts:user_id"), 3);
  assert.equal(lineOf(diesel, "posts:id"), 5);
});

test("G1-15: Django and Sequelize field lines survive blank lines", () => {
  const django = extract(
    "app/models.py",
    "from django.db import models\n\nclass Post(models.Model):\n    title = models.CharField()\n\n\n\n    body = models.TextField()\n",
  );
  assert.equal(lineOf(django, "Post:title"), 4);
  assert.equal(lineOf(django, "Post:body"), 8);
  const sequelize = extract(
    "src/m.js",
    "const U = sequelize.define('users', {\n  a: DataTypes.STRING,\n\n  b: DataTypes.STRING,\n});",
  );
  assert.equal(lineOf(sequelize, "users:a"), 2);
  assert.equal(lineOf(sequelize, "users:b"), 4);
});

test("G1-15: long blank runs are processed in linear time", () => {
  const started = performance.now();
  extract("alembic/versions/a.py", "\n".repeat(80_000));
  extract("app/models.py", `class A(Base):\n${"\n".repeat(80_000)}    x = Column(Integer)\n`);
  assert.ok(performance.now() - started < 5000);
});

// ---------------------------------------------------------------------------
// G1-18 — the read cap follows priority
// ---------------------------------------------------------------------------

test("G1-18: SQL late in the alphabet is read ahead of low-priority source", async () => {
  const files = {
    "zz/schema.sql": "CREATE TABLE important (id int);\n",
    "zz/migrations/1.sql": "CREATE TABLE migrated (id int);\n",
  };
  for (let index = 0; index < 520; index++) files[`lib/f${index}.js`] = "export const x = 1;\n";
  await withFixture("rr-data-priority", files, async (dir) => {
    const { findings } = await scan(dir, {});
    assert.deepEqual(
      findings.entities.map((e) => e.signature),
      ["important", "migrated"],
    );
    assert.equal(findings.searchSpace.capped, true);
    assert.equal(findings.searchSpace.complete, false);
    assert.equal(findings.searchSpace.omittedCount, 10);
  });
});

// ---------------------------------------------------------------------------
// X-G1-2, X-G1-4 — Django one-to-one relations and column-0 comments
// ---------------------------------------------------------------------------

test("X-G1-2: every OneToOneField form gives a relation and an edge", () => {
  for (const field of [
    "models.OneToOneField('Tag', on_delete=1)",
    "models.OneToOneField(to='Tag', on_delete=1)",
    "models.OneToOneField(Tag, on_delete=models.CASCADE)",
  ]) {
    const result = extract(
      "app/models.py",
      `from django.db import models\nclass Tag(models.Model):\n    n = models.TextField()\nclass P(models.Model):\n    b = ${field}\n`,
    );
    const model = buildDataModel(result);
    assert.deepEqual(
      model.edges.map(({ from, to, kind }) => `${from}>${to}:${kind}`),
      ["entity@P>entity@Tag:one_to_one"],
      field,
    );
    assert.deepEqual(signatures({ records: model.relations }, "relation"), ["P:Tag:one_to_one"]);
    assert.deepEqual(model.diagnostics, [], field);
  }
});

test("X-G1-4: a column-0 comment does not end a model class", () => {
  const sa = extract(
    "app/models.py",
    "class U(Base):\n    __tablename__ = 'u'\n    id = Column(Integer)\n# legacy\n#\n    name = Column(String)\n",
  );
  assert.deepEqual(signatures(sa, "field"), ["u:id", "u:name"]);
  assert.equal(lineOf(sa, "u:name"), 6);
  const django = extract(
    "app/models.py",
    "from django.db import models\nclass U(models.Model):\n    a = models.TextField()\n# legacy\n    name = models.TextField()\n",
  );
  assert.deepEqual(signatures(django, "field"), ["U:a", "U:name"]);
});

test("X-G1-4: a commented-out column after a plain class does not make it a model", () => {
  const result = extract(
    "app/models.py",
    "class Helper:\n    pass\n# id = Column(Integer)\n\nclass Other:\n    pass\n",
  );
  assert.deepEqual(signatures(result, "entity"), []);
});

// ---------------------------------------------------------------------------
// X-G1-6 — the Rust mask (shared by the architecture and conventions scanners)
// ---------------------------------------------------------------------------

test("X-G1-6: tightly packed quote character literals do not hide later code", () => {
  for (const literals of [
    "['\\'','\"']",
    "[b'\\'',b'\"']",
    "['\\\\','\"']",
    "['\\u{22}','\"','x']",
    "['\"','\\n']",
  ]) {
    const masked = maskRustCommentsAndStrings(
      `const A: &[char] = &${literals};\nuse crate::b::X;\nfn f<'a>(x: &'a str) {} // "c\nuse crate::c::Y;\n`,
    );
    assert.match(masked, /^use crate::b::X;$/m, literals);
    assert.match(masked, /^use crate::c::Y;$/m, literals);
    assert.doesNotMatch(masked, /["\\]/, literals);
  }
});

// ---------------------------------------------------------------------------
// FU-052 — vendor ADD forms and multi-column ADD
// ---------------------------------------------------------------------------

test("FU-052 ALTER TABLE ADD forms", () => {
  const fields = (clause) => signatures(extract("a.sql", `ALTER TABLE t ${clause};\n`), "field");

  for (const clause of [
    "ADD GENERATED ALWAYS AS IDENTITY",
    "ADD GENERATED BY DEFAULT AS IDENTITY",
    "ADD VALUE 'x'",
    "ADD ROW DELETION POLICY (OLDER_THAN(c, INTERVAL 1 DAY))",
    "ADD PROJECTION p (SELECT a)",
    "ADD PROJECTION IF NOT EXISTS p (WITH 1 AS o SELECT o)",
    "ADD CLUSTERING KEY (a)",
  ]) {
    assert.deepEqual(fields(clause), [], clause);
  }
  for (const [clause, expected] of [
    ["ADD value text", ["value"]],
    ["ADD row int", ["row"]],
    ["ADD generated int", ["generated"]],
    ["ADD projection varchar(10)", ["projection"]],
    ["ADD clustering int", ["clustering"]],
    ["ADD a int, b int", ["a", "b"]],
    ["ADD a int, b decimal(10, 2) NOT NULL, c text", ["a", "b", "c"]],
    ["ADD [a] [int] NULL, [b] [nvarchar](50) NULL", ["a", "b"]],
    ["ADD a int, b uniqueidentifier, c money, d datetimeoffset", ["a", "b", "c", "d"]],
    ["ADD a int, ALGORITHM=INPLACE, LOCK=NONE", ["a"]],
    ["ADD a int, DROP COLUMN x", ["a"]],
    ["ADD a int, DROP date", ["a"]],
    ["ADD a int, MODIFY date datetime", ["a"]],
    ["ADD a int, CHANGE date created datetime", ["a"]],
    ["ADD a int, ALTER date SET DEFAULT 1", ["a"]],
    ["ADD a int, CHARACTER SET utf8mb4", ["a"]],
    ["ADD a int, DEFAULT CHARACTER SET utf8mb4", ["a"]],
    ["ADD a int, CHARSET binary", ["a"]],
    ["ADD a int, COLLATE binary", ["a"]],
    ["ADD a int, DROP COLUMN x, y int", ["a"]],
    ["DROP COLUMN x, y int", []],
  ]) {
    assert.deepEqual(
      fields(clause),
      expected.map((name) => `t:${name}`),
      clause,
    );
  }
});
