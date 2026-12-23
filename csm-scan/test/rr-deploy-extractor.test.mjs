// Regression tests for review findings G1-07, G1-08, G1-11, G1-19.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { detectDeploymentKind, extractArtifact } from "../lib/scan/deep/deployment/extractor.mjs";
import { createArtifactResult } from "../lib/scan/deep/deployment/model.mjs";
import { scanDeploymentTopology } from "../lib/scan/deep/deployment/scanner.mjs";
import { assertPrivacySafe } from "../lib/scan/shared/privacy.mjs";

// Extract and push through the same privacy and schema gates as the scanner.
function extract(path, lines) {
  const text = lines.join("\n");
  const raw = extractArtifact(detectDeploymentKind(path, text), text, path);
  assertPrivacySafe(raw);
  return createArtifactResult(raw);
}

const ids = (result) => result.resources.map(({ id }) => id).toSorted();
const edges = (result) => result.edges.map(({ from, to }) => `${from}->${to}`).toSorted();
const images = (result) => result.images.map(({ reference }) => reference);

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "csm-scan-rr-deploy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }
  return root;
}

const namespacedWorkload = (ns) => [
  "apiVersion: apps/v1",
  "kind: Deployment",
  "metadata:",
  "  name: api",
  `  namespace: ${ns}`,
  "spec:",
  "  template:",
  "    spec:",
  "      containers:",
  "        - name: web",
  `          image: nginx:${ns}`,
  "          envFrom:",
  "            - configMapRef:",
  "                name: cfg",
  "---",
  "apiVersion: v1",
  "kind: ConfigMap",
  "metadata:",
  "  name: cfg",
  `  namespace: ${ns}`,
  "---",
];

const namespacedTemplate = (ns) => [
  "apiVersion: apps/v1",
  "kind: Deployment",
  "metadata:",
  "  name: api",
  `  namespace: ${ns}`,
  "spec:",
  "  x: {{ .Values.x }}",
  "---",
];

// --- G1-07: Terraform ------------------------------------------------------

test("G1-07 terraform: one-line blocks are declared", () => {
  const result = extract("main.tf", [
    'variable "region" {}',
    'variable "name" { type = string }',
    'resource "aws_sqs_queue" "q" {}',
    'output "a" { value = var.region }',
    "locals { prefix = var.name }",
    'resource "aws_s3_bucket" "after" {',
    "  bucket = var.name",
    "}",
  ]);
  assert.deepEqual(ids(result), [
    "bucket@after",
    "local@default",
    "local@prefix",
    "output@a",
    "queue@q",
    "variable@name",
    "variable@region",
  ]);
  assert.deepEqual(edges(result), [
    "bucket@after->variable@name",
    "local@default->variable@name",
    "output@a->variable@region",
  ]);
});

test("G1-07 terraform: resources of different types with one name stay distinct", () => {
  const result = extract("main.tf", [
    'resource "aws_s3_bucket_versioning" "this" {',
    "}",
    'resource "aws_s3_bucket_acl" "this" {',
    "  depends_on = [aws_s3_bucket_versioning.this]",
    "}",
    'resource "google_compute_instance" "this" {',
    "}",
    'resource "azurerm_resource_group" "this" {',
    "}",
    'resource "aws_iam_role" "app" {',
    "}",
    'resource "aws_iam_instance_profile" "app" {',
    "  role = aws_iam_role.app.name",
    "}",
    'data "http" "this" {',
    "}",
    'data "external" "this" {',
    "}",
  ]);
  assert.equal(result.resources.length, 8);
  assert.equal(new Set(ids(result)).size, 8);
  assert.deepEqual(result.resources.map(({ attributes }) => attributes.type).toSorted(), [
    "aws_iam_instance_profile",
    "aws_iam_role",
    "aws_s3_bucket_acl",
    "aws_s3_bucket_versioning",
    "azurerm_resource_group",
    "external",
    "google_compute_instance",
    "http",
  ]);
  assert.deepEqual(edges(result), [
    "cloud_resource@aws_s3_bucket_acl/this->cloud_resource@aws_s3_bucket_versioning/this",
    "role@aws_iam_instance_profile/app->role@aws_iam_role/app",
  ]);
  assert.equal(result.stubs.length, 0);
});

