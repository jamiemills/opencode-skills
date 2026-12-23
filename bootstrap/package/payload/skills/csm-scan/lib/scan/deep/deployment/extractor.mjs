// Deployment Topology static extractors.
//
// T213 owns this module. It implements conservative, literal-only static
// parsing for Dockerfile, Docker Compose, Kubernetes manifests, Helm templates,
// Terraform HCL, CloudFormation, and serverless configurations.
//
// Hard limits of the subset:
//   - Literal resources and direct references only.
//   - NEVER expand loops, macros, remote includes, template functions, or YAML
//     anchors/aliases. Dynamic constructs become template indicators or
//     unresolved stubs, never fabricated resources.
//   - Malformed documents become per-artifact diagnostics; valid peers (other
//     documents or artifacts) are preserved.
//   - Every topology edge cites a declaration; unresolved references are
//     recorded as stubs.
//   - Bounds are enforced per artifact through `DeploymentModelError`; when an
//     artifact exceeds a bound the whole artifact is discarded atomically.
//
// No Docker/Helm/Terraform/Kubernetes/cloud execution, no network, no remote
// lookup. ESM only. Zero npm deps. node: builtins only (imported here: none).
//
// Source-policy note (T201): this module never touches node:fs /
// node:child_process / node:process / node:vm / node:module.

import { parseYamlShallow } from "../../shared/parse.mjs";
import {
  DEPLOYMENT_LIMITS,
  DeploymentModelError,
  RESOURCE_KINDS,
  declaresTarget,
  resourceId,
} from "./model.mjs";

const STAGE = "stage";

const CONTAINER_KINDS = new Set([
  "cronjob",
  "daemonset",
  "deployment",
  "job",
  "pod",
  "replicaset",
  "replication_controller",
  "statefulset",
]);

const K8S_KIND_ALIASES = Object.freeze({
  cluster_role: "cluster_role",
  cluster_role_binding: "cluster_role_binding",
  config_map: "configmap",
  cron_job: "cronjob",
  daemon_set: "daemonset",
  endpoints: "endpoints",
  horizontal_pod_autoscaler: "horizontal_pod_autoscaler",
  network_policy: "network_policy",
  persistent_volume: "persistent_volume",
  persistent_volume_claim: "pvc",
  replica_set: "replicaset",
  replication_controller: "replication_controller",
  role_binding: "role_binding",
  service_account: "service_account",
  stateful_set: "statefulset",
  storage_class: "storage_class",
});

const TF_KIND_MAP = Object.freeze({
  aws_acm_certificate: "certificate",
  aws_alb: "load_balancer",
  aws_alb_target_group: "target_group",
  aws_api_gateway_rest_api: "api",
  aws_apigatewayv2_api: "api",
  aws_apigatewayv2_stage: "gateway",
  aws_autoscaling_group: "cluster",
  aws_cloudfront_distribution: "gateway",
  aws_cloudwatch_event_rule: "trigger",
  aws_cloudwatch_event_target: "trigger",
  aws_cloudwatch_log_group: "log_group",
  aws_cloudwatch_metric_alarm: "policy",
  aws_db_instance: "database",
  aws_dynamodb_table: "table",
  aws_ec2_instance: "ec2_instance",
  aws_ecr_lifecycle_policy: "policy",
  aws_ecr_repository: "repository",
  aws_ecs_service: "service",
  aws_ecs_task_definition: "task",
  aws_efs_file_system: "storage",
  aws_eks_cluster: "cluster",
  aws_eks_node_group: "cluster",
  aws_eip: "vpc",
  aws_elasticache_cluster: "database",
  aws_iam_instance_profile: "role",
  aws_iam_policy: "policy",
  aws_iam_role: "role",
  aws_instance: "ec2_instance",
  aws_kms_key: "key",
  aws_lambda_event_source_mapping: "trigger",
  aws_lambda_function: "function",
  aws_lambda_permission: "policy",
  aws_lb: "load_balancer",
  aws_lb_target_group: "target_group",
  aws_rds_cluster: "database",
  aws_route53_record: "dns_record",
  aws_route53_zone: "hosted_zone",
  aws_s3_bucket: "bucket",
  aws_s3_bucket_notification: "trigger",
  aws_s3_bucket_policy: "policy",
  aws_s3_object: "bucket",
  aws_secretsmanager_secret: "secret",
  aws_security_group: "security_group",
  aws_sns_topic: "topic",
  aws_sns_topic_policy: "policy",
  aws_sqs_queue: "queue",
  aws_sqs_queue_policy: "policy",
  aws_ssm_parameter: "parameter",
  aws_subnet: "subnet",
  aws_vpc: "vpc",
});

const CF_KIND_MAP = Object.freeze({
  "AWS::ApiGateway::RestApi": "api",
  "AWS::ApiGatewayV2::Api": "api",
  "AWS::ApiGatewayV2::Stage": "gateway",
  "AWS::AppSync::GraphQLApi": "api",
  "AWS::CertificateManager::Certificate": "certificate",
  "AWS::CloudFront::Distribution": "gateway",
  "AWS::CloudWatch::Alarm": "policy",
  "AWS::DynamoDB::Table": "table",
  "AWS::EC2::Instance": "ec2_instance",
  "AWS::EC2::SecurityGroup": "security_group",
  "AWS::ECR::Repository": "repository",
  "AWS::ECS::Service": "service",
  "AWS::ECS::TaskDefinition": "task",
  "AWS::EKS::Cluster": "cluster",
  "AWS::ELB::LoadBalancer": "load_balancer",
  "AWS::ElasticLoadBalancingV2::LoadBalancer": "load_balancer",
  "AWS::ElasticLoadBalancingV2::TargetGroup": "target_group",
  "AWS::Events::Rule": "trigger",
  "AWS::IAM::Policy": "policy",
  "AWS::IAM::Role": "role",
  "AWS::KMS::Key": "key",
  "AWS::Lambda::EventSourceMapping": "trigger",
  "AWS::Lambda::Function": "function",
  "AWS::Lambda::Permission": "policy",
  "AWS::Logs::LogGroup": "log_group",
  "AWS::RDS::DBCluster": "database",
  "AWS::RDS::DBInstance": "database",
  "AWS::Route53::HostedZone": "hosted_zone",
  "AWS::Route53::RecordSet": "dns_record",
  "AWS::S3::Bucket": "bucket",
  "AWS::S3::BucketPolicy": "policy",
  "AWS::SecretsManager::Secret": "secret",
  "AWS::Serverless::Api": "api",
  "AWS::Serverless::Function": "function",
  "AWS::Serverless::HttpApi": "api",
  "AWS::Serverless::LayerVersion": "task",
  "AWS::Serverless::SimpleTable": "table",
  "AWS::Serverless::StateMachine": "task",
  "AWS::SNS::Subscription": "trigger",
  "AWS::SNS::Topic": "topic",
  "AWS::SQS::Queue": "queue",
  "AWS::SQS::QueuePolicy": "policy",
});

const INTRINSIC_TAGS = new Set([
  "And",
  "Base64",
  "Cidr",
  "Condition",
  "Equals",
  "FindInMap",
  "GetAZs",
  "If",
  "ImportValue",
  "Join",
  "Not",
  "Or",
  "Ref",
  "Select",
  "Split",
  "Sub",
  "Transform",
]);

function safeReason(error) {
  if (error && typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code)) return error.code;
  return "PARSE_UNSUPPORTED";
}

function lineCount(text) {
  return String(text).split(/\r?\n/).length;
}

function isInterpolated(value) {
  return (
    /\$\{/.test(value) ||
    /^\$[A-Za-z_][A-Za-z0-9_]*/.test(value) ||
    /[^$]\$[A-Za-z_][A-Za-z0-9_]*/.test(value)
  );
}

function boundedToken(value, maximum = DEPLOYMENT_LIMITS.maxLabel) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum ||
    /[^\x20-\x7e]/.test(value)
  )
    return null;
  return value;
}

function looksLikeImage(value) {
  return (
    typeof value === "string" &&
    !isInterpolated(value) &&
    /[/:.]/.test(value) &&
    value.length <= DEPLOYMENT_LIMITS.maxLabel
  );
}

function basenameOf(path) {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? "";
}

function stripYamlComment(line) {
  let inQuote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote !== null) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "#") {
      const prev = line[i - 1];
      if (prev === undefined || prev === " " || prev === "\t") return line.slice(0, i);
    }
  }
  return line;
}

function normalizeK8sKind(kind) {
  const snake = String(kind)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  const alias = K8S_KIND_ALIASES[snake] ?? snake;
  return RESOURCE_KINDS.includes(alias) ? alias : "cloud_resource";
}

function mappedKind(type) {
  return TF_KIND_MAP[type] ?? "cloud_resource";
}

function cfKind(type) {
  return CF_KIND_MAP[type] ?? "cloud_resource";
}

