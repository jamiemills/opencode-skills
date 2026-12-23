// Regression tests for review findings G1-09a, G1-10a, G1-12 and G1-13 in the
// API Surface extractor.

import assert from "node:assert/strict";
import { test } from "node:test";

import { API_LIMITS, buildApiModel } from "../lib/scan/deep/api/model.mjs";
import { classifyPath, extractApiSurface } from "../lib/scan/deep/api/extractor.mjs";
import { scan } from "../lib/scan/deep/api/scanner.mjs";
import { extractJobNames, normalizeYamlIndent } from "../lib/scan/deep/operations.mjs";
import { withFixture } from "./harness.mjs";

function run(path, text) {
  const { format, ecosystem } = classifyPath(path);
  const result = extractApiSurface({ path, text, value: null, format, ecosystem });
  buildApiModel({ operations: result.operations, diagnostics: result.diagnostics });
  return result;
}

const of = (result, category) =>
  result.operations
    .filter((operation) => operation.category === category)
    .map((operation) => operation.signature)
    .toSorted();

const reasons = (result) => result.diagnostics.map(({ reason }) => reason);

const spec = (body) => `openapi: 3.0.3\ninfo:\n  title: T\n  version: "1"\n${body}`;
const PATHS = `paths:\n  /users:\n    get:\n      operationId: listUsers\n  /orders:\n    post:\n      responses: {}\n`;

test("G1-09a OpenAPI keeps paths after a multi-line plain scalar", () => {
  const result = run(
    "openapi.yaml",
    `openapi: 3.0.3\ninfo:\n  title: T\n  description: A long description that\n    continues on the next line.\n\n    And a second paragraph.\n  version: "1"\n${PATHS}`,
  );
  assert.deepEqual(of(result, "route"), ["GET:/users", "POST:/orders"]);
  assert.deepEqual(result.diagnostics, []);
});

test("G1-09a OpenAPI reads block scalars, anchors, multi-line values and compact sequences", () => {
  for (const info of [
    "  description: |\n    paths:\n      /fake:\n        get: {}\n\n    \tnot: yaml\n",
    "  description: >-\n    folded\n    text\n",
    '  description: "quoted over\npaths: not a key\n    lines"\n',
    "  contact:\n    a long plain value\n    on two lines\n",
    "  x-tags: [a,\n    b]\n",
    "  x-list:\n  - one\n  - name: two\n    in: query\n",
  ]) {
    const result = run("openapi.yaml", `openapi: 3.0.3\ninfo:\n${info}${PATHS}`);
    assert.deepEqual(of(result, "route"), ["GET:/users", "POST:/orders"], info);
    assert.deepEqual(result.diagnostics, [], info);
  }
  const anchored = run(
    "openapi.yaml",
    spec(`paths:\n  /a:\n    get: &g\n      operationId: a\n  /b:\n    get: *g\n`),
  );
  assert.deepEqual(of(anchored, "route"), ["GET:/a", "GET:/b"]);
  // an alias of unrelated data is never turned into an operation
  const opaque = run("openapi.yaml", spec(`x-d: &d\n  x: 1\npaths:\n  /a:\n    get: *d\n`));
  assert.deepEqual(opaque.operations, []);
  assert.deepEqual(reasons(opaque), ["PARSE_UNSUPPORTED"]);
  // anchors and aliases elsewhere in the document are harmless
  const shared = run(
    "openapi.yaml",
    spec(
      `paths:\n  /a:\n    get:\n      responses: &r\n        "200": {}\n    put:\n      responses: *r\n`,
    ),
  );
  assert.deepEqual(of(shared, "route"), ["GET:/a", "PUT:/a"]);
  assert.deepEqual(shared.diagnostics, []);
});

test("G1-09a OpenAPI never drops paths silently", () => {
  for (const body of [
    // alias used as a whole path item
    "paths:\n  /a: &item\n    get: {}\n  /b: *item\n",
    // merge key hides operations
    "x-common: &common\n  get: {}\npaths:\n  /a:\n    <<: *common\n",
    // bad indentation makes the shallow parser stop early
    "paths:\n    /a:\n      get: {}\n  /b:\n    get: {}\n",
    "info2:\n    a: 1\n  b: 2\npaths:\n  /a:\n    get: {}\n",
  ]) {
    const result = run("openapi.yaml", spec(body));
    assert.ok(result.diagnostics.length > 0, body);
  }
});