test("G1-07 terraform: a heredoc containing /* does not swallow later resources", () => {
  const result = extract("main.tf", [
    'variable "bucket" {}',
    'resource "aws_instance" "a" {',
    "  user_data = <<-EOF",
    "    rm -rf /tmp/*",
    "    aws s3 ls ${var.bucket}",
    "    }",
    "  EOF",
    "}",
    'resource "aws_db_instance" "db" {',
    '  name = "${replace(var.bucket, "/*", "")}"',
    "}",
    'resource "aws_lambda_function" "f" {',
    "}",
  ]);
  assert.deepEqual(ids(result), ["database@db", "ec2_instance@a", "function@f", "variable@bucket"]);
  assert.deepEqual(edges(result), ["ec2_instance@a->variable@bucket"]);
  assert.equal(result.resources.find(({ id }) => id === "function@f").line, 12);
  assert.ok(result.indicators.some(({ kind }) => kind === "heredoc"));
});

test("G1-07 terraform: main.tf.json is read as JSON", () => {
  const result = extract("main.tf.json", [
    JSON.stringify({
      variable: { env: {} },
      resource: {
        aws_s3_bucket: { b: { bucket: "x-${var.env}" } },
        aws_sqs_queue: { q: [{ depends_on: ["aws_s3_bucket.b"] }] },
      },
      module: { net: { source: "./net" } },
    }),
  ]);
  assert.equal(result.status, "parsed");
  assert.deepEqual(ids(result), ["bucket@b", "module@net", "queue@q", "variable@env"]);
  assert.deepEqual(edges(result), ["bucket@b->variable@env", "queue@q->bucket@b"]);
});

test("G1-07 terraform: invalid .tf.json is reported malformed", () => {
  const result = extract("main.tf.json", ["{not json"]);
  assert.equal(result.status, "malformed");
  assert.equal(result.diagnostics.length, 1);
});

test("G1-07 terraform: dotted literals and attribute access are not resource references", () => {
  const result = extract("main.tf", [
    'variable "cfg" {}',
    'resource "aws_iam_role" "r" {',
    '  service = "sts.amazonaws.com"',
    "  path    = var.cfg.path",
    "  value   = each.value.name",
    "}",
  ]);
  assert.deepEqual(edges(result), ["role@r->variable@cfg"]);
  assert.deepEqual(result.stubs, []);
});

// --- G1-08: artifact cap ---------------------------------------------------

test("G1-08 more than maxArtifacts candidates caps and discloses instead of throwing", async (t) => {
  const files = {};
  for (let i = 0; i < 129; i++) {
    files[`f${String(i).padStart(3, "0")}.tf`] = `resource "aws_sqs_queue" "q${i}" {\n}\n`;
  }
  const root = await fixture(t, files);
  const result = await scanDeploymentTopology({ root, files: Object.keys(files) });
  assert.equal(result.topology.counts.artifacts, 128);
  assert.equal(result.topology.resources.length, 128);
  assert.equal(result.topology.capped, true);
  assert.ok(result.topology.cappedKinds.includes("artifacts"));
  assert.equal(result.searchSpace.capped, true);
  assert.equal(result.searchSpace.complete, false);
  assert.equal(result.searchSpace.omittedCount, 1);
  assert.deepEqual(
    result.topology.diagnostics.map(({ path, status, reason }) => [path, status, reason]),
    [["f128.tf", "capped", "ARTIFACT_LIMIT"]],
  );
});

test("G1-08 generic templates/ files do not displace named manifests under the cap", async (t) => {
  const files = { "z/Dockerfile": "FROM node:20\n" };
  for (let i = 0; i < 130; i++) files[`a/templates/p${i}.json`] = "{}\n";
  const root = await fixture(t, files);
  const result = await scanDeploymentTopology({ root, files: Object.keys(files) });
  assert.deepEqual(
    result.topology.images.map(({ reference }) => reference),
    ["node:20"],
  );
  assert.equal(result.searchSpace.omittedCount, 3);
});