function splitDocuments(text) {
  const lines = String(text).split(/\r?\n/);
  const docs = [];
  let current = [];
  let startLine = 1;
  for (let i = 0; i < lines.length; i++) {
    // A marker sits at column 0 and may carry a comment (`--- # Source: x`).
    if (/^---(?:[ \t]+(?:#.*)?)?$/.test(lines[i])) {
      if (current.length > 0) docs.push({ text: current.join("\n"), start: startLine });
      current = [];
      startLine = i + 2;
      continue;
    }
    current.push(lines[i]);
  }
  if (current.length > 0) docs.push({ text: current.join("\n"), start: startLine });
  return docs;
}

// ---------------------------------------------------------------------------
// Block scalars (`|`, `>`)
// ---------------------------------------------------------------------------

// The shared shallow parser rejects block scalars, so each one is lifted out of
// the text before parsing: its header becomes a placeholder and its body lines
// are emptied (line numbers are kept). The body is never read as YAML
// structure; `restore` puts it back as the string value it was.
const BLOCK_INDICATOR = /[|>](?:[1-9][+-]?|[+-][1-9]?)?$/;
const DASH_ONLY = /^ *(?:-(?:[ \t]+|$))*$/;
const BLOCK_PLACEHOLDER = /__csm_block_(\d+)__/g;

const spaceIndent = (line) => line.length - line.replace(/^ +/, "").length;

// The parts of a line that opens a block scalar, or null. `owner` is the column
// the body must be indented past (null when the header is alone on its line).
function blockHeader(line) {
  const code = stripYamlComment(line).trimEnd();
  const indicator = code.match(BLOCK_INDICATOR)?.[0];
  if (indicator === undefined) return null;
  let before = code.slice(0, -indicator.length);
  if (before !== "" && !/\s$/.test(before)) return null;
  before = before.trimEnd();
  const lastToken = before.slice(before.search(/\S+$/));
  const tag = lastToken.startsWith("!") ? lastToken : "";
  if (tag !== "") before = before.slice(0, -tag.length).trimEnd();
  let owner = null;
  if (before.endsWith(":")) owner = before.match(/^ *(?:-[ \t]+)*/)[0].length;
  else if (!DASH_ONLY.test(before)) return null;
  else if (before.trim() !== "") owner = before.lastIndexOf("-");
  return { before, tag, owner, indicator };
}

function blockValue(body, folded) {
  const text = body.join("\n").replace(/\n+$/, "");
  return folded ? text.replace(/([^\n])\n(?=[^\n])/g, "$1 ") : text;
}

function maskBlockScalars(source) {
  const lines = String(source).split(/\r?\n/);
  const values = [];
  const bodyLines = new Set();
  let previousIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const header = blockHeader(lines[i]);
    if (header === null) {
      if (stripYamlComment(lines[i]).trim() !== "") previousIndent = spaceIndent(lines[i]);
      continue;
    }
    const owner = header.owner ?? previousIndent;
    const explicit = header.indicator.match(/[1-9]/)?.[0];
    let indent = explicit === undefined ? null : Math.max(owner, 0) + Number(explicit);
    const body = [];
    let next = i + 1;
    for (; next < lines.length; next++) {
      const line = lines[next];
      if (line.trim() === "") {
        body.push("");
      } else {
        const width = spaceIndent(line);
        if (width <= owner || (indent !== null && width < indent)) break;
        indent ??= width;
        body.push(line.slice(indent));
      }
      bodyLines.add(next);
    }
    const placeholder = `__csm_block_${values.length}__`;
    const value = blockValue(body, header.indicator.startsWith(">"));
    // Tag handlers read one line.
    values.push(header.tag === "" ? value : value.replace(/\n/g, " "));
    const lead = header.before === "" ? " ".repeat(spaceIndent(lines[i])) : `${header.before} `;
    lines[i] = lead + (header.tag === "" ? `"${placeholder}"` : `${header.tag} ${placeholder}`);
    for (let index = i + 1; index < next; index++) lines[index] = "";
    i = next - 1;
  }
  const restore = (node) => {
    if (typeof node === "string") {
      return node.replace(BLOCK_PLACEHOLDER, (match, index) => values[Number(index)] ?? match);
    }
    if (node !== null && typeof node === "object") {
      for (const key of Object.keys(node)) node[key] = restore(node[key]);
    }
    return node;
  };
  return { text: lines.join("\n"), bodyLines, restore };
}

function parseDeploymentYaml(text) {
  const masked = maskBlockScalars(text);
  return masked.restore(parseYamlShallow(masked.text));
}

// Qualify a label only where one bare name would merge distinct declarations.
function qualifiedLabel(qualifier, name) {
  return `${qualifier}/${name}`.slice(0, DEPLOYMENT_LIMITS.maxLabel);
}

// `entries` are `[name, qualifier]` pairs; returns the names that more than one
// distinct qualifier declares.
function collidingNames(entries) {
  const first = new Map();
  const colliding = new Set();
  for (const [name, qualifier] of entries) {
    if (!first.has(name)) first.set(name, qualifier);
    else if (first.get(name) !== qualifier) colliding.add(name);
  }
  return colliding;
}

class ExtractionContext {
  constructor(path, limits) {
    this.path = path;
    this.limits = limits;
    this.kind = "unsupported";
    this.status = "parsed";
    this.reason = null;
    this.lineCount = 0;
    this.resources = [];
    this.images = [];
    this.services = [];
    this.edges = [];
    this.stubs = [];
    this.indicators = [];
    this.diagnostics = [];
    this.declared = new Map();
  }

  cap(name, code) {
    const limitKeys = {
      diagnostics: "maxDiagnostics",
      edges: "maxEdges",
      images: "maxImages",
      indicators: "maxIndicators",
      resources: "maxResources",
      services: "maxServices",
      stubs: "maxStubs",
    };
    if (this[name].length >= this.limits[limitKeys[name]]) {
      throw new DeploymentModelError(code, `${name} exceeded the declared cap`);
    }
  }

  addResource(kind, label, line, attributes) {
    this.cap("resources", "RESOURCE_LIMIT");
    const id = resourceId(kind, label);
    if (this.declared.has(id)) return id;
    const record = {
      id,
      kind,
      label,
      path: this.path,
      line: line ?? null,
      attributes: attributes ?? null,
    };
    this.declared.set(id, record);
    this.resources.push(record);
    return id;
  }

  addImage(reference, line, scope) {
    this.cap("images", "IMAGE_LIMIT");
    this.images.push({
      reference,
      scope,
      path: this.path,
      line: line ?? null,
    });
  }

  addService(kind, label, line, image, attributes) {
    this.cap("services", "SERVICE_LIMIT");
    const id = resourceId(kind, label);
    if (!this.declared.has(id)) {
      this.declared.set(id, { id, kind, label, path: this.path });
    }
    this.services.push({
      id,
      kind,
      label,
      image: image ?? null,
      path: this.path,
      line: line ?? null,
      attributes: attributes ?? null,
    });
    return id;
  }

  addEdge(from, to, kind, line) {
    if (!this.declared.has(from) || !this.declared.has(to)) {
      throw new DeploymentModelError(
        "UNCITED_EDGE",
        "topology edges must cite declared resources or services",
      );
    }
    this.cap("edges", "EDGE_LIMIT");
    this.edges.push({
      from,
      to,
      kind,
      path: this.path,
      line: line ?? null,
      crossArtifact: false,
    });
  }

  addStub(kind, label, from, source, line, target = {}) {
    this.cap("stubs", "STUB_LIMIT");
    this.stubs.push({
      ...target,
      kind,
      label,
      from: from ?? null,
      source,
      path: this.path,
      line: line ?? null,
    });
  }

  addIndicator(kind, line) {
    this.cap("indicators", "INDICATOR_LIMIT");
    this.indicators.push({ kind, path: this.path, line: line ?? null });
  }

  addDiagnostic(doc, status, reason) {
    this.cap("diagnostics", "DIAGNOSTIC_LIMIT");
    this.diagnostics.push({ path: this.path, status, reason, doc: doc ?? null });
  }

  resolve(kind, label, from, source, line, target = {}) {
    const id = resourceId(kind, label);
    const record = this.declared.get(id);
    if (from !== null && record && declaresTarget(record, target) && this.declared.has(from)) {
      this.addEdge(from, id, source, line);
    } else {
      this.addStub(kind, label, from, source, line, target);
    }
  }

  resolveByLabel(label, from, source, line) {
    const matches = [...this.declared.values()].filter((record) => record.label === label);
    if (matches.length === 1 && from !== null && this.declared.has(from)) {
      this.addEdge(from, matches[0].id, source, line);
    } else {
      this.addStub("cloud_resource", label, from, source, line);
    }
  }

  labelResolved(label) {
    const matches = [...this.declared.values()].filter((record) => record.label === label);
    return matches.length === 1 ? matches[0].id : null;
  }

  finalize() {
    const remaining = [];
    for (const stub of this.stubs) {
      const exactId = resourceId(stub.kind, stub.label);
      const resolved =
        stub.kind === "cloud_resource"
          ? this.labelResolved(stub.label)
          : this.declared.has(exactId) && declaresTarget(this.declared.get(exactId), stub)
            ? exactId
            : null;
      if (stub.from !== null && this.declared.has(stub.from) && resolved !== null) {
        this.addEdge(stub.from, resolved, stub.source, stub.line);
      } else {
        remaining.push(stub);
      }
    }
    this.stubs = remaining;
    return {
      path: this.path,
      kind: this.kind,
      status: this.status,
      reason: this.reason,
      lineCount: this.lineCount,
      resources: this.resources,
      images: this.images,
      services: this.services,
      edges: this.edges,
      stubs: this.stubs,
      indicators: this.indicators,
      diagnostics: this.diagnostics,
    };
  }
}

// ---------------------------------------------------------------------------
// Dockerfile
// ---------------------------------------------------------------------------

function parseFrom(trimmed) {
  const match = trimmed.match(/^FROM\s+(.+)$/i);
  if (!match) return null;
  let rest = match[1].trim();
  let alias = null;
  const asMatch = rest.match(/\s+AS\s+([A-Za-z0-9_.-]+)$/i);
  if (asMatch) {
    alias = asMatch[1];
    rest = rest.slice(0, asMatch.index).trim();
  }
  const platform = rest.match(/^--platform(?:=[^\s]+|\s+[^\s]+)/i);
  if (platform) rest = rest.slice(platform[0].length).trim();
  if (rest === "") return { reference: null, alias };
  if (isInterpolated(rest)) return { reference: null, alias };
  return { reference: rest, alias };
}

// Heredoc words (`<<EOF`, `<<-"EOF"`) outside quotes, in order of appearance.
function heredocWords(instruction) {
  const words = [];
  let quote = null;
  for (let i = 0; i < instruction.length; i++) {
    const ch = instruction[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== "<" || instruction[i + 1] !== "<" || !/^[\s\d]?$/.test(instruction[i - 1] ?? "")) {
      continue;
    }
    const match = /^<<(-?)(["']?)([A-Za-z_][\w.-]*)\2(?=$|[\s;&|<>])/.exec(instruction.slice(i));
    if (match === null) continue;
    words.push({ stripTabs: match[1] === "-", word: match[3] });
    i += match[0].length - 1;
  }
  return words;
}

// Candidate heredoc terminators, indexed once per file so that each heredoc
// word costs a binary search rather than a scan to the end of the file.
// Entries are `[word, value]` pairs with ascending positions.
function indexTerminators(entries) {
  const index = new Map();
  for (const [word, value] of entries) {
    if (!index.has(word)) index.set(word, []);
    index.get(word).push(value);
  }
  return index;
}

// The first terminator at or after `position`, or undefined.
function nextTerminator(candidates, position, positionOf) {
  if (candidates === undefined) return undefined;
  let low = 0;
  let high = candidates.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positionOf(candidates[middle]) < position) low = middle + 1;
    else high = middle;
  }
  return candidates[low];
}

// Lines that can end a heredoc, keyed by word; `<<-` words allow leading tabs.
function dockerTerminators(lines, stripTabs) {
  return indexTerminators(
    lines.map((line, at) => [(stripTabs ? line.replace(/^\t+/, "") : line).trimEnd(), at]),
  );
}

// Join continuation lines into instructions and skip heredoc bodies, keeping
// the first physical line number of each instruction.
function dockerInstructions(lines) {
  let escape = "\\";
  for (const line of lines) {
    const directive = /^#\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(line.trim());
    if (directive === null) break;
    if (directive[1].toLowerCase() === "escape" && directive[2] === "`") escape = "`";
  }
  const instructions = [];
  let pending = "";
  let start = null;
  const terminators = new Map();
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    // A continuation line's indentation can be all that separates an
    // instruction from its argument: keep it, as one space.
    const part = start !== null && /^\s/.test(lines[i]) ? ` ${trimmed}` : trimmed;
    if (start === null) start = i + 1;
    if (part.endsWith(escape)) {
      pending += part.slice(0, -1);
      continue;
    }
    const instruction = (pending + part).trim();
    instructions.push({ text: instruction, line: start });
    pending = "";
    start = null;
    if (!/^(?:RUN|COPY|ADD)\s/i.test(instruction)) continue;
    for (const { stripTabs, word } of heredocWords(instruction)) {
      if (!terminators.has(stripTabs)) {
        terminators.set(stripTabs, dockerTerminators(lines, stripTabs));
      }
      const end = nextTerminator(terminators.get(stripTabs).get(word), i + 1, (at) => at);
      // An unterminated heredoc is left in place rather than hiding the rest.
      if (end !== undefined) i = end;
    }
  }
  if (start !== null) instructions.push({ text: pending.trim(), line: start });
  return instructions;
}