function timed(path, text, limitMs) {
  const started = performance.now();
  const result = run(path, text);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < limitMs, `${path} took ${Math.round(elapsed)}ms for ${text.length} bytes`);
  return result;
}

test("G1-10a span and line lookups are not quadratic in the match count", () => {
  const text = "a('x');\n".repeat(40_000) + "x.emit('e');\n".repeat(40_000);
  const result = timed("src/s.js", text, 5000);
  assert.equal(result.operations[0].signature, "event:emit:e");
  assert.equal(result.operations[0].line, 40_001);
});

test("G1-10a blank runs, unclosed blocks and path prefixes do not backtrack", () => {
  const blank = "\n".repeat(80_000);
  timed("src/app.js", blank, 2000);
  timed("cli.py", `@click.command()${blank}`, 2000);
  timed("a.proto", blank, 2000);
  timed("a.graphql", blank, 2000);
  timed("openapi/x.yaml", blank, 2000);
  timed("a.proto", "message A {\n".repeat(30_000), 2000);
  timed("src/index.js", `const a = 'x'${" ".repeat(80_000)}y`, 2000);
  timed("src/index.js", "export {".repeat(20_000), 2000);
  timed("src/r.rs", `x.route("/a", ${"a::".repeat(28)}zzz)`, 2000);
  timed("openapi.yaml", `openapi: 3.0.0\nx: a${" ".repeat(80_000)}b\n`, 2000);
  timed("src/app.js", `router.route(${" ".repeat(80_000)}(`, 2000);
  timed("src/app.js", `${"a$".repeat(40_000)}.get('/x', h)`, 2000);
});

test("G1-12 HTTP client calls are not server routes", () => {
  const result = run(
    "src/client.js",
    `import axios from 'axios';\nimport http from './http';\nconst api = axios.create({baseURL:'https://x.example'});\nexport const f = () => api.get('/users');\nexport const g = (d) => api.post('/users', d);\nexport const h = () => rest.get('/things');\n`,
  );
  assert.deepEqual(of(result, "route"), []);
});

test("G1-12 type-annotated HTTP client bindings are not server routes", () => {
  for (const annotation of [
    "AxiosInstance",
    "AxiosInstance | null",
    'import("axios").AxiosInstance',
    "ReturnType<typeof axios.create>",
    "Wrapper<Map<string, number>>",
  ]) {
    const result = run(
      "src/client.ts",
      `import axios from 'axios';\nexport const api: ${annotation} = axios.create({});\nexport const g = () => api.get('/users', { params: {} });\nexport const p = (d) => api.post('/users', d);\n`,
    );
    assert.deepEqual(of(result, "route"), [], annotation);
  }
  const field = run(
    "src/service.ts",
    "class S {\n  private readonly api?: AxiosInstance = axios.create({});\n  f(d) { return this.api.post('/users', d); }\n}\n",
  );
  assert.deepEqual(of(field, "route"), []);
  const parameter = run(
    "src/factory.ts",
    "export function f(base: string, api: AxiosInstance = axios.create({})) {\n  return api.post('/users', base);\n}\n",
  );
  assert.deepEqual(of(parameter, "route"), []);
  timed("src/a.ts", `a:${" ".repeat(80_000)},`, 2000);
  timed("src/b.ts", `${"a: b ".repeat(40_000)}`, 2000);
  timed("src/c.ts", `a: B${" ".repeat(80_000)},`, 2000);
});

test("G1-12 Express router idioms", () => {
  const result = run(
    "src/routes.js",
    "router.route('/users').get(list)\n  .post(create);\nrouter.get('/users/:id?', show);\nrouter.get(`/plain`, h);\nusersRouter.get('/x', h);\n",
  );
  assert.deepEqual(of(result, "route"), [
    "GET:/plain",
    "GET:/users",
    "GET:/users",
    "GET:/users/:id",
    "GET:/x",
    "POST:/users",
  ]);
  const odd = run("src/routes.js", "app.get('/a?b', h);\n");
  assert.deepEqual(reasons(odd), ["UNSUPPORTED"]);
});

