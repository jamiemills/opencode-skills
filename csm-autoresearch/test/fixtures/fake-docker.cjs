#!/usr/bin/env node
// Stand-in for the docker CLI; it never talks to Docker. FAKE_MODE picks a fault.
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || "";
const file = (name) => path.join(process.env.FAKE_STATE, name);
const has = (name) => fs.existsSync(file(name));
const out = (text) => process.stdout.write(text);
const fail = (text) => {
  process.stderr.write(text);
  process.exit(1);
};
const digest = "sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94";
const [command] = args;

if (command === "image")
  out(JSON.stringify([{ RepoDigests: [`node@${digest}`], Config: { Env: ["PATH=/bin"] } }]));
else if (command === "create") {
  fs.writeFileSync(file("exists"), "1");
  // The daemon made the container but the client never learned its id.
  if (mode === "createlost") fail("context deadline exceeded");
  out("cid1\n");
} else if (command === "exec" && args[1] === "-i") {
  const bytes = fs.readFileSync(0);
  if (args.at(-1).includes("candidate")) fs.writeFileSync(file("src"), bytes);
} else if (command === "exec" && args[3] === "-e") {
  const bytes = fs.readFileSync(file("src"));
  out(`sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`);
} else if (command === "exec") {
  fs.writeFileSync(file("ran"), "1");
  out(mode === "chatty" ? 'debug: starting\n{"score":1}' : '{"score":1}');
} else if (command === "inspect") {
  if (mode === "daemondies" && has("dead")) fail("Cannot connect to the Docker daemon");
  if (!has("exists")) fail(`Error: No such object: ${args[1]}`);
  const drift = mode === "drift" && has("ran");
  const privileged = mode === "privileged" && has("ran");
  const host = {
    NetworkMode: "none",
    ReadonlyRootfs: !drift,
    Tmpfs: { "/workspace": "rw,noexec,nosuid,nodev,size=1048576" },
    CapDrop: drift ? [] : ["ALL"],
    SecurityOpt: drift ? [] : ["no-new-privileges:true"],
    CpuQuota: 100000,
    Memory: 67108864,
    PidsLimit: 32,
    Privileged: privileged,
  };
  out(
    JSON.stringify([
      {
        Id: "cid1",
        Image: "img",
        Mounts: [],
        Config: { Env: ["PATH=/bin"] },
        State: { Running: !has("killed"), Pid: has("killed") ? 0 : 5 },
        HostConfig: host,
      },
    ]),
  );
} else if (command === "top") out("PID PPID\n");
else if (command === "kill") fs.writeFileSync(file("killed"), "1");
else if (command === "rm") {
  if (mode === "daemondies") {
    fs.writeFileSync(file("dead"), "1");
    fail("Cannot connect to the Docker daemon");
  }
  fs.rmSync(file("exists"), { force: true });
}