function extractDockerfile(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "dockerfile";
  ctx.status = "parsed";
  const lines = String(text).split(/\r?\n/);
  ctx.lineCount = lines.length;
  const declaredStages = new Set();
  let currentStage = null;
  for (const { text: trimmed, line } of dockerInstructions(lines)) {
    const from = parseFrom(trimmed);
    if (from !== null) {
      if (from.reference === null) {
        ctx.addIndicator("interpolation", line);
        if (from.alias !== null) declaredStages.add(from.alias);
        currentStage = from.alias !== null ? resourceId(STAGE, from.alias) : null;
        continue;
      }
      if (declaredStages.has(from.reference)) {
        if (from.alias !== null && from.alias !== from.reference) {
          declaredStages.add(from.alias);
          ctx.addResource(STAGE, from.alias, line, { baseImage: from.reference });
          ctx.resolve(STAGE, from.reference, resourceId(STAGE, from.alias), "build_from", line);
          currentStage = resourceId(STAGE, from.alias);
        } else {
          currentStage = resourceId(STAGE, from.reference);
        }
        continue;
      }
      ctx.addImage(from.reference, line, "from");
      if (from.alias !== null) {
        declaredStages.add(from.alias);
        ctx.addResource(STAGE, from.alias, line, { baseImage: from.reference });
        currentStage = resourceId(STAGE, from.alias);
      } else {
        currentStage = resourceId(STAGE, from.reference);
      }
      continue;
    }
    const copy = trimmed.match(/^COPY\s+(?:--\S+\s+)*?--from=([^\s]+)/i);
    if (copy) {
      const source = copy[1];
      if (declaredStages.has(source)) {
        ctx.resolve(STAGE, source, currentStage, "copy_from", line);
      } else if (isInterpolated(source)) {
        ctx.addIndicator("interpolation", line);
      } else if (looksLikeImage(source)) {
        ctx.addImage(source, line, "from");
      } else {
        ctx.addStub(STAGE, source, currentStage, "copy_from", line);
      }
      continue;
    }
    if (/^(?:ARG|ENV)\s/i.test(trimmed) && isInterpolated(trimmed)) {
      ctx.addIndicator("interpolation", line);
    }
  }
  return ctx.finalize();
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

function portValue(port) {
  if (typeof port === "string" && port.length <= 64 && !/[^\x20-\x7e]/.test(port)) return port;
  if (port !== null && typeof port === "object" && !Array.isArray(port)) {
    const published = port.published;
    const target = port.target;
    const value = published !== undefined && published !== null ? String(published) : null;
    if (value !== null && /^[0-9]+$/.test(value)) return value;
    if (target !== undefined && target !== null) return String(target);
  }
  if (typeof port === "number") return String(port);
  return null;
}

function safeBuildContext(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) return null;
  if (
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.startsWith("../") ||
    value.includes("\\")
  )
    return null;
  return value;
}

function extractCompose(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "compose";
  ctx.status = "parsed";
  ctx.lineCount = lineCount(text);
  let doc;
  try {
    doc = parseDeploymentYaml(text);
  } catch (error) {
    ctx.status = "malformed";
    ctx.reason = safeReason(error);
    ctx.addDiagnostic(null, "malformed", safeReason(error));
    return ctx.finalize();
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    ctx.status = "unsupported";
    ctx.reason = "NO_COMPOSE";
    return ctx.finalize();
  }
  const services = typeof doc === "object" && !Array.isArray(doc) ? doc.services : null;
  if (services && typeof services === "object" && !Array.isArray(services)) {
    for (const [name, service] of Object.entries(services)) {
      if (!service || typeof service !== "object" || Array.isArray(service)) continue;
      if (boundedToken(name) === null) continue;
      let image = null;
      if (typeof service.image === "string") {
        if (isInterpolated(service.image)) {
          ctx.addIndicator("interpolation", null);
        } else if (boundedToken(service.image) !== null) {
          image = service.image;
          ctx.addImage(image, null, "image");
        }
      }
      const attributes = {};
      if (Array.isArray(service.ports)) {
        const ports = service.ports
          .map(portValue)
          .filter((value) => value !== null)
          .slice(0, 8);
        if (ports.length > 0) attributes.ports = ports;
      }
      const buildContext = safeBuildContext(
        typeof service.build === "string" ? service.build : service.build?.context,
      );
      if (buildContext !== null) attributes.build = buildContext;
      if (Object.keys(attributes).length === 0) {
        ctx.addService("service", name, null, image, null);
      } else {
        ctx.addService("service", name, null, image, attributes);
      }
      const dependsOn = Array.isArray(service.depends_on)
        ? service.depends_on.map((entry) => (typeof entry === "string" ? entry : entry?.service))
        : service.depends_on && typeof service.depends_on === "object"
          ? Object.keys(service.depends_on)
          : [];
      for (const dependency of dependsOn) {
        if (boundedToken(dependency) !== null) {
          ctx.resolve("service", dependency, resourceId("service", name), "depends_on", null);
        }
      }
      const networks = Array.isArray(service.networks)
        ? service.networks
        : service.networks && typeof service.networks === "object"
          ? Object.keys(service.networks)
          : [];
      for (const network of networks) {
        if (boundedToken(network) !== null) {
          ctx.resolve("network", network, resourceId("service", name), "network", null);
        }
      }
      if (Array.isArray(service.volumes)) {
        for (const entry of service.volumes) {
          let source = null;
          if (typeof entry === "string") {
            const colon = entry.indexOf(":");
            source = colon === -1 ? entry : entry.slice(0, colon);
          } else if (
            entry !== null &&
            typeof entry === "object" &&
            typeof entry.source === "string"
          ) {
            source = entry.source;
          }
          if (
            source !== null &&
            boundedToken(source) !== null &&
            !source.startsWith("/") &&
            !source.startsWith("~") &&
            !source.startsWith(".")
          ) {
            ctx.resolve("volume", source, resourceId("service", name), "volume", null);
          }
        }
      }
    }
  }
  for (const [kind, key] of [
    ["network", "networks"],
    ["volume", "volumes"],
    ["configmap", "configs"],
    ["secret", "secrets"],
  ]) {
    const section = typeof doc === "object" ? doc[key] : null;
    if (section && typeof section === "object" && !Array.isArray(section)) {
      for (const name of Object.keys(section)) {
        if (boundedToken(name) !== null) ctx.addResource(kind, name, null, null);
      }
    }
  }
  return ctx.finalize();
}