test("G1-12 Flask and FastAPI receivers, tuple and multi-line methods", () => {
  const result = run(
    "app.py",
    `@app.route("/users",\n           methods=["POST"])\ndef f(): pass\n@app.route("/t", methods=("DELETE",))\ndef g(): pass\n@users_bp.route("/u", methods={"PUT"})\ndef h(): pass\n@user_router.get("/v")\ndef i(): pass\n@app.route("/d", doc="methods=['POST']")\ndef j(): pass\n`,
  );
  assert.deepEqual(of(result, "route"), ["DELETE:/t", "GET:/d", "GET:/v", "POST:/users", "PUT:/u"]);
});

test("G1-12 Django empty path and urlpatterns extensions", () => {
  const result = run(
    "proj/urls.py",
    `urlpatterns = [\n    path("", views.home),\n    path("admin/", admin.site.urls),\n]\nurlpatterns += [path("extra/", v)]\nurlpatterns.append(path("more/", v))\n`,
  );
  assert.deepEqual(of(result, "route"), ["ANY:/", "ANY:/admin/", "ANY:/extra/", "ANY:/more/"]);
});

test("G1-12 axum method chains spanning lines", () => {
  const result = run(
    "src/r.rs",
    `let app = Router::new().route(\n    "/users",\n    get(list)\n        .post(create),\n);\nlet b = Router::new().route("/k", get(|| async { m.get(k).delete(k) }));\n`,
  );
  assert.deepEqual(of(result, "route"), ["GET:/k", "GET:/users", "POST:/users"]);
});

test("G1-13 click and typer commands under stacked decorators", () => {
  const result = run(
    "cli.py",
    `@click.command()\n@click.option("--n",\n              help="x")\n@click.pass_context\ndef hello(ctx, n):\n    pass\n\n@app.command()\n@other(1)\nasync def sub():\n    pass\n`,
  );
  assert.deepEqual(of(result, "cli_command"), ["cli:click:hello", "cli:typer:sub"]);
});

test("G1-13 clap enum lists every variant, including after struct variants", () => {
  const result = run(
    "src/main.rs",
    `#[derive(Debug, Subcommand)]\npub enum Cmd<'a> {\n    Add { name: String },\n    #[command(alias = "rm")]\n    Remove(Args<'a>),\n    List,\n}\n`,
  );
  assert.deepEqual(of(result, "cli_command"), [
    "cli:clap:subcommand:Add",
    "cli:clap:subcommand:List",
    "cli:clap:subcommand:Remove",
  ]);
});

test("G1-13 JS/TS exports record every declaration under its public name", () => {
  const result = run(
    "src/index.ts",
    `export class Client {}\nexport abstract class Base {}\nexport interface Opts {}\nexport type Id = string;\nexport const enum Kind {}\nexport { default as Button } from './Button';\nexport { internalName as publicName };\nexport type { Shape, type Other };\nexport * as tools from './all';\n`,
  );
  assert.deepEqual(
    of(result, "public_export"),
    ["Base", "Button", "Client", "Id", "Kind", "Opts", "Other", "Shape", "publicName", "tools"]
      .map((name) => `export:js:${name}`)
      .toSorted(),
  );
});

test("G1-13 GraphQL roots with implements and several fields per line", () => {
  const result = run(
    "a.graphql",
    `\n\ntype Query implements Node & Other @dir(a: "{") {\n  "doc: not a field"\n  id(a: Int = 1, b: [In!]): ID! @deprecated(reason: "x: y")\n}\ntype Mutation { a: Int b: Int }\n`,
  );
  assert.deepEqual(of(result, "rpc"), [
    "graphql:mutation:a",
    "graphql:mutation:b",
    "graphql:query:id",
  ]);
  const id = result.operations.find(({ signature }) => signature === "graphql:query:id");
  assert.equal(id.line, 5);
  const unknown = run("b.graphql", "type Query implements\n");
  assert.ok(reasons(unknown).length > 0);
});