// --- G1-11: Dockerfile -----------------------------------------------------

test("G1-11 dockerfile: continuations and heredoc bodies are not FROM instructions", () => {
  const result = extract("Dockerfile", [
    "FROM python:3.12",
    'RUN psql -c "select id \\',
    "# a comment inside a continuation",
    '    from users"',
    "RUN <<EOF",
    "from os import path",
    "EOF",
    "COPY <<-'END' /app/x.py",
    "\tfrom sys import argv",
    "\tEND",
    "FROM \\",
    "  nginx:1.27",
  ]);
  assert.deepEqual(images(result), ["python:3.12", "nginx:1.27"]);
  assert.equal(result.images[1].line, 11);
});

test("G1-11 dockerfile: the escape parser directive changes the continuation char", () => {
  const result = extract("Dockerfile", [
    "# escape=`",
    "FROM mcr.microsoft.com/windows:ltsc2022",
    "RUN dir c:\\ `",
    "    from nothing:here",
  ]);
  assert.deepEqual(images(result), ["mcr.microsoft.com/windows:ltsc2022"]);
});

test("G1-11 dockerfile: COPY --from is found after other flags", () => {
  const result = extract("Dockerfile", [
    "FROM node:22 AS build",
    "FROM nginx:1 AS web",
    "COPY --chown=nginx:nginx --from=build /a /b",
  ]);
  assert.deepEqual(
    result.edges.map(({ from, to, kind }) => [from, to, kind]),
    [["stage@web", "stage@build", "copy_from"]],
  );
});

// --- G1-19: Kubernetes, Helm, Compose --------------------------------------

test("G1-19 kubernetes: a commented document marker separates documents", () => {
  const result = extract("k8s/a.yaml", [
    "apiVersion: v1",
    "kind: Service",
    "metadata:",
    "  name: a",
    "--- # Source: chart/templates/b.yaml",
    "apiVersion: v1",
    "kind: Secret",
    "metadata:",
    "  name: b",
  ]);
  assert.deepEqual(ids(result), ["secret@b", "service@a"]);
  assert.equal(result.diagnostics.length, 0);
});

test("G1-19 kubernetes: same name in two namespaces is two resources", () => {
  const result = extract("k8s/a.yaml", [
    ...namespacedWorkload("prod"),
    ...namespacedWorkload("staging"),
  ]);
  assert.deepEqual(ids(result), [
    "configmap@prod/cfg",
    "configmap@staging/cfg",
    "deployment@prod/api",
    "deployment@staging/api",
  ]);
  assert.deepEqual(
    result.services.map(({ id, image }) => [id, image]),
    [
      ["container@prod/api:web", "nginx:prod"],
      ["container@staging/api:web", "nginx:staging"],
    ],
  );
  assert.deepEqual(edges(result), [
    "deployment@prod/api->configmap@prod/cfg",
    "deployment@staging/api->configmap@staging/cfg",
  ]);
});

test("G1-19 helm: a label called name: is not the resource name", () => {
  const result = extract("charts/x/templates/d.yaml", [
    "apiVersion: apps/v1",
    "kind: Deployment",
    "metadata:",
    "  labels:",
    "    name: web-label",
    "  name: real-name",
    "spec:",
    "  x: {{ .Values.x }}",
  ]);
  assert.deepEqual(ids(result), ["deployment@real-name"]);
  assert.equal(result.resources[0].line, 6);
});

test("G1-19 helm: same name in two namespaces is two resources", () => {
  const result = extract("charts/x/templates/d.yaml", [
    ...namespacedTemplate("prod"),
    ...namespacedTemplate("staging"),
  ]);
  assert.deepEqual(ids(result), ["deployment@prod/api", "deployment@staging/api"]);
});

test("G1-19 compose: empty depends_on and networks do not lose the file", () => {
  const result = extract("compose.yaml", [
    "services:",
    "  a:",
    "    image: nginx:1",
    "    depends_on:",
    "    networks:",
    "  b:",
    "    image: redis:7",
  ]);
  assert.equal(result.status, "parsed");
  assert.deepEqual(images(result), ["nginx:1", "redis:7"]);
});