// ---------------------------------------------------------------------------
// Kubernetes manifests
// ---------------------------------------------------------------------------

function k8sNamespace(entry) {
  const namespace = entry?.metadata?.namespace;
  return typeof namespace === "string" && boundedToken(namespace) !== null ? namespace : "";
}

// Label of a declaration or same-namespace reference. Only names declared in
// more than one namespace of this artifact are qualified.
function k8sLabel(colliding, kind, name, namespace) {
  return namespace !== "" && colliding.has(`${kind}\0${name}`)
    ? qualifiedLabel(namespace, name)
    : name;
}

function k8sTarget(namespace) {
  return namespace === "" ? {} : { targetNamespace: namespace };
}

function k8sContainerRefs(ctx, resourceIdOf, container, docIndex, ref, target) {
  if (Array.isArray(container.envFrom)) {
    for (const entry of container.envFrom) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (typeof entry.configMapRef?.name === "string") {
        ctx.resolve(
          "configmap",
          ref("configmap", entry.configMapRef.name),
          resourceIdOf,
          "env_from",
          docIndex,
          target,
        );
      }
      if (typeof entry.secretRef?.name === "string") {
        ctx.resolve(
          "secret",
          ref("secret", entry.secretRef.name),
          resourceIdOf,
          "env_from",
          docIndex,
          target,
        );
      }
    }
  }
  if (Array.isArray(container.env)) {
    for (const entry of container.env) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (typeof entry.valueFrom?.configMapKeyRef?.name === "string") {
        ctx.resolve(
          "configmap",
          ref("configmap", entry.valueFrom.configMapKeyRef.name),
          resourceIdOf,
          "value_from",
          docIndex,
          target,
        );
      }
      if (typeof entry.valueFrom?.secretKeyRef?.name === "string") {
        ctx.resolve(
          "secret",
          ref("secret", entry.valueFrom.secretKeyRef.name),
          resourceIdOf,
          "value_from",
          docIndex,
          target,
        );
      }
    }
  }
}

function k8sVolumes(ctx, resourceIdOf, spec, docIndex, ref, target) {
  if (!spec || typeof spec !== "object" || !Array.isArray(spec.volumes)) return;
  for (const volume of spec.volumes) {
    if (!volume || typeof volume !== "object" || Array.isArray(volume)) continue;
    if (typeof volume.configMap?.name === "string") {
      ctx.resolve(
        "configmap",
        ref("configmap", volume.configMap.name),
        resourceIdOf,
        "volume_from",
        docIndex,
        target,
      );
    }
    if (typeof volume.secret?.secretName === "string") {
      ctx.resolve(
        "secret",
        ref("secret", volume.secret.secretName),
        resourceIdOf,
        "volume_from",
        docIndex,
        target,
      );
    }
    if (typeof volume.persistentVolumeClaim?.claimName === "string") {
      ctx.resolve(
        "pvc",
        ref("pvc", volume.persistentVolumeClaim.claimName),
        resourceIdOf,
        "volume_from",
        docIndex,
        target,
      );
    }
  }
}

function handleContainer(ctx, container, resourceLabel, docIndex) {
  if (
    typeof container.name !== "string" ||
    container.name === "" ||
    boundedToken(container.name) === null
  )
    return;
  let image = null;
  if (
    typeof container.image === "string" &&
    !isInterpolated(container.image) &&
    boundedToken(container.image) !== null
  ) {
    image = container.image;
    ctx.addImage(image, docIndex, "container");
  } else if (typeof container.image === "string") {
    ctx.addIndicator("interpolation", docIndex);
  }
  const attributes = {};
  if (Array.isArray(container.ports)) {
    const ports = container.ports
      .filter((port) => port && typeof port === "object" && Number.isInteger(port.containerPort))
      .map((port) => String(port.containerPort))
      .slice(0, 8);
    if (ports.length > 0) attributes.ports = ports;
  }
  const label = `${resourceLabel}:${container.name}`;
  if (Object.keys(attributes).length > 0) {
    ctx.addService("container", label, docIndex, image, attributes);
  } else {
    ctx.addService("container", label, docIndex, image, null);
  }
}

function handleK8sEntry(ctx, entry, docIndex, colliding) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
  if (typeof entry.kind !== "string" || entry.kind === "" || entry.metadata?.name === undefined)
    return;
  const name = boundedToken(String(entry.metadata.name));
  if (name === null) return;
  const kind = normalizeK8sKind(entry.kind);
  const namespace = k8sNamespace(entry);
  const label = k8sLabel(colliding, kind, name, namespace);
  const ref = (targetKind, target) => k8sLabel(colliding, targetKind, target, namespace);
  const target = k8sTarget(namespace);
  const attributes = {};
  if (typeof entry.apiVersion === "string" && boundedToken(entry.apiVersion) !== null) {
    attributes.apiVersion = entry.apiVersion;
  }
  if (
    typeof entry.metadata?.namespace === "string" &&
    boundedToken(entry.metadata.namespace) !== null
  ) {
    attributes.namespace = entry.metadata.namespace;
  }
  const id = ctx.addResource(
    kind,
    label,
    docIndex,
    Object.keys(attributes).length > 0 ? attributes : null,
  );

  let templateSpec = entry.spec;
  if (entry.spec && typeof entry.spec === "object" && !Array.isArray(entry.spec)) {
    templateSpec =
      entry.spec.template?.spec ?? entry.spec.jobTemplate?.spec?.template?.spec ?? entry.spec;
  }
  if (CONTAINER_KINDS.has(kind) && templateSpec && typeof templateSpec === "object") {
    for (const container of Array.isArray(templateSpec.containers) ? templateSpec.containers : []) {
      handleContainer(ctx, container, label, docIndex);
      k8sContainerRefs(ctx, id, container, docIndex, ref, target);
    }
    k8sVolumes(ctx, id, templateSpec, docIndex, ref, target);
  }

  if (
    kind === "service" &&
    entry.spec &&
    typeof entry.spec === "object" &&
    !Array.isArray(entry.spec)
  ) {
    if (
      entry.spec.selector &&
      typeof entry.spec.selector === "object" &&
      !Array.isArray(entry.spec.selector)
    ) {
      const selectors = Object.entries(entry.spec.selector)
        .filter(
          ([key, value]) => boundedToken(key) !== null && boundedToken(String(value)) !== null,
        )
        .map(([key, value]) => `${key}:${value}`)
        .slice(0, 8);
      if (selectors.length > 0) {
        const record = ctx.resources.find((candidate) => candidate.id === id);
        if (record) record.attributes = { ...record.attributes, selector: selectors };
      }
    }
  }

  if (
    kind === "ingress" &&
    entry.spec &&
    typeof entry.spec === "object" &&
    !Array.isArray(entry.spec) &&
    Array.isArray(entry.spec.rules)
  ) {
    for (const rule of entry.spec.rules) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
      const paths = rule.http?.paths;
      if (!Array.isArray(paths)) continue;
      for (const item of paths) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        if (typeof item.backend?.service?.name === "string") {
          const backend = ref("service", item.backend.service.name);
          ctx.resolve("service", backend, id, "backend", docIndex, target);
        }
      }
    }
  }
}

function extractKubernetes(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "kubernetes";
  ctx.status = "parsed";
  ctx.lineCount = lineCount(text);
  const docs = splitDocuments(text);
  let recognized = 0;
  let failed = 0;
  const entries = [];
  for (let index = 0; index < docs.length; index++) {
    let doc;
    try {
      doc = parseDeploymentYaml(docs[index].text);
    } catch (error) {
      failed++;
      ctx.addDiagnostic(index + 1, "malformed", safeReason(error));
      continue;
    }
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) continue;
    if (doc.kind === "List" && Array.isArray(doc.items)) {
      for (const item of doc.items) entries.push([item, docs[index].start]);
      recognized++;
      continue;
    }
    if (typeof doc.kind !== "string" && doc.apiVersion === undefined) continue;
    entries.push([doc, docs[index].start]);
    recognized++;
  }
  const colliding = collidingNames(
    entries
      .filter(([entry]) => typeof entry?.kind === "string" && entry.metadata?.name !== undefined)
      .map(([entry]) => [
        `${normalizeK8sKind(entry.kind)}\0${entry.metadata.name}`,
        k8sNamespace(entry),
      ]),
  );
  for (const [entry, start] of entries) handleK8sEntry(ctx, entry, start, colliding);
  if (recognized === 0 && failed > 0) {
    ctx.status = "malformed";
    ctx.reason = "NO_VALID_DOCUMENTS";
  } else if (recognized === 0) {
    ctx.status = "unsupported";
    ctx.reason = "NO_KUBERNETES";
  }
  return ctx.finalize();
}