test("G1-13 GraphQL implements clause without a body does not backtrack", () => {
  // A valid body-less extension. Long enough to take seconds if a name can be split.
  const name = "NodeInterfaceProviderServi";
  const result = timed(
    "a.graphql",
    `type Query { a: Int }\nextend type Query implements ${name}\n`,
    500,
  );
  assert.deepEqual(of(result, "rpc"), ["graphql:query:a"]);
});

test("G1-13 protobuf ignores commented-out declarations and reports true lines", () => {
  const result = run(
    "a.proto",
    `syntax = "proto3";\n\n\n\nmessage A {\n}\n/*\nservice Old {\n  rpc Gone(X) returns (Y);\n}\n*/\n// message Hidden {}\nservice S {\n\n\n  rpc Do(A) returns (A);\n}\n`,
  );
  assert.deepEqual(of(result, "rpc"), ["protobuf:rpc:S:Do"]);
  assert.deepEqual(of(result, "contract"), [
    "protobuf:a.proto",
    "protobuf:message:A",
    "protobuf:service:S",
  ]);
  const line = (name) => result.operations.find(({ signature }) => signature === name).line;
  assert.equal(line("protobuf:message:A"), 5);
  assert.equal(line("protobuf:service:S"), 13);
  assert.equal(line("protobuf:rpc:S:Do"), 16);
});

test("G1-12 generic, annotated and injected axios clients are not server routes", () => {
  for (const text of [
    "import axios from 'axios';\nconst api = axios.create<Foo>({});\napi.get('/z', cfg);\n",
    "const api = axios.create<Map<string, Array<Foo>>>({});\napi.get('/z', cfg);\n",
    "import { AxiosInstance } from 'axios';\nexport class S {\n  constructor(private readonly api: AxiosInstance) {}\n  f(d) { return this.api.post('/users', d); }\n}\n",
    "import type { AxiosInstance } from 'axios';\nexport const mk = (api: AxiosInstance) => ({ l: () => api.get('/users', { params }) });\n",
    "export class S {\n  private api?: import('axios').AxiosInstance;\n  f(d) { return this.api.put('/users', d); }\n}\n",
    "import type { AxiosInstance as Http } from 'axios';\nexport function f(api: Http | null, d) { api.post('/users', d); }\n",
  ]) {
    const result = run("src/svc.ts", text);
    assert.deepEqual(of(result, "route"), [], text);
    assert.deepEqual(result.diagnostics, [], text);
  }
});

const routes = (result) =>
  result.operations
    .filter(({ category }) => category === "route")
    .map(({ signature, status }) => `${signature} ${status}`)
    .toSorted();

test("G1-12 a route on an untyped import is not reported as certain", () => {
  for (const text of [
    "import api from './api';\nexport const f = (d) => api.post('/users', d);\n",
    "const api = require('./api');\napi.post('/users', d);\n",
    "import { api } from '@/lib/api';\napi.post('/users', d);\n",
  ]) {
    const result = run("src/users.js", text);
    assert.deepEqual(routes(result), ["POST:/users unverified"], text);
    assert.deepEqual(reasons(result), ["AMBIGUOUS_RECEIVER"], text);
  }
  for (const text of [
    "import { router } from './router';\nrouter.post('/users', create);\n",
    "import api from './api';\napi.post('/users', async (req, res) => res.end());\n",
    "const api = require('express').Router();\napi.post('/users', create);\n",
  ]) {
    const result = run("src/users.js", text);
    assert.deepEqual(routes(result), ["POST:/users observed"], text);
    assert.deepEqual(result.diagnostics, [], text);
  }
});

const call = (from) => `import api from '${from}';\napi.post('/users', d);\n`;