test("G1-19 helm: a nested kind: inside metadata does not hide the name", () => {
  const result = extract("charts/x/templates/d.yaml", [
    "kind: ConfigMap",
    "metadata:",
    "  ownerReferences:",
    "    - apiVersion: apps/v1",
    "      kind: Deployment",
    "  name: owned",
    "data:",
    "  x: {{ .Values.x }}",
  ]);
  assert.deepEqual(ids(result), ["configmap@owned"]);
});

// --- Cross-file references to qualified declarations -----------------------

async function scanFiles(t, files) {
  const root = await fixture(t, files);
  const { topology } = await scanDeploymentTopology({ root, files: Object.keys(files) });
  return topology;
}

const stubRows = (topology) => topology.stubs.map(({ kind, label }) => `${kind}@${label}`);

test("G1-07 terraform: a data reference resolves across files when names collide", async (t) => {
  const topology = await scanFiles(t, {
    "data.tf": 'data "aws_caller_identity" "current" {\n}\ndata "aws_region" "current" {\n}\n',
    "main.tf":
      'resource "aws_sqs_queue" "q" {\n  owner = data.aws_caller_identity.current.account_id\n}\n',
  });
  assert.deepEqual(edges(topology), ["queue@q->data_source@aws_caller_identity/current"]);
  assert.deepEqual(topology.stubs, []);
});