// ---------------------------------------------------------------------------
// Helm chart metadata and templates
// ---------------------------------------------------------------------------

function extractHelmChart(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "helm_chart";
  ctx.status = "parsed";
  ctx.lineCount = lineCount(text);
  let doc;
  try {
    doc = parseDeploymentYaml(text);
  } catch (error) {
    ctx.status = "malformed";
    ctx.reason = safeReason(error);
    ctx.addDiagnostic(null, "malformed", safeReason(error));
    return ctx.finalize();
  }
  if (
    doc &&
    typeof doc === "object" &&
    !Array.isArray(doc) &&
    typeof doc.name === "string" &&
    boundedToken(doc.name) !== null
  ) {
    const attributes = {};
    if (typeof doc.version === "string" && boundedToken(doc.version) !== null) {
      attributes.version = doc.version;
    }
    ctx.addResource(
      "chart",
      doc.name,
      null,
      Object.keys(attributes).length > 0 ? attributes : null,
    );
  }
  return ctx.finalize();
}

// A quoted template scalar states the same value as a parsed YAML one.
function unquoted(value) {
  return value.replace(/^(["'])(.*)\1$/, "$2");
}

function extractHelmTemplate(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "helm_template";
  ctx.status = "parsed";
  const lines = String(text).split(/\r?\n/);
  ctx.lineCount = lines.length;
  // `name:` and `namespace:` count only as direct children of the `metadata:`
  // block that is a sibling of `kind:`.
  const declarations = [];
  let pending = null;
  let metadata = null;
  // Block scalar bodies are values, never declarations.
  const masked = maskBlockScalars(text);
  const maskedLines = masked.text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (masked.bodyLines.has(i)) {
      if (line.includes("{{") || line.includes("}}")) ctx.addIndicator("template_marker", i + 1);
      continue;
    }
    if (line.includes("{{") || line.includes("}}")) {
      ctx.addIndicator("template_marker", i + 1);
      pending = null;
      metadata = null;
      continue;
    }
    if (/^---(?:[ \t]+(?:#.*)?)?$/.test(line)) {
      pending = null;
      metadata = null;
      continue;
    }
    const uncommented = stripYamlComment(maskedLines[i]);
    const stripped = uncommented.trim();
    if (stripped === "") continue;
    const indent = uncommented.length - uncommented.trimStart().length;
    if (metadata !== null && indent <= metadata.indent) metadata = null;
    const kindMatch = stripped.match(/^kind:\s*([A-Za-z0-9_-]+)\s*$/);
    if (kindMatch && metadata === null && (pending === null || indent <= pending.indent)) {
      pending = { kind: kindMatch[1], indent };
      metadata = null;
      continue;
    }
    if (pending !== null && indent === pending.indent && /^metadata:\s*$/.test(stripped)) {
      metadata = { kind: pending.kind, indent, childIndent: null, record: null, namespace: "" };
      pending = null;
      continue;
    }
    if (metadata !== null) {
      metadata.childIndent ??= indent;
      if (indent === metadata.childIndent) {
        const nameMatch = stripped.match(/^name:\s*([^\s]+)\s*$/);
        const name = nameMatch === null ? undefined : unquoted(nameMatch[1]);
        if (name !== undefined && metadata.record === null && boundedToken(name) !== null) {
          const kind = normalizeK8sKind(metadata.kind);
          if (kind !== "cloud_resource") {
            metadata.record = {
              kind,
              name,
              line: i + 1,
              namespace: metadata.namespace,
            };
            declarations.push(metadata.record);
          } else {
            ctx.addIndicator("interpolation", i + 1);
          }
          continue;
        }
        const namespaceMatch = stripped.match(/^namespace:\s*([^\s]+)\s*$/);
        const namespace = namespaceMatch === null ? undefined : unquoted(namespaceMatch[1]);
        if (namespace !== undefined && boundedToken(namespace) !== null) {
          metadata.namespace = namespace;
          if (metadata.record !== null) metadata.record.namespace = namespace;
          continue;
        }
      }
    }
    const imageMatch = stripped.match(/^image:\s*([^\s]+)\s*$/);
    if (imageMatch && boundedToken(imageMatch[1]) !== null && looksLikeImage(imageMatch[1])) {
      ctx.addImage(imageMatch[1], i + 1, "value");
      continue;
    }
  }
  const colliding = collidingNames(
    declarations.map(({ kind, name, namespace }) => [`${kind}\0${name}`, namespace]),
  );
  for (const { kind, name, line, namespace } of declarations) {
    // The namespace lets a reference from another artifact find this one (W18).
    const attributes = namespace === "" ? null : { namespace };
    ctx.addResource(kind, k8sLabel(colliding, kind, name, namespace), line, attributes);
  }
  return ctx.finalize();
}

// ---------------------------------------------------------------------------
// Terraform HCL (bounded literal subset)
// ---------------------------------------------------------------------------

// Every line that can end an HCL heredoc: a bare word, optionally indented.
const HCL_TERMINATOR = /^[ \t]*([A-Za-z_][\w-]*)[ \t\r]*$/gm;

function hclTerminators(text) {
  return indexTerminators(
    Array.from(text.matchAll(HCL_TERMINATOR), (match) => [
      match[1],
      { index: match.index, end: match.index + match[0].length },
    ]),
  );
}

// Strip comments and lift heredoc bodies out of the line stream. Body lines are
// blanked (line numbers are kept) so their text can never open a comment, a
// string, or a block; each body is returned under its opening line index.
function stripHclComments(text) {
  const lines = [];
  const heredocs = new Map();
  let current = "";
  // Open string (`"`) and `${` interpolation (`{`) contexts, innermost last.
  const open = [];
  let pendingHeredocs = [];
  let terminators = null;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "\n") {
      lines.push(current);
      current = "";
      open.length = 0;
      i++;
      for (const { word, opened } of pendingHeredocs) {
        terminators ??= hclTerminators(text);
        const end = nextTerminator(terminators.get(word), i, (candidate) => candidate.index);
        if (end === undefined) continue;
        const body = text.slice(i, end.index).split("\n");
        body.pop();
        heredocs.set(opened, `${heredocs.get(opened) ?? ""}${body.join("\n")}\n`);
        for (let blank = 0; blank < body.length; blank++) lines.push("");
        i = end.end;
      }
      pendingHeredocs = [];
      continue;
    }
    if (open.at(-1) === '"') {
      if (ch === "\\" && next !== undefined && next !== "\n") {
        current += ch + next;
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{" && text[i - 1] !== "$") {
        open.push("{");
        current += "${";
        i += 2;
        continue;
      }
      if (ch === '"') open.pop();
      current += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      open.push('"');
    } else if (ch === "{" && open.length > 0) {
      open.push("{");
    } else if (ch === "}" && open.length > 0) {
      open.pop();
    } else if (ch === "#" || (ch === "/" && next === "/")) {
      while (i < n && text[i] !== "\n") i++;
      continue;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    } else if (ch === "<" && next === "<") {
      const match = /^<<-?([A-Za-z_][\w-]*)[ \t]*\r?(?=\n)/.exec(text.slice(i, i + 160));
      if (match !== null) pendingHeredocs.push({ word: match[1], opened: lines.length });
    }
    current += ch;
    i++;
  }
  lines.push(current);
  return { lines, heredocs };
}

// Net bracket depth change of one line, ignoring brackets inside strings.
function bracketDepth(value) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (inString && ch === "\\") {
      i++;
    } else if (ch === '"') {
      inString = !inString;
    } else if (!inString && (ch === "{" || ch === "[")) {
      depth++;
    } else if (!inString && (ch === "}" || ch === "]")) {
      depth--;
    }
  }
  return depth;
}

// Terraform names are unique per type, not per mapped kind. Unmapped types are
// always labelled `type/name`; mapped kinds and data sources keep the bare name
// unless two types declare it in the same artifact.
function tfLabeller(declarations) {
  const key = (block, type, name) =>
    `${block === "data" ? "data_source" : mappedKind(type)}\0${name}`;
  const colliding = collidingNames(
    declarations.map(([block, type, name]) => [key(block, type, name), type]),
  );
  return (block, type, name) =>
    (block !== "data" && mappedKind(type) === "cloud_resource") ||
    colliding.has(key(block, type, name))
      ? qualifiedLabel(type, name)
      : name;
}

function tfTarget(type) {
  return { targetType: type.slice(0, DEPLOYMENT_LIMITS.maxLabel) };
}

function tfReference(expression, labelFor) {
  const expr = expression.trim();
  let match;
  if ((match = expr.match(/^var\.([A-Za-z_][\w-]*)(?=$|[.[])/)) !== null) {
    return { kind: "variable", label: match[1] };
  }
  if ((match = expr.match(/^local\.([A-Za-z_][\w-]*)(?=$|[.[])/)) !== null) {
    return { kind: "local", label: match[1] };
  }
  if ((match = expr.match(/^data\.([A-Za-z_][\w-]*)\.([A-Za-z0-9_-]+)/)) !== null) {
    return {
      kind: "data_source",
      label: labelFor("data", match[1], match[2]),
      target: tfTarget(match[1]),
    };
  }
  if ((match = expr.match(/^([a-z][a-z0-9-]*_[\w-]*\.)([A-Za-z0-9_-]+)\./)) !== null) {
    const type = match[1].slice(0, -1);
    return {
      kind: mappedKind(type),
      label: labelFor("resource", type, match[2]),
      target: tfTarget(type),
    };
  }
  return null;
}

function classifyTfValue(ctx, block, value, line, labelFor) {
  if (block.id === null) return;
  for (const match of value.matchAll(/\$\{([^}]+)\}/g)) {
    const inner = match[1].trim();
    if (/^module\.([A-Za-z_][\w-]*)\./.test(inner)) {
      ctx.addStub("output", inner.split(".")[1] ?? inner, block.id, "output", line);
      continue;
    }
    const reference = tfReference(inner, labelFor);
    if (reference !== null) {
      ctx.resolve(reference.kind, reference.label, block.id, "reference", line, reference.target);
    } else {
      ctx.addIndicator(/\b\w+\(/.test(inner) ? "template_function" : "interpolation", line);
    }
  }
  let candidate = value.trim();
  const quoted = candidate.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (quoted !== null) candidate = quoted[1];
  if (!candidate.includes("${") && !candidate.includes("\n")) {
    const moduleMatch = candidate.match(/^module\.([A-Za-z_][\w-]*)\./);
    if (moduleMatch !== null) {
      ctx.addStub("output", moduleMatch[1], block.id, "output", line);
    } else {
      const reference = tfReference(candidate, labelFor);
      if (reference !== null) {
        ctx.resolve(reference.kind, reference.label, block.id, "reference", line, reference.target);
      } else if (/^[A-Za-z_][\w-]*\s*\(/.test(candidate)) {
        ctx.addIndicator("template_function", line);
      }
    }
  }
  if (/^<<-?/.test(value.trim())) {
    ctx.addIndicator("heredoc", line);
  }
}

function handleTfDependsOn(ctx, block, value, line, labelFor) {
  if (block.id === null) return;
  for (const match of value.matchAll(/(?:^|[\s,["])(data\.)?([a-z][\w-]*)\.([A-Za-z0-9_-]+)/g)) {
    const [, data, type, name] = match;
    if (data !== undefined) {
      const label = labelFor("data", type, name);
      ctx.resolve("data_source", label, block.id, "reference", line, tfTarget(type));
    } else if (type !== "module") {
      const label = labelFor("resource", type, name);
      ctx.resolve(mappedKind(type), label, block.id, "reference", line, tfTarget(type));
    }
  }
  for (const match of value.matchAll(/module\.([A-Za-z_][\w-]*)/g)) {
    ctx.resolve("module", match[1], block.id, "reference", line);
  }
}

function handleTfAttribute(ctx, block, name, valueStart, idx, source) {
  const { lines, heredocs, labelFor } = source;
  if (name === "for_each") {
    ctx.addIndicator("for_each", idx + 1);
    return idx;
  }
  if (name === "count") {
    ctx.addIndicator("count", idx + 1);
    return idx;
  }
  if (name === "depends_on") {
    handleTfDependsOn(ctx, block, valueStart, idx + 1, labelFor);
    return idx;
  }
  let value = valueStart;
  let depth = bracketDepth(valueStart);
  let cursor = idx;
  if (depth > 0) {
    for (let j = idx + 1; j < lines.length; j++) {
      value += "\n" + lines[j];
      depth += bracketDepth(lines[j]);
      if (depth <= 0) {
        cursor = j;
        break;
      }
      if (j - idx > 64) {
        ctx.addIndicator("heredoc", idx + 1);
        cursor = j;
        break;
      }
    }
  }
  if (block.type === "locals" && /^[A-Za-z_][\w-]*$/.test(name)) {
    ctx.addResource("local", name, idx + 1, null);
  }
  if (
    (block.type === "resource" || block.type === "data") &&
    (name === "image" || name === "image_uri" || name === "ami")
  ) {
    const literal = value.trim().match(/^"((?:[^"\\]|\\.)*)"$/);
    if (literal !== null && !isInterpolated(literal[1]) && looksLikeImage(literal[1])) {
      ctx.addImage(literal[1], idx + 1, "value");
      return idx;
    }
  }
  if (block.type === "module" && name === "source") {
    const literal = value.trim().match(/^"((?:[^"\\]|\\.)*)"$/);
    if (literal !== null && /^[A-Za-z0-9._/-]+$/.test(literal[1]) && block.record !== null) {
      block.record.attributes = { ...block.record.attributes, source: literal[1] };
    }
  }
  if (block.type === "terraform" && name === "required_version" && block.record !== null) {
    const literal = value.trim().match(/^"((?:[^"\\]|\\.)*)"$/);
    if (literal !== null) {
      block.record.attributes = { ...block.record.attributes, requiredVersion: literal[1] };
    }
  }
  classifyTfValue(ctx, block, value, idx + 1, labelFor);
  for (let j = idx; j <= cursor; j++) {
    for (const match of (heredocs.get(j) ?? "").matchAll(/(?<!\$)\$\{[^}]+\}/g)) {
      classifyTfValue(ctx, block, `"${match[0]}"`, j + 1, labelFor);
    }
  }
  return cursor;
}

function pushTfBlock(ctx, stack, type, l1, l2, line, labelFor) {
  let id = null;
  let record = null;
  const recordOf = () => ctx.resources.find((candidate) => candidate.id === id) ?? null;
  if (type === "resource" && l1 !== null && l2 !== null && boundedToken(l2) !== null) {
    id = ctx.addResource(mappedKind(l1), labelFor("resource", l1, l2), line, { type: l1 });
    record = recordOf();
  } else if (type === "data" && l1 !== null && l2 !== null && boundedToken(l2) !== null) {
    id = ctx.addResource("data_source", labelFor("data", l1, l2), line, { type: l1 });
    record = recordOf();
  } else if (type === "variable" && l1 !== null && boundedToken(l1) !== null) {
    id = ctx.addResource("variable", l1, line, null);
    record = recordOf();
  } else if (type === "module" && l1 !== null && boundedToken(l1) !== null) {
    id = ctx.addResource("module", l1, line, null);
    record = recordOf();
  } else if (type === "output" && l1 !== null && boundedToken(l1) !== null) {
    id = ctx.addResource("output", l1, line, null);
    record = recordOf();
  } else if (type === "provider") {
    const label = l1 !== null && boundedToken(l1) !== null ? l1 : "default";
    id = ctx.addResource("provider", label, line, null);
    record = recordOf();
  } else if (type === "locals") {
    const label = l1 !== null && boundedToken(l1) !== null ? l1 : "default";
    id = ctx.addResource("local", label, line, null);
    record = recordOf();
  } else if (type === "terraform") {
    id = ctx.addResource("terraform", "root", line, null);
    record = recordOf();
  }
  stack.push({ type, label1: l1, label2: l2, line, id, record });
}

const TF_HEADER = /^([A-Za-z][\w-]*)(?:\s+"([^"]+)")?(?:\s+"([^"]+)")?\s*\{/;

// A complete block on one line: `variable "x" { type = string }`.
function oneLineBlock(trimmed) {
  const header = trimmed.match(TF_HEADER);
  if (header === null || !trimmed.endsWith("}") || bracketDepth(trimmed) !== 0) return null;
  return {
    type: header[1],
    label1: header[2] ?? null,
    label2: header[3] ?? null,
    body: trimmed.slice(header[0].length, -1).trim(),
  };
}

function extractTerraform(text, path) {
  if (/\.tf\.json$/i.test(path)) return extractTerraformJson(text, path);
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "terraform";
  ctx.status = "parsed";
  const { lines, heredocs } = stripHclComments(String(text));
  ctx.lineCount = lines.length;
  const declarations = [];
  for (const line of lines) {
    const header = line.trim().match(TF_HEADER);
    if (header !== null && /^(?:resource|data)$/.test(header[1]) && header[3] !== undefined) {
      declarations.push([header[1], header[2], header[3]]);
    }
  }
  const labelFor = tfLabeller(declarations);
  const source = { lines, heredocs, labelFor };
  const stack = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (trimmed === "") continue;
    if (trimmed === "}") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    const single = stack.length === 0 ? oneLineBlock(trimmed) : null;
    if (single !== null) {
      const { type, label1, label2, body } = single;
      if (`${label1}${label2}`.includes("${")) {
        ctx.addIndicator("interpolation", idx + 1);
        continue;
      }
      pushTfBlock(ctx, stack, type, label1, label2, idx + 1, labelFor);
      const inner = body.match(/^([A-Za-z][\w-]*)\s*=\s*(.*)$/);
      if (inner) handleTfAttribute(ctx, stack.at(-1), inner[1], inner[2], idx, source);
      stack.pop();
      continue;
    }
    const header = trimmed.match(/^([A-Za-z][\w-]*)(?:\s+"([^"]+)")?(?:\s+"([^"]+)")?\s*\{$/);
    if (header && !header[0].includes("${")) {
      pushTfBlock(ctx, stack, header[1], header[2] ?? null, header[3] ?? null, idx + 1, labelFor);
      continue;
    }
    const dynamic = trimmed.match(/^dynamic\s+"([^"]+)"\s*\{$/);
    if (dynamic) {
      ctx.addIndicator("dynamic", idx + 1);
      stack.push({
        type: "dynamic",
        label1: dynamic[1],
        label2: null,
        line: idx + 1,
        id: null,
        record: null,
      });
      continue;
    }
    const attr = trimmed.match(/^([A-Za-z][\w-]*)\s*=\s*(.*)$/);
    if (attr && stack.length > 0) {
      idx = handleTfAttribute(ctx, stack[stack.length - 1], attr[1], attr[2], idx, source);
      continue;
    }
    if (trimmed.includes("${") && /[{(]$/.test(trimmed)) {
      ctx.addIndicator("interpolation", idx + 1);
      stack.push({
        type: "opaque",
        label1: null,
        label2: null,
        line: idx + 1,
        id: null,
        record: null,
      });
      continue;
    }
    const nested = trimmed.match(/^([A-Za-z][\w-]*)(?:\s+"([^"]+)")?\s*\{$/);
    if (nested && stack.length > 0) {
      stack.push({
        type: "nested",
        label1: nested[2] ?? null,
        label2: null,
        line: idx + 1,
        id: null,
        record: null,
      });
      continue;
    }
  }
  return ctx.finalize();
}

// Terraform JSON syntax: an object (or array of objects) at every block level.
function tfObjects(value) {
  return (Array.isArray(value) ? value : [value]).filter(
    (entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry),
  );
}

// `[key, value]` pairs of one block level; `//` is the JSON comment property.
function tfEntries(value) {
  return tfObjects(value)
    .flatMap((entry) => Object.entries(entry))
    .filter(([key]) => key !== "//");
}

function tfJsonBlocks(doc) {
  const blocks = [];
  for (const [type, value] of tfEntries(doc)) {
    if (type === "resource" || type === "data") {
      for (const [label1, names] of tfEntries(value)) {
        for (const [label2, body] of tfEntries(names)) blocks.push([type, label1, label2, body]);
      }
    } else if (["module", "output", "provider", "variable"].includes(type)) {
      for (const [label1, body] of tfEntries(value)) blocks.push([type, label1, null, body]);
    } else if (type === "locals" || type === "terraform") {
      blocks.push([type, null, null, value]);
    }
  }
  return blocks;
}

function walkTfJson(ctx, block, value, labelFor) {
  if (typeof value === "string") {
    if (value.includes("${")) {
      classifyTfValue(ctx, block, JSON.stringify(value), null, labelFor);
    }
  } else if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) walkTfJson(ctx, block, child, labelFor);
  }
}

function handleTfJsonAttribute(ctx, block, name, value, labelFor) {
  if (name === "for_each" || name === "count") {
    ctx.addIndicator(name, null);
    return;
  }
  if (name === "depends_on") {
    const targets = [value].flat().filter((entry) => typeof entry === "string");
    handleTfDependsOn(ctx, block, targets.join(" "), null, labelFor);
    return;
  }
  if (block.type === "locals") ctx.addResource("local", name, null, null);
  if (typeof value === "string" && !isInterpolated(value)) {
    if (
      (block.type === "resource" || block.type === "data") &&
      (name === "image" || name === "image_uri" || name === "ami") &&
      looksLikeImage(value) &&
      boundedToken(value) !== null
    ) {
      ctx.addImage(value, null, "value");
      return;
    }
    if (block.record !== null) {
      if (block.type === "module" && name === "source" && /^[A-Za-z0-9._/-]+$/.test(value)) {
        block.record.attributes = { ...block.record.attributes, source: value };
      }
      if (block.type === "terraform" && name === "required_version") {
        block.record.attributes = { ...block.record.attributes, requiredVersion: value };
      }
    }
  }
  walkTfJson(ctx, block, value, labelFor);
}

function extractTerraformJson(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "terraform";
  ctx.status = "parsed";
  ctx.lineCount = lineCount(text);
  let blocks;
  try {
    blocks = tfJsonBlocks(JSON.parse(text));
  } catch {
    ctx.status = "malformed";
    ctx.reason = "PARSE_UNSUPPORTED";
    ctx.addDiagnostic(null, "malformed", "PARSE_UNSUPPORTED");
    return ctx.finalize();
  }
  const labelFor = tfLabeller(blocks.filter(([, , name]) => name !== null));
  for (const [type, label1, label2, body] of blocks) {
    const stack = [];
    pushTfBlock(ctx, stack, type, label1, label2, null, labelFor);
    for (const [name, value] of tfEntries(body)) {
      handleTfJsonAttribute(ctx, stack[0], name, value, labelFor);
    }
  }
  return ctx.finalize();
}

// ---------------------------------------------------------------------------
// CloudFormation (literal resources + safe intrinsic subset)
// ---------------------------------------------------------------------------

function handleCfRef(ctx, target, fromId) {
  if (typeof target !== "string" || target === "") return;
  if (target.startsWith("AWS::")) {
    ctx.addIndicator("pseudo_parameter", null);
    return;
  }
  ctx.resolveByLabel(target, fromId, "reference", null);
}

function handleCfGetAtt(ctx, value, fromId) {
  const target = Array.isArray(value) ? value[0] : String(value).split(".")[0];
  if (typeof target === "string" && target !== "") handleCfRef(ctx, target, fromId);
}

function handleCfSub(ctx, value, fromId) {
  const template = Array.isArray(value) ? value[0] : value;
  if (typeof template !== "string") {
    ctx.addIndicator("intrinsic", null);
    return;
  }
  for (const match of template.matchAll(/\$\{([^}]+)\}/g)) {
    const inner = match[1];
    if (inner.startsWith("!") || inner.includes("!")) {
      ctx.addIndicator("intrinsic", null);
      continue;
    }
    const target = inner.split(".")[0];
    if (target !== "") handleCfRef(ctx, target, fromId);
  }
}