test("G1-12 the scanner resolves an imported receiver from its file", async () => {
  await withFixture(
    "rr-api-imports",
    {
      "src/http.ts": "import axios from 'axios';\nexport default axios.create<T>({});\n",
      "src/wrapped/index.ts": "export const client: AxiosInstance = make();\n",
      "src/barrel.ts": "export { client as default } from './wrapped';\n",
      "src/srv.js": "const srv = require('express').Router();\nmodule.exports = srv;\n",
      "src/a.ts": call("./http"),
      "src/b.ts": call("./barrel"),
      "src/c.ts": "import { client as api } from './wrapped/index.js';\napi.put('/b', d);\n",
      "src/d.ts": call("./srv"),
      "src/e.ts": call("./missing"),
    },
    async (dir) => {
      const { findings } = await scan(dir, {});
      assert.deepEqual(
        findings.operations
          .filter(({ category }) => category === "route")
          .map(({ source, status }) => `${source.path} ${status}`)
          .toSorted(),
        ["src/d.ts observed", "src/e.ts unverified"],
      );
    },
  );
});

test("W17 explicit keys under paths are read", () => {
  const result = run(
    "openapi.yaml",
    spec(
      `paths:\n  ? /users\n  : get:\n      operationId: a\n    put: {}\n  ? /orders # c\n  :\n    post: {}\n  /plain:\n    get: {}\n`,
    ),
  );
  assert.deepEqual(of(result, "route"), ["GET:/plain", "GET:/users", "POST:/orders", "PUT:/users"]);
  assert.deepEqual(result.diagnostics, []);
});

test("W17 paths that yield nothing are never silent", () => {
  for (const body of [
    "paths:\n  ? [a, b]\n  : get: {}\n",
    "paths:\n  ? >-\n    /users\n  : get: {}\n",
    "paths:\n  - /users\n",
    "paths: nope\n",
    "paths:\n  /a:\n    $ref: './a.yaml'\n",
    "paths:\n  ? {a: 1}\n  : x\n  /a:\n    get: {}\n",
  ]) {
    const result = run("openapi.yaml", spec(body));
    assert.ok(reasons(result).includes("PARSE_UNSUPPORTED"), body);
  }
  for (const body of ["paths: {}\n", "paths:\n  x-note: hi\n"]) {
    assert.deepEqual(run("openapi.yaml", spec(body)).diagnostics, [], body);
  }
});

// Judges growth, not speed, so a slow or loaded machine does not fail it: an
// input four times the size must not cost near the quadratic sixteen times.
// Best of a few samples; the 30s ceiling only guards against a hang.
async function assertLinear(label, size, measure, factor = 8) {
  const sample = async (length) => {
    const elapsed = await measure(length);
    assert.ok(elapsed < 30_000, `${label}: ${Math.round(elapsed)}ms`);
    return elapsed;
  };
  let small = Infinity;
  for (let i = 0; i < 3; i++) small = Math.min(small, await sample(size));
  const limit = factor * Math.max(small, 25);
  let large = Infinity;
  for (let i = 0; i < 3 && large >= limit; i++) large = Math.min(large, await sample(4 * size));
  assert.ok(large < limit, `${label}: ${Math.round(small)}ms, then ${Math.round(large)}ms at 4x`);
}

// The time to extract `build(length)`.
const extraction = (path, build) => (length) => {
  const text = build(length);
  const started = performance.now();
  run(path, text);
  return performance.now() - started;
};

const repeated = (unit) => (length) => unit.repeat(Math.ceil(length / unit.length));

test("FU-053 repeated Rust attribute openers are linear", async () => {
  for (const build of [
    repeated("#[derive("),
    repeated("#[command("),
    repeated("#[derive(Subcommand)]\n#[a"),
    // the same shapes further along the pattern
    repeated("#[derive(Subcommand)]\n"),
    repeated("#[derive(Subcommand)] enum A "),
    (length) => `#[derive(${repeated("Subcommand,")(length)}`,
    (length) => `#[derive(Subcommand)] enum ${"a".repeat(length)};`,
    (length) => `#[derive(Subcommand)] enum A { ${repeated("#[a ")(length)} }`,
  ]) {
    await assertLinear(build(40), 2 ** 16, extraction("src/main.rs", build));
  }

  const result = run(
    "src/main.rs",
    `#[derive(Debug, Subcommand)]\n#[derive(Clone)]\n#[command(rename_all = "kebab-case")]\npub(crate) enum Cmd<T> where T: Args {\n    #[command(name = "rm", alias = "del")]\n    Remove(T),\n    List,\n}\n#[derive(Debug)]\n#[derive(Subcommand)]\nenum Other { One }\n#[command(name = "tool")]\nstruct Cli;\n`,
  );
  assert.deepEqual(of(result, "cli_command"), [
    "cli:clap:rm",
    "cli:clap:subcommand:List",
    "cli:clap:subcommand:One",
    "cli:clap:subcommand:Remove",
    "cli:clap:tool",
  ]);
});