test("G1-07 terraform: a resource reference resolves across files when names collide", async (t) => {
  const topology = await scanFiles(t, {
    "iam.tf": [
      'resource "aws_iam_role" "app" {',
      "}",
      'resource "aws_iam_instance_profile" "app" {',
      "  role = aws_iam_role.app.name",
      "}",
      "",
    ].join("\n"),
    "ec2.tf": [
      'resource "aws_instance" "web" {',
      "  iam_instance_profile = aws_iam_instance_profile.app.name",
      "  depends_on = [aws_iam_role.app]",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(edges(topology), [
    "ec2_instance@web->role@aws_iam_instance_profile/app",
    "ec2_instance@web->role@aws_iam_role/app",
    "role@aws_iam_instance_profile/app->role@aws_iam_role/app",
  ]);
  assert.deepEqual(topology.stubs, []);
});

test("G1-07 terraform: a reference never binds to another type with the same name", async (t) => {
  const topology = await scanFiles(t, {
    // The referring file declares a role `app` but points at the profile `app`.
    "a.tf": [
      'resource "aws_iam_role" "app" {',
      "}",
      'resource "aws_instance" "web" {',
      "  iam_instance_profile = aws_iam_instance_profile.app.name",
      "}",
      "",
    ].join("\n"),
    "b.tf": 'resource "aws_lambda_function" "f" {\n  role = aws_iam_policy.other.arn\n}\n',
    "c.tf": 'resource "aws_sns_topic_policy" "other" {\n}\n',
  });
  assert.deepEqual(edges(topology), []);
  assert.deepEqual(stubRows(topology), ["policy@other", "role@app"]);
  assert.deepEqual(Object.keys(topology.stubs[0]).toSorted(), [
    "from",
    "kind",
    "label",
    "line",
    "path",
    "source",
  ]);
});

test("G1-07 terraform: a reference declared in two places stays unresolved", async (t) => {
  const declaration = 'resource "aws_sqs_queue" "q" {\n}\n';
  const topology = await scanFiles(t, {
    "x/a.tf": declaration,
    "y/a.tf": declaration,
    "z/main.tf": 'resource "aws_instance" "web" {\n  q = aws_sqs_queue.q.arn\n}\n',
  });
  assert.deepEqual(edges(topology), []);
  assert.deepEqual(stubRows(topology), ["queue@q"]);
});

const service = (name, ns) =>
  `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${name}\n  namespace: ${ns}\n`;
const ingress = (backend, ns) =>
  [
    "apiVersion: networking.k8s.io/v1",
    "kind: Ingress",
    "metadata:",
    "  name: i",
    `  namespace: ${ns}`,
    "spec:",
    "  rules:",
    "    - http:",
    "        paths:",
    "          - backend:",
    "              service:",
    `                name: ${backend}`,
    "",
  ].join("\n");

test("G1-19 kubernetes: a backend resolves across files to its own namespace", async (t) => {
  const topology = await scanFiles(t, {
    "k8s/svc.yaml": `${service("api", "prod")}---\n${service("api", "staging")}`,
    "k8s/ing.yaml": ingress("api", "prod"),
  });
  assert.deepEqual(edges(topology), ["ingress@i->service@prod/api"]);
  assert.deepEqual(topology.stubs, []);
});

test("G1-19 kubernetes: a qualified backend finds the bare declaration elsewhere", async (t) => {
  // The referring file declares `api` twice, so it qualifies; svc.yaml does not.
  const topology = await scanFiles(t, {
    "k8s/ing.yaml": `${ingress("api", "prod")}---\n${service("api", "a")}---\n${service("api", "b")}`,
    "k8s/svc.yaml": service("api", "prod"),
  });
  assert.deepEqual(edges(topology), ["ingress@i->service@api"]);
});

// --- G1-19: block scalars ---------------------------------------------------

const HEADERS = ["|", "|-", "|+", ">", ">-", ">+", "|2", "|2-", ">+2", "| # note"];

test("G1-19 kubernetes: every block scalar header keeps resources and images", () => {
  for (const header of HEADERS) {
    const result = extract("k8s/c.yaml", [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: c",
      "data:",
      `  app.conf: ${header}`,
      "    kind: Secret",
      "    image: ghost:1",
      "",
      '    "unbalanced { [ # \t',
      "---",
      "apiVersion: apps/v1",
      "kind: Deployment",
      "metadata:",
      "  name: d",
      "spec:",
      "  template:",
      "    spec:",
      "      containers:",
      "        - name: a",
      `          image: ${header}`,
      "            nginx:1",
      "          args:",
      `            - ${header}`,
      "              image: ghost:2",
      "          envFrom:",
      "            - configMapRef:",
      "                name: c",
    ]);
    assert.equal(result.status, "parsed", header);
    assert.deepEqual(ids(result), ["configmap@c", "deployment@d"], header);
    assert.deepEqual(images(result), ["nginx:1"], header);
    assert.deepEqual(edges(result), ["deployment@d->configmap@c"], header);
    assert.deepEqual(result.diagnostics, [], header);
  }
});

test("G1-19 compose: a block scalar command keeps the whole file", () => {
  for (const header of HEADERS) {
    const result = extract("compose.yaml", [
      "services:",
      "  a:",
      "    image: nginx:1",
      `    command: ${header}`,
      "      image: ghost:1",
      "    depends_on:",
      "      - b",
      "  b:",
      "    image: redis:7",
      "    entrypoint:",
      "      - sh",
      `      - ${header}`,
      "        services:",
    ]);
    assert.equal(result.status, "parsed", header);
    assert.deepEqual(images(result), ["nginx:1", "redis:7"], header);
    assert.deepEqual(edges(result), ["service@a->service@b"], header);
  }
});

test("G1-19 cloudformation: references inside a tagged block scalar are kept", () => {
  const result = extract("cfn/t.yaml", [
    "Resources:",
    "  Q:",
    "    Type: AWS::SQS::Queue",
    "  F:",
    "    Type: AWS::Lambda::Function",
    "    Properties:",
    "      Code:",
    "        ZipFile: |",
    "          Transform: AWS::Serverless",
    "      Environment: !Sub |",
    "        url=${Q}",
  ]);
  assert.equal(result.kind, "cloudformation");
  assert.deepEqual(edges(result), ["function@F->queue@Q"]);
});

test("G1-19 helm: text inside a block scalar is not a declaration", () => {
  const result = extract("charts/x/templates/c.yaml", [
    "apiVersion: v1",
    "kind: ConfigMap",
    "metadata:",
    "  name: c",
    "data:",
    "  x: |",
    "    image: ghost:1",
    "    {{ .Values.x }}",
    "kind: Service",
    "metadata:",
    "  name: s",
  ]);
  assert.deepEqual(ids(result), ["configmap@c", "service@s"]);
  assert.deepEqual(images(result), []);
  assert.equal(result.indicators.length, 1);
});

// --- W18: Helm namespaces --------------------------------------------------

const helmConfigMap = (ns) =>
  ["apiVersion: v1", "kind: ConfigMap", "metadata:", "  name: cfg", `  namespace: ${ns}`].join(
    "\n",
  );

test("W18 helm: a manifest reference reaches the template declaration of its namespace", async (t) => {
  const topology = await scanFiles(t, {
    "charts/x/templates/s.yaml": `${helmConfigMap("prod")}\n---\n${helmConfigMap("staging")}\nx: {{ .a }}\n`,
    "k8s/d.yaml": `${namespacedWorkload("prod").slice(0, 14).join("\n")}\n`,
  });
  assert.deepEqual(edges(topology), ["deployment@api->configmap@prod/cfg"]);
  assert.deepEqual(topology.stubs, []);
});

// --- FU-054: heredoc terminators -------------------------------------------

const filled = (size, line) => {
  const lines = [];
  for (let i = 0, length = 0; length < size; i++) {
    lines.push(line(i));
    length += lines.at(-1).length + 1;
  }
  return lines.join("\n");
};

const fastestOfThree = (kind, path, text) => {
  let fastest = Infinity;
  for (let sample = 0; sample < 3; sample++) {
    const started = performance.now();
    extractArtifact(kind, text, path);
    const elapsed = performance.now() - started;
    // Hang guard only.
    assert.ok(elapsed < 60_000, `${kind} took ${Math.round(elapsed)}ms`);
    fastest = Math.min(fastest, elapsed);
  }
  return fastest;
};

// Growth is judged, not speed: four times the input must cost well under the
// sixteen times that a quadratic scan costs.
test("FU-054 unterminated heredocs are linear", () => {
  const shapes = [
    ["terraform", "main.tf", "", () => "x = <<EOF"],
    ["terraform", "main.tf", "", (i) => `x = <<E${i}`],
    ["dockerfile", "Dockerfile", "FROM a\n", () => "RUN <<EOF"],
    ["dockerfile", "Dockerfile", "FROM a\n", (i) => `RUN <<E${i}`],
  ];
  for (const [kind, path, head, line] of shapes) {
    const small = fastestOfThree(kind, path, head + filled(256 * 1024, line));
    const large = fastestOfThree(kind, path, head + filled(1024 * 1024, line));
    // The floor keeps timer noise on a very fast small run out of the ratio.
    const ratio = large / Math.max(small, 10);
    assert.ok(
      ratio < 8,
      `${kind}: ${Math.round(small)}ms to ${Math.round(large)}ms for four times the input`,
    );
  }
});

test("FU-054 each heredoc ends at the next matching terminator", () => {
  const docker = extract("Dockerfile", [
    "FROM alpine",
    "RUN <<EOF",
    "FROM inside:1",
    "EOF",
    "RUN <<-EOF <<TWO",
    "FROM inside:2",
    "\tEOF",
    "FROM inside:3",
    "TWO  ",
    "RUN <<EOF",
    "FROM inside:4",
    "EOF",
    "RUN <<EOF",
    "FROM after:1",
  ]);
  assert.deepEqual(images(docker), ["alpine", "after:1"]);

  const terraform = extract("main.tf", [
    "a = <<EOF",
    'resource "aws_sqs_queue" "inside" {}',
    "  EOF",
    "b = <<EOF",
    'resource "aws_sqs_queue" "inside2" {}',
    "EOF",
    "c = <<EOF",
    'resource "aws_sqs_queue" "after" {}',
  ]);
  assert.deepEqual(ids(terraform), ["queue@after"]);
  assert.equal(terraform.resources[0].line, 8);
});

test("CO-12 dockerfile: an indented continuation keeps the instruction and argument apart", () => {
  const result = extract("Dockerfile", [
    "FROM\\",
    "    alpine:3 AS base",
    "FROM busybox:1 AS final",
    "ENV\\",
    "    A=${B}",
    "COPY\\",
    "\t--from=base /x /y",
    "RUN\\",
    "    <<EOF",
    "FROM inside:1",
    "EOF",
  ]);
  assert.deepEqual(images(result), ["alpine:3", "busybox:1"]);
  assert.deepEqual(edges(result), ["stage@final->stage@base"]);
  assert.deepEqual(
    result.indicators.map(({ kind, line }) => [kind, line]),
    [["interpolation", 4]],
  );
});

test("CO-12 dockerfile: an unindented continuation still joins one word", () => {
  const result = extract("Dockerfile", ["FROM registry.example/app:1.\\", "2"]);
  assert.deepEqual(images(result), ["registry.example/app:1.2"]);
});

// --- FU-055: namespaces ----------------------------------------------------

const workloadIn = (ns) => {
  const lines = namespacedWorkload("prod").slice(0, 14);
  lines[4] = ns === null ? "  labels: {}" : `  namespace: ${ns}`;
  return `${lines.join("\n")}\n`;
};
const configMapIn = (ns) =>
  `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cfg\n${ns === null ? "" : `  namespace: ${ns}\n`}`;
const helmConfigMapIn = (ns) => `${configMapIn(ns)}---\nx: {{ .a }}\n`;

test("FU-055 a reference never binds across stated namespaces", async (t) => {
  const stubbed = (result) => {
    assert.deepEqual(edges(result), []);
    assert.deepEqual(
      result.stubs.map(({ from, kind, label }) => [from, kind, label]),
      [["deployment@api", "configmap", "cfg"]],
    );
  };
  stubbed(extract("k8s/a.yaml", `${workloadIn("prod")}---\n${configMapIn("staging")}`.split("\n")));
  // Declared before the referrer, so the reference resolves during extraction.
  stubbed(extract("k8s/a.yaml", `${configMapIn("staging")}---\n${workloadIn("prod")}`.split("\n")));
  stubbed(
    await scanFiles(t, {
      "k8s/a.yaml": workloadIn("prod"),
      "k8s/b.yaml": configMapIn("staging"),
    }),
  );
  stubbed(
    await scanFiles(t, {
      "k8s/a.yaml": workloadIn("prod"),
      "charts/x/templates/s.yaml": helmConfigMapIn("staging"),
    }),
  );
});

test("FU-055 same or unstated namespaces still bind", async (t) => {
  const bound = (result) => {
    assert.deepEqual(edges(result), ["deployment@api->configmap@cfg"]);
    assert.deepEqual(result.stubs, []);
  };
  for (const [from, to] of [
    ["prod", "prod"],
    ["prod", null],
    [null, "staging"],
    [null, null],
  ]) {
    bound(extract("k8s/a.yaml", `${workloadIn(from)}---\n${configMapIn(to)}`.split("\n")));
    bound(await scanFiles(t, { "k8s/a.yaml": workloadIn(from), "k8s/b.yaml": configMapIn(to) }));
  }
  // A quoted template namespace states the same namespace as a parsed one.
  for (const quoted of ['"prod"', "'prod'"]) {
    bound(
      await scanFiles(t, {
        "k8s/a.yaml": workloadIn("prod"),
        "charts/x/templates/s.yaml": helmConfigMapIn(quoted),
      }),
    );
  }
});

test("CO-10 a quoted helm template name matches references by name", async (t) => {
  for (const quoted of ['"cfg"', "'cfg'"]) {
    const template = helmConfigMapIn("prod").replace("name: cfg", `name: ${quoted}`);
    const topology = await scanFiles(t, {
      "k8s/a.yaml": workloadIn("prod"),
      "charts/x/templates/s.yaml": template,
    });
    assert.deepEqual(ids(topology), ["configmap@cfg", "deployment@api"]);
    assert.deepEqual(edges(topology), ["deployment@api->configmap@cfg"]);
    assert.deepEqual(topology.stubs, []);
  }
});