function handleYamlTag(ctx, value, fromId) {
  const match = String(value).match(/^!([A-Za-z]+)\s+(.+)$/);
  if (!match) return;
  const tag = match[1];
  const rest = match[2].trim();
  if (tag === "Ref") handleCfRef(ctx, rest, fromId);
  else if (tag === "GetAtt") handleCfGetAtt(ctx, rest, fromId);
  else if (tag === "Sub") handleCfSub(ctx, rest, fromId);
  else if (tag === "ImportValue") ctx.addStub("output", rest, fromId, "export", null);
  else if (INTRINSIC_TAGS.has(tag)) ctx.addIndicator("intrinsic", null);
}

function walkCf(ctx, node, fromId) {
  if (Array.isArray(node)) {
    for (const item of node) walkCf(ctx, item, fromId);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "Ref") {
      handleCfRef(ctx, value, fromId);
      continue;
    }
    if (key === "Fn::GetAtt") {
      handleCfGetAtt(ctx, value, fromId);
      continue;
    }
    if (key === "Fn::Sub") {
      handleCfSub(ctx, value, fromId);
      continue;
    }
    if (key === "Fn::ImportValue") {
      if (typeof value === "string") ctx.addStub("output", value, fromId, "export", null);
      continue;
    }
    if (
      key === "Condition" ||
      (key.startsWith("Fn::") && !["Fn::GetAtt", "Fn::Sub"].includes(key))
    ) {
      ctx.addIndicator("intrinsic", null);
      walkCf(ctx, value, fromId);
      continue;
    }
    if (typeof value === "string" && value.startsWith("!")) {
      handleYamlTag(ctx, value, fromId);
      continue;
    }
    walkCf(ctx, value, fromId);
  }
}