// The enum is closed, so its body reaches the pattern that blanks attributes.
// String literals keep every "#[" opener there without a closing bracket.
test("FU-053 attribute openers inside a closed enum body are linear", async () => {
  const build = (length) => `#[derive(Subcommand)] enum A { List, ${repeated('"#[a" ')(length)} }`;
  assert.deepEqual(of(run("src/main.rs", build(40)), "cli_command"), ["cli:clap:subcommand:List"]);
  await assertLinear("closed enum body", 2 ** 16, extraction("src/main.rs", build), 6);
});

// Timing cannot tell this class apart (the next derive closes the scan), so it
// is pinned by what it reads: a visibility holds no second "(".
test("FU-053 the visibility before a subcommand enum holds no nested opener", () => {
  const commands = (visibility) =>
    of(run("src/main.rs", `#[derive(Subcommand)] ${visibility} enum A { List }`), "cli_command");
  assert.deepEqual(commands("pub(crate)"), ["cli:clap:subcommand:List"]);
  assert.deepEqual(commands("pub((crate)"), []);
});

test("FU-060 dynamic-import receivers and spaced quoted job ids", async () => {
  for (const text of [
    "const { api } = await import('./api');\napi.get('/a', h);\n",
    "let { default: api } = await import('./api');\napi.get('/a', h);\n",
  ]) {
    const result = run("src/users.js", text);
    assert.deepEqual(routes(result), ["GET:/a unverified"], text);
    assert.deepEqual(reasons(result), ["AMBIGUOUS_RECEIVER"], text);
  }
  await withFixture(
    "rr-api-dynamic-imports",
    {
      "src/srv.js": "export const api = require('express').Router();\n",
      "src/http.js": "import axios from 'axios';\nexport const api = axios.create({});\n",
      "src/a.js": "const { api } = await import('./srv');\napi.get('/a', h);\n",
      "src/b.js": "const { api } = await import('./http');\napi.get('/b', h);\n",
    },
    async (dir) => {
      const { findings } = await scan(dir, {});
      assert.deepEqual(
        findings.operations
          .filter(({ category }) => category === "route")
          .map(({ source, status }) => `${source.path} ${status}`),
        ["src/a.js observed"],
      );
    },
  );
  const workflow = "jobs:\n  \"a\" :\n    runs-on: x\n  'b'\t: {runs-on: x}\n";
  assert.deepEqual(extractJobNames(normalizeYamlIndent(workflow)), ["a", "b"]);
});

test("FV09 span lookup alone is not linear", async () => {
  // Every match needs a lookup among all the comment and string spans.
  const build = repeated("x.emit('e'); // c\n");
  await assertLinear("matches among spans", 450_000, extraction("src/s.js", build));
  assert.equal(run("src/s.js", build(450_000)).operations[0].signature, "event:emit:e");
});

test("CO-11 a file with very many operations does not overflow the stack", () => {
  const events = run("src/s.js", "x.emit('e');\n".repeat(200_000));
  assert.equal(events.operations.length, API_LIMITS.perFileOperations);
  assert.equal(events.capped.operations, true);
  assert.deepEqual(reasons(events), ["CAP"]);
  const dynamic = run("src/s.js", "app.get(path, h);\n".repeat(200_000));
  assert.equal(dynamic.operations.length, 0);
  assert.equal(dynamic.diagnostics.length, API_LIMITS.perFileDiagnostics);
});
