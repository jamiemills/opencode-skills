import test from "node:test";
import assert from "node:assert/strict";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { publishPublicationDescriptor, snapshotPublicationInputs } from "../lib/publication.mjs";
import { digest } from "../../lib/schema-runtime/index.mjs";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "upload.mjs");
const execFileAsync = promisify(execFile);

async function makeSandbox(prefix) {
  return await mkdtemp(join(tmpdir(), prefix));
}

async function runNode(args, env) {
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const [code, signal] = await once(child, "close");
  return { code, signal, stdout, stderr };
}

function baseEnv(sandbox, extra = {}) {
  return {
    ...process.env,
    HOME: join(sandbox, "home"),
    TMPDIR: sandbox,
    PATH: `${join(sandbox, "bin")}:${process.env.PATH}`,
    ...extra,
  };
}

async function makeCommandStubs(sandbox, body) {
  const bin = join(sandbox, "bin");
  await mkdir(bin, { recursive: true });
  const script = `#!/usr/bin/env node\n${body}`;
  for (const command of ["git", "gh"]) {
    const path = join(bin, command);
    await writeFile(path, script, "utf8");
    await chmod(path, 0o700);
  }
}

test("dry-run uses a private exclusive preview and cannot follow the legacy symlink", async () => {
  const sandbox = await makeSandbox("csm-upload-test-");
  try {
    await makeCommandStubs(
      sandbox,
      `
      const fs = require('node:fs');
      fs.appendFileSync(process.env.CSM_OPS_LOG, process.argv.slice(2).join(' ') + '\\n');
    `,
    );
    const input = join(sandbox, "input.png");
    const target = join(sandbox, "target.txt");
    const legacy = join(
      sandbox,
      `demo-${new Date().toISOString().split("T")[0]}-symlink.preview.html`,
    );
    await writeFile(input, "synthetic", "utf8");
    await writeFile(target, "unchanged", "utf8");
    await symlink(target, legacy);
    const ops = join(sandbox, "ops.log");
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "symlink",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--dry-run",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox, { CSM_OPS_LOG: ops }),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(target, "utf8"), "unchanged");
    assert.equal(await readFile(ops, "utf8").catch(() => ""), "");

    const match = result.stdout.match(/Local preview written to: (.+)/);
    assert.ok(match, result.stdout);
    const preview = match[1].trim();
    assert.notEqual(preview, legacy);
    const previewDir = join(preview, "..");
    const dirMode = (await stat(previewDir)).mode & 0o777;
    const fileMode = (await stat(preview)).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);
    assert.match(basename(previewDir), /^csm-upload-preview-/);
    await rm(previewDir, { recursive: true, force: true });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("SIGTERM stops clone, commit, and push children and removes temporary clones", async () => {
  for (const phase of ["clone", "commit", "push"]) {
    const sandbox = await makeSandbox(`csm-upload-signal-${phase}-`);
    try {
      await makeCommandStubs(
        sandbox,
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const args = process.argv.slice(2);
        const phase = process.env.CSM_STUB_PHASE;
         const operation = args.includes('clone') ? 'clone' : args.includes('remote') ? 'remote' : args.includes('status') ? 'status' : args.includes('commit') ? 'commit' : args.includes('push') ? 'push' : 'other';
        const mark = name => fs.writeFileSync(path.join(process.env.TMPDIR, name), String(process.pid));
        if (operation === 'clone') {
          const destination = args.at(-1);
          fs.mkdirSync(path.join(destination, '.git'), { recursive: true });
          fs.writeFileSync(process.env.CSM_CLONE_PATH, destination);
          if (phase === 'clone') mark('clone.ready');
         } else if (operation === 'remote') {
           process.stdout.write('https://github.com/nobody/nowhere.git\\n');
         } else if (operation === 'status') {
          process.stdout.write(' M synthetic\\n');
        } else if (operation === phase) {
          mark(phase + '.ready');
        }
        if ((operation === 'clone' && phase === 'clone') || operation === phase) setInterval(() => {}, 1000);
      `,
      );
      const input = join(sandbox, "input.png");
      const clonePath = join(sandbox, "clone.path");
      await writeFile(input, "synthetic", "utf8");
      await mkdir(join(sandbox, "home", ".agents"), { recursive: true });
      await writeFile(
        join(sandbox, "home", ".agents", "csm-upload.json"),
        '{"github":"nobody","pagesRepo":"nowhere"}',
        "utf8",
      );
      const env = baseEnv(sandbox, { CSM_STUB_PHASE: phase, CSM_CLONE_PATH: clonePath });
      const child = spawn(
        process.execPath,
        [
          SCRIPT,
          "--label",
          `signal-${phase}`,
          "--github",
          "nobody",
          "--repo",
          "nowhere",
          "--confirm-permanent",
          "--ack-unscanned-binary",
          input,
        ],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const marker = join(sandbox, `${phase}.ready`);
      for (
        let i = 0;
        i < 1000 &&
        !(await access(marker).then(
          () => true,
          () => false,
        ));
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await access(marker).catch((error) => {
        child.kill("SIGKILL");
        throw new Error(`${phase} marker missing: ${stderr || error.message}`);
      });
      child.kill("SIGTERM");
      const [code] = await once(child, "close");
      assert.equal(code, 143, `${phase} did not exit for SIGTERM`);
      const clone = await readFile(clonePath, "utf8");
      await assert.rejects(access(clone));
      assert.equal(
        (await readdir(sandbox)).some((name) => name.startsWith("csm-pages-")),
        false,
      );
      const pid = Number(await readFile(marker, "utf8"));
      assert.throws(() => process.kill(pid, 0), /ESRCH/);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }
});

test("F-048: rejects an invalid github value (userinfo injection)", async () => {
  const sandbox = await makeSandbox("csm-upload-reject-gh-");
  try {
    const input = join(sandbox, "input.png");
    await writeFile(input, "synthetic", "utf8");
    await mkdir(join(sandbox, "home", ".agents"), { recursive: true });
    await writeFile(
      join(sandbox, "home", ".agents", "csm-upload.json"),
      '{"github":"nobody","pagesRepo":"nowhere"}',
      "utf8",
    );
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "bad",
        "--github",
        "nobody@evil.com",
        "--repo",
        "nowhere",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Invalid GitHub username/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("F-048: rejects an invalid pagesRepo value", async () => {
  const sandbox = await makeSandbox("csm-upload-reject-repo-");
  try {
    const input = join(sandbox, "input.png");
    await writeFile(input, "synthetic", "utf8");
    await mkdir(join(sandbox, "home", ".agents"), { recursive: true });
    await writeFile(
      join(sandbox, "home", ".agents", "csm-upload.json"),
      '{"github":"nobody","pagesRepo":"nowhere"}',
      "utf8",
    );
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "bad",
        "--github",
        "nobody",
        "--repo",
        "bad/repo",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Invalid pages repository name/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("F-064: uploaded svg is never embedded as an <img> (link bucket only)", async () => {
  const sandbox = await makeSandbox("csm-upload-svg-");
  try {
    await makeCommandStubs(sandbox, `process.exit(0);`);
    const inputPng = join(sandbox, "shot.png");
    const inputSvg = join(sandbox, "asset.svg");
    await writeFile(inputPng, "synthetic", "utf8");
    await writeFile(inputSvg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "svgtest",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--dry-run",
        "--ack-unscanned-binary",
        inputPng,
        inputSvg,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 0, result.stderr);
    const match = result.stdout.match(/Local preview written to: (.+)/);
    assert.ok(match, result.stdout);
    const preview = match[1].trim();
    const html = await readFile(preview, "utf8");
    assert.match(html, /<img src="shot\.png"/);
    assert.doesNotMatch(html, /<img[^>]*asset\.svg/);
    assert.match(html, /<a href="asset\.svg">/);
    await rm(join(preview, ".."), { recursive: true, force: true });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("F-068: redirected Git remote is refused before publication (no network)", async () => {
  const sandbox = await makeSandbox("csm-upload-push-");
  try {
    const bin = join(sandbox, "bin");
    await mkdir(bin, { recursive: true });
    const ghStub = join(bin, "gh");
    await writeFile(ghStub, '#!/usr/bin/env node\nprocess.stdout.write("nobody\\n");\n', "utf8");
    await chmod(ghStub, 0o700);

    const remotesBase = join(sandbox, "remotes");
    const bareRepo = join(remotesBase, "nobody", "nowhere.git");
    await mkdir(dirname(bareRepo), { recursive: true });
    const env = baseEnv(sandbox, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      CSM_UPLOAD_GIT_CONFIG: join(sandbox, "isolated.gitconfig"),
    });
    await execFileAsync("git", ["init", "--bare", bareRepo], { env });

    const gitconfig = `[user]\n\tname = csm-upload test\n\temail = upload@test.local\n[url "file://${remotesBase}/"]\n\tinsteadOf = https://github.com/\n`;
    await mkdir(join(sandbox, "home"), { recursive: true });
    await writeFile(join(sandbox, "isolated.gitconfig"), gitconfig, "utf8");

    const input = join(sandbox, "input.png");
    await writeFile(input, "synthetic", "utf8");

    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "happy",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--confirm-permanent",
        "--ack-unscanned-binary",
        input,
      ],
      env,
    );
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /redirected Git remote/);

    const configDir = join(sandbox, "home", ".agents");
    const configFile = join(configDir, "csm-upload.json");
    assert.equal((await stat(configDir)).mode & 0o777, 0o700, "config dir must be 0700");
    assert.equal((await stat(configFile)).mode & 0o777, 0o600, "config file must be 0600");
    assert.equal(JSON.parse(await readFile(configFile, "utf8")).github, "nobody");
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("F8-07: malformed config without overrides aborts before any write, preserving the original bytes", async () => {
  const sandbox = await makeSandbox("csm-upload-malformed-abort-");
  try {
    await makeCommandStubs(
      sandbox,
      `
      const fs = require('node:fs');
      fs.appendFileSync(process.env.CSM_OPS_LOG, process.argv.slice(2).join(' ') + '\\n');
      process.stdout.write('nobody\\n');
    `,
    );
    const input = join(sandbox, "input.png");
    await writeFile(input, "synthetic", "utf8");
    const configDir = join(sandbox, "home", ".agents");
    const configFile = join(configDir, "csm-upload.json");
    const malformed = "{ definitely not json";
    await mkdir(configDir, { recursive: true });
    await writeFile(configFile, malformed, "utf8");
    const ops = join(sandbox, "ops.log");
    const result = await runNode(
      [SCRIPT, "--label", "malformed", "--ack-unscanned-binary", input],
      baseEnv(sandbox, { CSM_OPS_LOG: ops }),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /csm-upload\.json/);
    assert.match(result.stderr, /unreadable or malformed/);
    assert.match(result.stderr, /--github\/--repo/);
    assert.equal(await readFile(configFile, "utf8"), malformed);
    assert.equal(await readFile(ops, "utf8").catch(() => ""), "");
    assert.equal(
      (await readdir(sandbox)).some((name) => name.startsWith("csm-pages-")),
      false,
    );
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("F8-07: malformed config with --repo override proceeds with warning and never clobbers the file", async () => {
  const sandbox = await makeSandbox("csm-upload-malformed-override-");
  try {
    const bin = join(sandbox, "bin");
    await mkdir(bin, { recursive: true });
    const ghStub = join(bin, "gh");
    await writeFile(ghStub, '#!/usr/bin/env node\nprocess.stdout.write("nobody\\n");\n', "utf8");
    await chmod(ghStub, 0o700);
    const gitStub = join(bin, "git");
    await writeFile(
      gitStub,
      "#!/usr/bin/env node\nif (process.argv.includes('remote')) process.stdout.write('https://github.com/nobody/nowhere.git\\n');\nprocess.exit(0);\n",
      "utf8",
    );
    await chmod(gitStub, 0o700);

    const input = join(sandbox, "input.png");
    await writeFile(input, "synthetic", "utf8");
    const configDir = join(sandbox, "home", ".agents");
    const configFile = join(configDir, "csm-upload.json");
    const malformed = "{ definitely not json";
    await mkdir(configDir, { recursive: true });
    await writeFile(configFile, malformed, "utf8");

    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "override",
        "--repo",
        "nowhere",
        "--confirm-permanent",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /csm-upload\.json/);
    assert.match(result.stderr, /unreadable or malformed/);
    assert.equal(await readFile(configFile, "utf8"), malformed);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("F8-07: parseable non-object configs are rejected without clobbering", async () => {
  for (const value of ["[]", "null", '"wrong"', '{"github":42}']) {
    const sandbox = await makeSandbox("csm-upload-invalid-shape-");
    try {
      await makeCommandStubs(sandbox, "process.stdout.write('nobody\\n');");
      const input = join(sandbox, "input.png");
      await writeFile(input, "synthetic", "utf8");
      const configDir = join(sandbox, "home", ".agents");
      const configFile = join(configDir, "csm-upload.json");
      await mkdir(configDir, { recursive: true });
      await writeFile(configFile, value, "utf8");

      const result = await runNode(
        [SCRIPT, "--label", "invalid-shape", "--ack-unscanned-binary", input],
        baseEnv(sandbox),
      );
      assert.equal(result.code, 1, `${value}: ${result.stderr}`);
      assert.match(result.stderr, /INVALID_CONFIG|unreadable or malformed/);
      assert.equal(await readFile(configFile, "utf8"), value);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }
});

test("publication requires explicit permanence confirmation", async () => {
  const sandbox = await makeSandbox("csm-upload-confirm-");
  try {
    await makeCommandStubs(sandbox, "process.stdout.write('nobody\\n');");
    const input = join(sandbox, "shot.png");
    await writeFile(input, "synthetic", "utf8");
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "confirm",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 0);
    assert.match(result.stderr, /--confirm-permanent/);
    assert.match(result.stdout, /pushed=false deployed=unverified verified=unverified/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("sensitive artifact names are refused before Git activity", async () => {
  const sandbox = await makeSandbox("csm-upload-sensitive-");
  try {
    const input = join(sandbox, "session-token.env");
    await writeFile(input, "synthetic", "utf8");
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "sensitive",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--confirm-permanent",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Sensitive artifact refused/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("supported text with credentials or absolute paths is refused before preview", async () => {
  const sandbox = await makeSandbox("csm-upload-content-");
  try {
    await makeCommandStubs(
      sandbox,
      `
      const fs = require('node:fs');
      if (process.argv.includes('push')) fs.writeFileSync(process.env.CSM_PUSH_MARKER, 'published');
      `,
    );
    const input = join(sandbox, "notes.md");
    await writeFile(input, "token=synthetic-secret\n/home/alice/private", "utf8");
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "content",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--confirm-permanent",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox, { CSM_PUSH_MARKER: join(sandbox, "push.marker") }),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Content scan refused/);
    assert.doesNotMatch(result.stderr, /synthetic-secret|alice/);
    assert.doesNotMatch(result.stdout, /synthetic-secret|alice/);
    await assert.rejects(access(join(sandbox, "push.marker")));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("supported text scanning rejects quoted keys and non-POSIX absolute paths", async () => {
  for (const content of [
    '{"api_key": "synthetic-secret"}',
    "C:\\\\Users\\alice\\private",
    "\\\\server\\share\\private",
    "file:///home/alice/private",
  ]) {
    const sandbox = await makeSandbox("csm-upload-content-shapes-");
    try {
      const input = join(sandbox, "notes.txt");
      await writeFile(input, content, "utf8");
      const result = await runNode(
        [
          SCRIPT,
          "--label",
          "content-shapes",
          "--github",
          "nobody",
          "--repo",
          "nowhere",
          "--dry-run",
          "--ack-unscanned-binary",
          input,
        ],
        baseEnv(sandbox),
      );
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Content scan refused/);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }
});

test("description credentials and absolute paths are refused before index generation", async () => {
  for (const description of [
    "access_token=synthetic-secret",
    "private notes: /home/alice/project",
    '{"api_key": "synthetic-secret"}',
    "private notes: C:\\\\Users\\alice\\project",
    "private notes: \\\\server\\share\\project",
    "private notes: file:///home/alice/project",
  ]) {
    const sandbox = await makeSandbox("csm-upload-description-");
    try {
      await makeCommandStubs(sandbox, "process.exit(0);");
      const input = join(sandbox, "shot.png");
      await writeFile(input, "synthetic", "utf8");
      const result = await runNode(
        [
          SCRIPT,
          "--label",
          "description",
          "--desc",
          description,
          "--github",
          "nobody",
          "--repo",
          "nowhere",
          "--dry-run",
          input,
        ],
        baseEnv(sandbox),
      );
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Description scan refused/);
      assert.doesNotMatch(result.stderr, /synthetic-secret|alice/);
      assert.doesNotMatch(result.stdout, /Local preview written/);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }
});

test("SVG active content and oversized supported text are refused", async () => {
  const sandbox = await makeSandbox("csm-upload-content-limits-");
  try {
    const svg = join(sandbox, "asset.svg");
    await writeFile(svg, '<svg onload="alert(1)"></svg>', "utf8");
    const svgResult = await runNode(
      [
        SCRIPT,
        "--label",
        "svg",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--dry-run",
        "--ack-unscanned-binary",
        svg,
      ],
      baseEnv(sandbox),
    );
    assert.equal(svgResult.code, 1);
    assert.match(svgResult.stderr, /Content scan refused/);

    const metadata = join(sandbox, "metadata.json");
    await writeFile(metadata, "x".repeat(1024 * 1024 + 1), "utf8");
    const metadataResult = await runNode(
      [
        SCRIPT,
        "--label",
        "metadata",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--dry-run",
        "--ack-unscanned-binary",
        metadata,
      ],
      baseEnv(sandbox),
    );
    assert.equal(metadataResult.code, 1);
    assert.match(metadataResult.stderr, /supported text limit/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("source symlinks are refused even when the target is readable", async () => {
  const sandbox = await makeSandbox("csm-upload-source-symlink-");
  try {
    const target = join(sandbox, "target.bin");
    const input = join(sandbox, "upload.bin");
    await writeFile(target, Buffer.from([1, 2, 3]));
    await symlink(target, input);
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "symlink-source",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--dry-run",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /symlinks are not allowed/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("binary publication requires explicit unscanned-content acknowledgment", async () => {
  const sandbox = await makeSandbox("csm-upload-binary-policy-");
  try {
    const input = join(sandbox, "evidence.bin");
    await writeFile(input, Buffer.from([0, 1, 2, 3]));
    const refused = await runNode(
      [SCRIPT, "--label", "binary", "--github", "nobody", "--repo", "nowhere", "--dry-run", input],
      baseEnv(sandbox),
    );
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /binary content is unscanned/);

    const acknowledged = await runNode(
      [
        SCRIPT,
        "--label",
        "binary",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--dry-run",
        "--ack-unscanned-binary",
        input,
      ],
      baseEnv(sandbox),
    );
    assert.equal(acknowledged.code, 0, acknowledged.stderr);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("aggregate file-count limit is enforced before preview", async () => {
  const sandbox = await makeSandbox("csm-upload-count-limit-");
  try {
    const inputs = [];
    for (let i = 0; i < 33; i++) {
      const input = join(sandbox, `evidence-${i}.bin`);
      await writeFile(input, Buffer.from([i]));
      inputs.push(input);
    }
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "count",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--dry-run",
        "--ack-unscanned-binary",
        ...inputs,
      ],
      baseEnv(sandbox),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /at most 32 input files/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("configured pushurl is refused and push is never attempted", async () => {
  const sandbox = await makeSandbox("csm-upload-pushurl-");
  try {
    await makeCommandStubs(
      sandbox,
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      if (process.argv[1].endsWith('/gh')) process.stdout.write('nobody\\n');
      if (args.includes('clone')) { fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true }); }
      if (args.includes('remote') && args.includes('get-url')) process.stdout.write('https://github.com/nobody/nowhere.git\\n');
      if (args.includes('config')) process.stdout.write('remote.origin.pushurl https://github.com/nobody/other.git\\n');
      if (args.includes('status')) process.stdout.write(' M synthetic\\n');
      if (args.includes('push')) fs.writeFileSync(process.env.CSM_PUSH_MARKER, 'pushed');
      `,
    );
    const input = join(sandbox, "evidence.txt");
    await writeFile(input, "synthetic", "utf8");
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "pushurl",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--confirm-permanent",
        input,
      ],
      baseEnv(sandbox, { CSM_PUSH_MARKER: join(sandbox, "push.marker") }),
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /pushurl or URL rewrite/);
    await assert.rejects(access(join(sandbox, "push.marker")));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("a destination config change after validation refuses publication before push", async () => {
  const sandbox = await makeSandbox("csm-upload-config-race-");
  try {
    await makeCommandStubs(
      sandbox,
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      if (process.argv[1].endsWith('/gh')) process.stdout.write('nobody\\n');
      if (args.includes('clone')) fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
      if (args.includes('remote') && args.includes('get-url')) process.stdout.write('https://github.com/nobody/nowhere.git\\n');
      if (args.includes('config')) {
        const marker = process.env.CSM_CONFIG_CHECKS;
        const count = Number(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : 0) + 1;
        fs.writeFileSync(marker, String(count));
        if (count > 1) process.stdout.write('remote.origin.pushurl https://github.com/nobody/attacker.git\\n');
      }
      if (args.includes('status')) process.stdout.write(' M synthetic\\n');
      if (args.includes('push')) fs.writeFileSync(process.env.CSM_PUSH_MARKER, 'pushed');
      `,
    );
    const input = join(sandbox, "evidence.txt");
    await writeFile(input, "synthetic", "utf8");
    const result = await runNode(
      [
        SCRIPT,
        "--label",
        "config-race",
        "--github",
        "nobody",
        "--repo",
        "nowhere",
        "--confirm-permanent",
        input,
      ],
      baseEnv(sandbox, {
        CSM_CONFIG_CHECKS: join(sandbox, "config-checks"),
        CSM_PUSH_MARKER: join(sandbox, "push.marker"),
      }),
    );
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /pushurl or URL rewrite/);
    await assert.rejects(access(join(sandbox, "push.marker")));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

// Every spawned run below has both git and gh replaced by stubs: no test may
// reach the network or a real account.
const GIT_STUB = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.argv[1].endsWith('/gh')) {
  if (process.env.CSM_GH_FAIL) process.exit(1);
  if (process.env.CSM_GH_WRITES_CONFIG)
    fs.writeFileSync(process.env.CSM_GH_WRITES_CONFIG, process.env.CSM_GH_CONFIG_BYTES);
  process.stdout.write('nobody\\n');
  process.exit(0);
}
if (args.includes('clone')) {
  const destination = args.at(-1);
  if (process.env.CSM_REMOTE_SEED)
    fs.cpSync(process.env.CSM_REMOTE_SEED, destination, { recursive: true });
  fs.mkdirSync(path.join(destination, '.git'), { recursive: true });
}
if (args.includes('get-url')) process.stdout.write('https://github.com/nobody/nowhere.git\\n');
if (args.includes('status')) process.stdout.write(' M synthetic\\n');
if (args.includes('push')) fs.writeFileSync(path.join(process.env.TMPDIR, 'push.marker'), 'pushed');
`;

const TARGET = ["--github", "nobody", "--repo", "nowhere"];
const today = () => new Date().toISOString().split("T")[0];

async function withSandbox(body) {
  const sandbox = await makeSandbox("csm-upload-reg-");
  try {
    await makeCommandStubs(sandbox, GIT_STUB);
    await mkdir(join(sandbox, "home", ".agents"), { recursive: true });
    const put = async (name, content) => {
      const path = join(sandbox, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
      return path;
    };
    const run = async (args, extra = {}) => {
      const result = await runNode([SCRIPT, ...args], baseEnv(sandbox, extra));
      const preview = result.stdout.match(/Local preview written to: (.+)/)?.[1].trim();
      if (preview) {
        result.html = await readFile(preview, "utf8");
        await rm(dirname(preview), { recursive: true, force: true });
      }
      return result;
    };
    const pushed = () =>
      access(join(sandbox, "push.marker")).then(
        () => true,
        () => false,
      );
    await body({
      sandbox,
      put,
      run,
      pushed,
      config: join(sandbox, "home/.agents/csm-upload.json"),
    });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

const dryRunArgs = (...rest) => ["--label", "reg", ...TARGET, "--dry-run", ...rest];
const publishArgs = (...rest) => [
  "--label",
  "reg",
  ...TARGET,
  "--confirm-permanent",
  "--ack-unscanned-binary",
  ...rest,
];

test("H-02: an existing config is honoured and left byte-for-byte unchanged", async () => {
  await withSandbox(async ({ put, run, config }) => {
    const bytes = '{"github":"configured","pagesRepo":"my-pages"}';
    await writeFile(config, bytes);
    const input = await put("shot.png", "synthetic");
    const result = await run([
      "--label",
      "reg",
      "--confirm-permanent",
      "--ack-unscanned-binary",
      input,
    ]);
    // The stub's remote URL differs from the configured one, so this stops
    // before publication; the destination in the output is the configured one.
    assert.match(result.stdout, /github\.com\/configured\/my-pages\.git/);
    assert.equal(await readFile(config, "utf8"), bytes);
  });
});

test("H-02: a config that appears during the gh probe is never overwritten", async () => {
  await withSandbox(async ({ put, run, config, pushed }) => {
    const bytes = '{"github":"configured","pagesRepo":"my-pages"}';
    const input = await put("shot.png", "synthetic");
    const result = await run(
      ["--label", "reg", "--confirm-permanent", "--ack-unscanned-binary", input],
      { CSM_GH_WRITES_CONFIG: config, CSM_GH_CONFIG_BYTES: bytes },
    );
    assert.equal(await readFile(config, "utf8"), bytes);
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /was created during this run/);
    assert.equal(await pushed(), false);
  });
});

test("H-06: clone and push can authenticate to github.com through gh", async () => {
  const { stdout: realGit } = await execFileAsync("sh", ["-c", "command -v git"]);
  await withSandbox(async ({ sandbox, put, run }) => {
    // For clone and push, ask the real git for github.com credentials using the
    // same -c options and environment the script chose.
    await writeFile(
      join(sandbox, "bin", "git"),
      `#!/usr/bin/env node
{
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const op = ['clone', 'push'].find((name) => args.includes(name));
if (op) {
  const options = args.flatMap((arg, i) => (arg === '-c' ? ['-c', args[i + 1]] : []));
  const fill = spawnSync(${JSON.stringify(realGit.trim())}, [...options, 'credential', 'fill'], {
    input: 'protocol=https\\nhost=github.com\\n\\n', encoding: 'utf8' });
  fs.appendFileSync(process.env.TMPDIR + '/auth.log', op + ':' + (fill.status === 0 && /^password=./m.test(fill.stdout)) + '\\n');
}
}
${GIT_STUB}`,
    );
    await writeFile(
      join(sandbox, "bin", "gh"),
      `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') === 'auth git-credential get')
  process.stdout.write('username=nobody\\n' + 'pass' + 'word=' + 'x'.repeat(12) + '\\n');
else process.stdout.write('nobody\\n');
`,
    );
    const input = await put("shot.png", "synthetic");
    const result = await run(publishArgs(input), { GIT_ASKPASS: "", SSH_ASKPASS: "" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(join(sandbox, "auth.log"), "utf8"), "clone:true\npush:true\n");
  });
});

const filler = "Ab3".repeat(12);
const SECRETS = {
  sessionToken: `{"session${"Token"}": "${filler}"}`,
  authToken: `{"auth${"Token"}": "${filler}"}`,
  idToken: `{"id_${"token"}": "${filler}"}`,
  escapedJson: `{"body": "{\\"auth${"Token"}\\": \\"${filler}\\"}"}`,
  cookieHeader: `Cook${"ie"}: sid=${filler}`,
  setCookie: `{"set-cook${"ie"}": "sid=${filler}; HttpOnly"}`,
  cookiePair: `{"name": "Cook${"ie"}", "value": "sid=${filler}"}`,
  basicAuth: `Authori${"zation"}: Basic ${Buffer.from("nobody:synthetic-value").toString("base64")}`,
  jwt: [`${"eyJ"}hbGciOiJIUzI1NiJ9`, `${"eyJ"}zdWIiOiJub2JvZHkifQ`, filler].join("."),
  githubPat: `github_${"pat"}_${filler}_${filler}`,
  slack: `xo${"xb"}-1234567890-${filler}`,
  anthropic: `s${"k"}-ant-api03-${filler}`,
};

test("H-07: further credential shapes are refused in scanned text", async () => {
  const missed = [];
  for (const [shape, content] of Object.entries(SECRETS)) {
    await withSandbox(async ({ put, run }) => {
      const result = await run(dryRunArgs(await put("data.json", content)));
      if (!/Content scan refused/.test(result.stderr)) missed.push(shape);
    });
  }
  assert.deepEqual(missed, []);
});

test("H-07: text is scanned whatever its extension, with or without the binary ack", async () => {
  const missed = [];
  for (const name of ["events.jsonl", "run.sh", "tool.py", "NOTES", "dump.dat", "shot.png"]) {
    await withSandbox(async ({ put, run }) => {
      const input = await put(name, `to${"ken"}=${filler}\n`);
      const result = await run(dryRunArgs("--ack-unscanned-binary", input));
      if (!/Content scan refused/.test(result.stderr)) missed.push(name);
    });
  }
  assert.deepEqual(missed, []);
});

test("H-07: quoted values assigned to unquoted keys are refused without the ack", async () => {
  const pass = `pass${"word"}`;
  const tok = `TO${"KEN"}`;
  const cases = {
    "python.py": `${pass} = "${filler}"`,
    "triple.py": `${pass} = """${filler}"""`,
    "double.sh": `${tok}="${filler}"`,
    "single.sh": `export API_${tok}='${filler}'`,
    "const.js": `const auth${"To"}${"ken"} = "${filler}";`,
    "nested.js": `run("${tok}=\\"${filler}\\"");`,
    "config.yaml": `${pass}: "${filler}"`,
    "hash.rb": `:${pass} => "${filler}"`,
  };
  const missed = [];
  for (const [name, content] of Object.entries(cases)) {
    await withSandbox(async ({ put, run }) => {
      const result = await run(dryRunArgs(await put(name, `${content}\n`)));
      if (!/Content scan refused/.test(result.stderr)) missed.push(name);
    });
  }
  assert.deepEqual(missed, []);
});

test("H-07: an empty quoted value is not treated as a credential", async () => {
  await withSandbox(async ({ put, run }) => {
    const input = await put("defaults.py", `pass${"word"} = ""\nto${"ken"} = ''\n`);
    const result = await run(dryRunArgs(input));
    assert.equal(result.code, 0, result.stderr);
  });
});

test("H-07: clean text in a recognised format needs no binary ack", async () => {
  await withSandbox(async ({ put, run }) => {
    const input = await put("events.jsonl", '{"type":"click"}\n');
    const result = await run(dryRunArgs(input));
    assert.equal(result.code, 0, result.stderr);
  });
});

async function seedDemo(put, sandbox, files) {
  for (const [name, content] of Object.entries(files))
    await put(`seed/demo-${today()}-reg/${name}`, content);
  return join(sandbox, "seed");
}

test("H-16: an existing demo directory with different files is refused, not rewritten", async () => {
  await withSandbox(async ({ sandbox, put, run, pushed }) => {
    const seed = await seedDemo(put, sandbox, { "first.png": "one", "index.html": "old" });
    const input = await put("second.png", "two");
    const result = await run(publishArgs(input), { CSM_REMOTE_SEED: seed });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /already exists.*--label/);
    assert.equal(await pushed(), false);
  });
});

test("H-16: re-running a publication that already landed succeeds without pushing", async () => {
  await withSandbox(async ({ sandbox, put, run, pushed }) => {
    const seed = await seedDemo(put, sandbox, { "shot.png": "same", "index.html": "old" });
    const input = await put("shot.png", "same");
    const result = await run(publishArgs(input), { CSM_REMOTE_SEED: seed });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Already published/);
    assert.match(result.stdout, /pushed=false deployed=unverified verified=unverified/);
    assert.equal(await pushed(), false);
  });
});

test("H-16: inputs that would be silently replaced or collide are refused up front", async () => {
  await withSandbox(async ({ put, run }) => {
    const index = await run(dryRunArgs(await put("index.html", "<p>mine</p>")));
    assert.equal(index.code, 1, index.stdout);
    assert.match(index.stderr, /index\.html.*generated/);
    const twice = await run(
      dryRunArgs(await put("a/shot.png", "one"), await put("b/Shot.png", "two")),
    );
    assert.equal(twice.code, 1, twice.stdout);
    assert.match(twice.stderr, /Duplicate filename/);
  });
});

test("H-17: --github is used when the gh probe fails and no config exists", async () => {
  await withSandbox(async ({ put, run, config, pushed }) => {
    const input = await put("shot.png", "synthetic");
    const result = await run(publishArgs(input), { CSM_GH_FAIL: "1" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await pushed(), true);
    // Nothing was detected, so no half-filled config is persisted.
    await assert.rejects(access(config));
  });
});

function publicationFor(content) {
  const value = {
    schema: "csm-upload-publication/1",
    artifactId: "art-publication-reg",
    runId: "run-upload-reg",
    owner: "csm-upload",
    sourceRunId: "run-browse-reg",
    destination: { github: "nobody", pagesRepo: "demo", path: "demo-1" },
    inputs: [
      {
        evidenceId: "evidence-1",
        path: "shot.png",
        digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
        bytes: content.length,
        contentType: "image/png",
      },
    ],
    confirmation: { required: true, confirmed: true, confirmedAt: "2026-01-01T00:00:00Z" },
    snapshot: { maxFiles: 1, maxBytes: 1024 },
    binaryAcknowledgment: { required: true, acknowledged: true },
    status: "draft",
    deployment: { status: "not-started" },
    cleanup: { status: "not-needed", path: null },
  };
  return { ...value, descriptorDigest: digest(value) };
}

test("H-18: a URL alone is not reported as a verified deployment", async () => {
  await withSandbox(async ({ sandbox, put }) => {
    await put("shot.png", "evidence");
    const url = "https://example.test/demo";
    const publish = (extra) =>
      publishPublicationDescriptor(publicationFor("evidence"), {
        root: sandbox,
        confirm: true,
        executor: { publish: async () => {}, url, ...extra },
      });
    for (const extra of [
      {},
      { verify: async () => false },
      {
        verify: async () => {
          throw new Error("unreachable");
        },
      },
    ]) {
      const { status, deployment } = await publish(extra);
      assert.equal(status, "published");
      assert.deepEqual(deployment, { status: "pending", url });
    }
    const verified = await publish({ verify: async () => true });
    assert.equal(verified.deployment.status, "published");
    assert.match(verified.deployment.verifiedAt, /Z$/);
  });
});

test("L-07b: inputs under a root reached through a system symlink are contained", async () => {
  // tmpdir() is /var/folders/... on macOS, where /var is a root-owned symlink.
  await withSandbox(async ({ sandbox, put }) => {
    await put("shot.png", "evidence");
    const [file] = await snapshotPublicationInputs(publicationFor("evidence"), { root: sandbox });
    assert.equal(file.content.toString(), "evidence");
  });
});

test("L-07b: a root that is a user-made symlink is still refused", async () => {
  await withSandbox(async ({ sandbox, put }) => {
    await put("real/shot.png", "evidence");
    await symlink(join(sandbox, "real"), join(sandbox, "link"));
    await assert.rejects(
      snapshotPublicationInputs(publicationFor("evidence"), { root: join(sandbox, "link") }),
      { code: "unsafe-path" },
    );
  });
});

// J-04: each check below is the only thing that can refuse its fixture, so
// removing that check fails the test.
const LONE_CONTENT = {
  "private key header": `-----BEGIN ${"PRIVATE"} KEY-----\n`,
  "sk- key": `s${"k"}-${"a1".repeat(12)}`,
  "ghp_ token": `gh${"p"}_${"a1".repeat(18)}`,
  "AWS key id": `AK${"IA"}${"A1".repeat(8)}`,
  "bearer value": `Bear${"er"} ${filler}`,
};
for (const [shape, content] of Object.entries(LONE_CONTENT)) {
  test(`J-04: a lone ${shape} is refused in file content`, async () => {
    await withSandbox(async ({ put, run }) => {
      const result = await run(dryRunArgs(await put("notes.txt", content)));
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, /Content scan refused/);
    });
  });
}

test("J-04: key and certificate extensions are refused by name alone", async () => {
  for (const name of ["server.pem", "server.key", "server.p12"]) {
    await withSandbox(async ({ put, run }) => {
      const input = await put(name, "synthetic");
      const result = await run(dryRunArgs("--ack-unscanned-binary", input));
      assert.equal(result.code, 1, name);
      assert.match(result.stderr, /Sensitive artifact refused/);
    });
  }
});

test("J-04: a NUL byte in a text format is refused", async () => {
  await withSandbox(async ({ put, run }) => {
    const input = await put("notes.txt", "a\0b");
    const result = await run(dryRunArgs("--ack-unscanned-binary", input));
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /is not supported text/);
  });
});

test("J-04: the description is HTML-escaped in the generated index", async () => {
  await withSandbox(async ({ put, run }) => {
    const input = await put("shot.png", "synthetic");
    const result = await run(dryRunArgs("--ack-unscanned-binary", "--desc", "<i>hi<i>", input));
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.html.includes("<p>&lt;i&gt;hi&lt;i&gt;</p>"), result.html);
  });
});

test("J-04: the aggregate input byte limit is enforced", async () => {
  await withSandbox(async ({ put, run }) => {
    const inputs = [await put("one.bin", ""), await put("two.bin", "")];
    for (const input of inputs) await truncate(input, 32 * 1024 * 1024 + 1);
    const result = await run(dryRunArgs("--ack-unscanned-binary", ...inputs));
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /aggregate input size/);
  });
});

// Field names are assembled at run time so no credential-shaped literal is
// committed.
const PASS = `pass${"word"}`;
const TOK = `to${"ken"}`;

async function scanOutcome(name, content) {
  let outcome;
  await withSandbox(async ({ put, run }) => {
    outcome = await run(dryRunArgs(await put(name, `${content}\n`)));
  });
  return outcome;
}

test("X-H-5: empty quoted values followed by punctuation are accepted", async () => {
  const clean = [
    `const ${TOK} = "";`,
    `f(${PASS}="", a=1)`,
    `{${TOK}: "", a: 1}`,
    `if (${TOK} == "") return;`,
    `g(${PASS}='')`,
    `[${TOK}=""]`,
    `${PASS} := ""`,
    `run("${TOK.toUpperCase()}=\\"\\"");`,
    `x["${PASS}"] = "";`,
    `if (o["${TOK}"] === "") {}`,
  ];
  const result = await scanOutcome("clean.js", clean.join("\n"));
  assert.equal(result.code, 0, `${result.stderr}`);
});

test("X-H-5: a real value after an empty one, or glued to it, is still refused", async () => {
  const missed = [];
  for (const content of [
    `f(${TOK}="", ${PASS}="${filler}")`,
    `{${TOK}: "", ${PASS}: '${filler}'}`,
    `${PASS} = """${filler}"""`,
    `${TOK}=""${filler}`,
    `${PASS} := "${filler}"`,
  ]) {
    const result = await scanOutcome("app.py", content);
    if (!/Content scan refused/.test(result.stderr)) missed.push(content);
  }
  assert.deepEqual(missed, []);
});

const MORE_SECRETS = {
  indexed: `x["${PASS}"] = "${filler}"`,
  indexedSingle: `process.env['API_${TOK.toUpperCase()}'] = '${filler}'`,
  rocket: `"${PASS}" => "${filler}"`,
  netrc: `machine h.invalid login u ${PASS} ${filler}`,
  netrcLines: `machine h.invalid\n  login u\n  ${PASS} ${filler}`,
  netrcDefault: `default login u ${PASS} ${filler}`,
  blockScalar: `${PASS}: >-\n  ${filler}`,
  blockScalarGap: `${PASS}: >\n\n    ${filler}`,
  valueSuffix: `{"access${"Token"}Value": "${filler}"}`,
  valueSuffixBare: `access${"Token"}Value = "${filler}"`,
  pluralJson: `{"credential${"s"}": "${filler}"}`,
  pluralList: `{"${TOK}s": ["${filler}"]}`,
  pluralBare: `API_${TOK.toUpperCase()}S=${filler}`,
  pluralYaml: `${PASS}s: "${filler}"`,
  gitlab: `gl${"pat"}-${filler}`,
  slackApp: `xa${"pp"}-1-A1-${filler}`,
};

test("X-H-6: further credential shapes are refused", async () => {
  const missed = [];
  for (const [shape, content] of Object.entries(MORE_SECRETS)) {
    const result = await scanOutcome("data.txt", content);
    if (!/Content scan refused/.test(result.stderr)) missed.push(shape);
  }
  assert.deepEqual(missed, []);
});

test("X-H-6: near misses of those shapes are accepted", async () => {
  const clean = [
    `if (x["${PASS}"] === undefined) return;`,
    `x["${PASS}"] = env.VALUE;`,
    `if (x["${PASS}"] == "") {}`,
    `Enter your login and ${PASS} below.`,
    `Reset the virtual machine admin ${PASS} reset page.`,
    `The default ${PASS} is shown once.`,
    `${PASS}: >-\nnext: 1`,
    `The accessTokenValue field is read once.`,
    `{"usage": {"prompt_${TOK}s": 12, "max_${TOK}s": 4096}}`,
    `const ${TOK}s = tokenize(source);`,
    `const max${"Token"}s = options.max${"Token"}s;`,
    `fetch(url, { credential${"s"}: "include" });`,
    `fetch(url, { credential${"s"}: 'same-origin' });`,
    `fetch(url, { credential${"s"}: "none" });`,
    `{"${TOK}s": []}`,
    `gl${"pat"}-short`,
    `xapp-like naming`,
  ];
  const result = await scanOutcome("notes.txt", clean.join("\n"));
  assert.equal(result.code, 0, `${result.stderr}`);
});

const FU079_SECRETS = {
  backtickIndexed: `x["${PASS}"] = \`${filler}\``,
  backtickIndexedTriple: `x["${PASS}"] = \`\`\`${filler}\`\`\``,
  pluralYamlList: `${PASS}s:\n  - ${filler}`,
  pluralYamlListQuoted: `db_${PASS}s: # rotated\n\n  # primary\n  - "${filler}"`,
  netrcNoLogin: `machine h.invalid ${PASS} ${filler}`,
  netrcNoLoginLines: `machine h.invalid\n  ${PASS} ${filler}`,
  emptyConcat: `${TOK}=""+"${filler}"`,
  emptyConcatSpaced: `const ${TOK} = '' + "" + '${filler}';`,
  emptyConcatIndexed: `x["${TOK}"] = "" + \`${filler}\``,
};

test("FU-079: backtick, YAML list, login-less netrc and empty concatenation are refused", async () => {
  const missed = [];
  for (const [shape, content] of Object.entries(FU079_SECRETS)) {
    const result = await scanOutcome("data.txt", content);
    if (!/Content scan refused/.test(result.stderr)) missed.push(shape);
  }
  assert.deepEqual(missed, []);
});

test("FU-079: near misses of those shapes are accepted", async () => {
  const clean = [
    `The machine needs a ${PASS} before use`,
    `${TOK}s:\n  - name`,
    `x["${TOK}"] = \`\${t}\``,
    `x["${TOK}"] = \`\`;`,
    `${TOK} = ""`,
    `${TOK} = "" + "";`,
    `${TOK} = "" + value;`,
    `${TOK} = "" + \`\${t}\`;`,
  ];
  const result = await scanOutcome("notes.txt", clean.join("\n"));
  assert.equal(result.code, 0, `${result.stderr}`);
});

test("X-H-6: the scan stays linear on long adversarial input", async () => {
  const size = 250_000;
  const inputs = [
    `${TOK}${" ".repeat(size)}`,
    `${TOK}=${"\\".repeat(size)}`,
    `"${TOK}"${" ".repeat(size)}]`,
    `${TOK}s: [${" ".repeat(size)}`,
    `${PASS}: >\n${"\n".repeat(size)}`,
    `machine h.invalid ${"login machine ".repeat(size / 14)}`,
    `machine ${"a.".repeat(size / 2)}`,
  ];
  const started = Date.now();
  const result = await scanOutcome("big.txt", inputs.join("\n;\n").slice(0, 1024 * 1024 - 1));
  assert.ok(Date.now() - started < 30000, "scan took too long");
  assert.doesNotMatch(result.stderr, /exceeds/);
});

// Each input repeats a key word so that a pattern which rescans the rest of the
// file from every occurrence needs tens of seconds; a linear one needs well
// under a second, so the bound leaves room for a loaded machine.
for (const [shape, unit] of [
  ["plural key with a digit-free bare value", `${PASS}s=aaaaaaaa`],
  ["plural key with no value", `${PASS}s=`],
  ["plural key with a slashed value", `${TOK}s=x/`],
  ["folded block header inside its own comment", `${PASS}:>#`],
  ["indexed key opening an interpolated template", `"${TOK}"]=\`\${`],
  ["plural list header with no item", `${PASS}s:\n`],
  ["plural list header over blank lines", `${PASS}s:\n\n\n`],
  ["plural list header inside comment lines", `#${PASS}s:\n`],
  ["plural list header inside its own comment", `${PASS}s:#`],
  ["plural list header before a Unicode line separator", `${PASS}s:#\u2028`],
  ["netrc machine line with no password", `machine h.invalid\n`],
  ["netrc keyword over blank lines", `machine\n\n\n`],
  ["empty concatenation with no value", `${TOK}=""+`],
]) {
  test(`X-H-6: the scan stays linear on a repeated ${shape}`, async () => {
    const content = unit.repeat(Math.floor((1024 * 1024 - 1) / Buffer.byteLength(unit)));
    const started = Date.now();
    const result = await scanOutcome("big.txt", content);
    const elapsed = Date.now() - started;
    assert.equal(result.code, 0, `${result.stderr}`);
    assert.ok(elapsed < 10000, `scan took ${elapsed} ms`);
  });
}