function cfResourcesInto(ctx, resources) {
  if (!resources || typeof resources !== "object" || Array.isArray(resources)) return;
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (!resource || typeof resource !== "object" || Array.isArray(resource)) continue;
    if (typeof resource.Type !== "string" || resource.Type === "") continue;
    const id = ctx.addResource(cfKind(resource.Type), logicalId, null, { type: resource.Type });
    walkCf(ctx, resource, id);
  }
}

function extractCloudFormation(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "cloudformation";
  ctx.status = "parsed";
  ctx.lineCount = lineCount(text);
  let doc;
  try {
    doc = /\.json$/i.test(path) ? JSON.parse(text) : parseDeploymentYaml(text);
  } catch (error) {
    ctx.status = "malformed";
    ctx.reason = safeReason(error);
    ctx.addDiagnostic(null, "malformed", safeReason(error));
    return ctx.finalize();
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    ctx.status = "unsupported";
    ctx.reason = "NO_TEMPLATE";
    return ctx.finalize();
  }
  if (doc.Transform !== undefined) ctx.addIndicator("transform", null);
  if (doc.Parameters && typeof doc.Parameters === "object" && !Array.isArray(doc.Parameters)) {
    for (const [name, definition] of Object.entries(doc.Parameters)) {
      const attributes = {};
      if (definition && typeof definition === "object" && typeof definition.Type === "string") {
        attributes.type = definition.Type;
      }
      ctx.addResource(
        "parameter",
        name,
        null,
        Object.keys(attributes).length > 0 ? attributes : null,
      );
    }
  }
  if (doc.Outputs && typeof doc.Outputs === "object" && !Array.isArray(doc.Outputs)) {
    for (const [name, definition] of Object.entries(doc.Outputs)) {
      const id = ctx.addResource("output", name, null, null);
      if (definition && typeof definition === "object" && !Array.isArray(definition)) {
        walkCf(ctx, definition, id);
      }
    }
  }
  if (doc.Conditions && typeof doc.Conditions === "object" && !Array.isArray(doc.Conditions)) {
    const conditionCount = Object.keys(doc.Conditions).length;
    for (let conditionIndex = 0; conditionIndex < conditionCount; conditionIndex++) {
      ctx.addIndicator("intrinsic", null);
    }
  }
  cfResourcesInto(ctx, doc.Resources);
  return ctx.finalize();
}

// ---------------------------------------------------------------------------
// Serverless Framework configs
// ---------------------------------------------------------------------------

function serverlessVariables(ctx, text) {
  for (const match of String(text).matchAll(/\$\{([^}]+)\}/g)) {
    const inner = match[1].trim();
    const prefix = inner.split(":")[0];
    if (
      prefix === "env" ||
      prefix === "opt" ||
      prefix === "ssm" ||
      prefix === "cf" ||
      prefix === "s3"
    ) {
      const label = inner.slice(0, 64);
      if (boundedToken(label) !== null)
        ctx.addStub("cloud_resource", label, null, "resolver", null);
    } else if (prefix === "self" || prefix === "param") {
      ctx.addIndicator("resolver", null);
    } else if (prefix === "file") {
      ctx.addIndicator("remote_module", null);
    } else {
      ctx.addIndicator("interpolation", null);
    }
  }
}

function extractServerless(text, path) {
  const ctx = new ExtractionContext(path, DEPLOYMENT_LIMITS);
  ctx.kind = "serverless";
  ctx.status = "parsed";
  ctx.lineCount = lineCount(text);
  let doc;
  try {
    doc = parseDeploymentYaml(text);
  } catch (error) {
    ctx.status = "malformed";
    ctx.reason = safeReason(error);
    ctx.addDiagnostic(null, "malformed", safeReason(error));
    return ctx.finalize();
  }
  serverlessVariables(ctx, text);
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    ctx.status = "unsupported";
    ctx.reason = "NO_SERVERLESS";
    return ctx.finalize();
  }
  if (typeof doc.service === "string" && boundedToken(doc.service) !== null) {
    ctx.addResource("service", doc.service, null, null);
  }
  if (doc.provider && typeof doc.provider === "object" && !Array.isArray(doc.provider)) {
    const attributes = {};
    if (typeof doc.provider.name === "string" && boundedToken(doc.provider.name) !== null) {
      attributes.platform = doc.provider.name;
    }
    if (typeof doc.provider.runtime === "string" && boundedToken(doc.provider.runtime) !== null) {
      attributes.runtime = doc.provider.runtime;
    }
    const providerName = doc.provider.name ?? "default";
    ctx.addResource(
      "provider",
      boundedToken(providerName) !== null ? providerName : "default",
      null,
      Object.keys(attributes).length > 0 ? attributes : null,
    );
  }
  if (doc.functions && typeof doc.functions === "object" && !Array.isArray(doc.functions)) {
    for (const [functionName, fn] of Object.entries(doc.functions)) {
      if (!fn || typeof fn !== "object" || Array.isArray(fn)) continue;
      if (boundedToken(functionName) === null) continue;
      let image = null;
      if (typeof fn.image === "string") {
        if (isInterpolated(fn.image)) {
          ctx.addIndicator("interpolation", null);
        } else if (boundedToken(fn.image) !== null) {
          image = fn.image;
          ctx.addImage(image, null, "image");
        }
      }
      const attributes = {};
      if (typeof fn.handler === "string" && boundedToken(fn.handler) !== null) {
        attributes.handler = fn.handler;
      }
      if (typeof fn.runtime === "string" && boundedToken(fn.runtime) !== null) {
        attributes.runtime = fn.runtime;
      }
      if (Array.isArray(fn.events) && fn.events.length > 0) {
        const events = fn.events
          .map((event) => {
            if (!event || typeof event !== "object" || Array.isArray(event)) return null;
            const keys = Object.keys(event);
            return keys.length > 0 ? keys[0] : null;
          })
          .filter((value) => value !== null)
          .slice(0, 8);
        if (events.length > 0) attributes.events = events;
      }
      ctx.addService(
        "function",
        functionName,
        null,
        image,
        Object.keys(attributes).length > 0 ? attributes : null,
      );
      ctx.addResource("function", functionName, null, null);
    }
  }
  if (doc.resources && typeof doc.resources === "object" && !Array.isArray(doc.resources)) {
    cfResourcesInto(ctx, doc.resources.Resources);
  }
  return ctx.finalize();
}

// ---------------------------------------------------------------------------
// Kind detection and dispatch
// ---------------------------------------------------------------------------

const DEPLOYMENT_DIRS = new Set([
  "cloudformation",
  "cfn",
  "charts",
  "deploy",
  "deployment",
  "helm",
  "iac",
  "infra",
  "infrastructure",
  "k8s",
  "kubernetes",
  "manifests",
  "sam",
  "terraform",
]);

function detectDeploymentKind(path, text) {
  const base = basenameOf(path);
  if (/^dockerfile(?:\..*)?$/i.test(base) || /\.dockerfile$/i.test(base)) return "dockerfile";
  if (/^(?:docker-)?compose(?:\..*)?\.ya?ml$/i.test(base)) return "compose";
  if (base === "serverless.yml" || base === "serverless.yaml") return "serverless";
  if (base === "Chart.yaml" || base === "Chart.lock") return "helm_chart";
  if (base === "values.yaml" || base === "values.yml") return "helm_chart";
  if (/\.tf$/i.test(base) || /\.tf\.json$/i.test(base)) return "terraform";
  if (/\.(?:ya?ml|json)$/i.test(base)) {
    if (/\{\{/.test(text) && /\/templates\/[^/]+\.(?:ya?ml|json)$/.test(path))
      return "helm_template";
    // Text inside a block scalar says nothing about what the file is.
    text = maskBlockScalars(text).text;
    if (/Transform:\s*['"]?AWS::Serverless/.test(text)) return "cloudformation";
    if (/^service:\s*\S/m.test(text) && /^functions:/m.test(text)) return "serverless";
    if (/^apiVersion:\s*\S/m.test(text) && /^kind:\s*\S/m.test(text)) return "kubernetes";
    if (/^Resources:/m.test(text)) return "cloudformation";
    if (/^\s*\{/.test(text) && /"Resources"\s*:/.test(text)) return "cloudformation";
    if (/^services:/m.test(text)) return "compose";
    if (/^kind:\s*\S/m.test(text) && /^metadata:/m.test(text)) return "kubernetes";
  }
  return "unknown";
}

function isPathCandidate(path) {
  const base = basenameOf(path);
  if (/^dockerfile(?:\..*)?$/i.test(base) || /\.dockerfile$/i.test(base)) return true;
  if (/^(?:docker-)?compose(?:\..*)?\.ya?ml$/i.test(base)) return true;
  if (base === "serverless.yml" || base === "serverless.yaml") return true;
  if (
    base === "Chart.yaml" ||
    base === "Chart.lock" ||
    base === "values.yaml" ||
    base === "values.yml"
  )
    return true;
  if (/\.tf(?:\.json)?$/i.test(base)) return true;
  if (
    base === "kustomization.yaml" ||
    base === "kustomization.yml" ||
    base === "template.yaml" ||
    base === "template.yml"
  )
    return true;
  if (/\.(?:ya?ml|json)$/i.test(base)) {
    const dirs = path.split("/").slice(0, -1);
    if (dirs.some((dir) => DEPLOYMENT_DIRS.has(dir))) return true;
    if (dirs.includes("templates")) return true;
  }
  return false;
}

export function discoverDeploymentArtifacts(files) {
  const seen = new Set();
  const result = [];
  for (const file of Array.isArray(files) ? files : []) {
    if (typeof file !== "string" || file === "") continue;
    if (!isPathCandidate(file)) continue;
    if (seen.has(file)) continue;
    seen.add(file);
    result.push(file);
  }
  return result.toSorted();
}

export function extractArtifact(kind, text, path) {
  switch (kind) {
    case "dockerfile":
      return extractDockerfile(text, path);
    case "compose":
      return extractCompose(text, path);
    case "kubernetes":
      return extractKubernetes(text, path);
    case "helm_chart":
      return extractHelmChart(text, path);
    case "helm_template":
      return extractHelmTemplate(text, path);
    case "terraform":
      return extractTerraform(text, path);
    case "cloudformation":
      return extractCloudFormation(text, path);
    case "serverless":
      return extractServerless(text, path);
    default:
      throw new DeploymentModelError(
        "UNSUPPORTED_ARTIFACT",
        "no deployment extractor for artifact",
      );
  }
}

export {
  detectDeploymentKind,
  extractCloudFormation,
  extractCompose,
  extractDockerfile,
  extractHelmChart,
  extractHelmTemplate,
  extractKubernetes,
  extractServerless,
  extractTerraform,
};
