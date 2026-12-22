import { unlink, readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { dismissCookies } from "../cookies.mjs";
import { attachFirstPage, connect } from "../cdp.mjs";
import { MAX_STITCH_HEIGHT_PX } from "../constants.mjs";
import { ensurePrivateDir, ensurePrivateFile, secureWrite } from "../security.mjs";

const PRESETS = {
  small: { format: "jpeg", quality: 30, ext: "jpg" },
  medium: { format: "jpeg", quality: 80, ext: "jpg" },
  full: { format: "png", quality: 0, ext: "png" },
};

// F-063: same shape as recorder.mjs's VALID_NAME_RE (not exported there, so
// replicated here): path separators, traversal, and absolute names are all
// excluded by construction; the resolved-path containment check below is the
// belt-and-braces second layer.
const VALID_OUT_NAME_RE = /^[A-Za-z0-9._-]+$/;

// Width and height from a PNG or JPEG header (the preset formats), or null.
function imageSize(buf) {
  let width = 0,
    height = 0;
  if (buf.length >= 24 && buf.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n") {
    width = buf.readUInt32BE(16);
    height = buf.readUInt32BE(20);
  } else if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    // Walk the JPEG segments to the start-of-frame (SOF) marker.
    let at = 2;
    while (at + 4 <= buf.length && buf[at] === 0xff) {
      const marker = buf[at + 1];
      if (marker === 0xff) {
        at += 1; // fill byte
        continue;
      }
      // Markers without a length: TEM and RSTn.
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const length = buf.readUInt16BE(at + 2);
      if (length < 2) break;
      const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isFrame) {
        if (length >= 7 && at + 9 <= buf.length) {
          height = buf.readUInt16BE(at + 5);
          width = buf.readUInt16BE(at + 7);
        }
        break;
      }
      at += 2 + length;
    }
  }
  return width > 0 && height > 0 ? { width, height } : null;
}

async function captureOne(client, sessionId, params) {
  const result = await client.send("Page.captureScreenshot", params, sessionId);
  return Buffer.from(result.data, "base64");
}

async function scrollAndWait(client, sessionId, y) {
  await client.send(
    "Runtime.evaluate",
    {
      expression: `window.scrollTo(0,${y})`,
    },
    sessionId,
  );
  await new Promise((r) => setTimeout(r, 200));
}

// scrollTo clamps at the bottom of the page, so the position reached can be
// short of the one requested.
async function scrollPosition(client, sessionId, requested, maxY) {
  const { result } = await client.send(
    "Runtime.evaluate",
    { expression: "window.scrollY", returnByValue: true },
    sessionId,
  );
  const y = result?.value;
  return Number.isFinite(y) ? Math.round(y) : Math.min(requested, maxY);
}

async function ffmpegCrop(input, output, filter) {
  await secureWrite(output, "");
  await new Promise((res, reject) => {
    const proc = spawn("ffmpeg", ["-i", input, "-vf", filter, "-frames:v", "1", "-y", output], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    proc.stderr.resume();
    proc.on("close", (code) => {
      if (code === 0) ensurePrivateFile(output).then(res, reject);
      else reject(new Error("crop failed"));
    });
    proc.on("error", reject);
  });
}

async function getStickyHeight(client, sessionId) {
  const { result } = await client.send(
    "Runtime.evaluate",
    {
      expression: `(function(){
      var h=0;
      Array.from(document.querySelectorAll('*')).forEach(function(e){
        var s=getComputedStyle(e);
        if((s.position==='fixed'||s.position==='sticky')&&e.offsetHeight>0&&e.offsetHeight<window.innerHeight)h=Math.max(h,e.offsetHeight)
      });
      return h
    })()`,
      returnByValue: true,
    },
    sessionId,
  );
  return result && result.value ? result.value : 0;
}

function jpegQScale(quality) {
  // Map quality 1-100 to ffmpeg mjpeg -q:v range (2 = best, 31 = worst)
  return Math.max(2, Math.min(31, Math.round(31 - (quality * 29) / 100)));
}

async function ffmpegVstack(inputFiles, outputPath, quality = null) {
  await secureWrite(outputPath, "");
  return new Promise((res, reject) => {
    const args = [];
    for (const f of inputFiles) args.push("-i", f);
    const pads = inputFiles.map((_, i) => `[${i}]`).join("");
    // vstack needs at least two inputs; a single tile is only re-encoded.
    if (inputFiles.length > 1)
      args.push("-filter_complex", `${pads}vstack=inputs=${inputFiles.length}`);
    args.push("-frames:v", "1");
    if (quality !== null) args.push("-q:v", String(jpegQScale(quality)));
    args.push("-y", outputPath);
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("close", (code) => {
      if (code === 0) ensurePrivateFile(outputPath).then(res, reject);
      else reject(new Error(`ffmpeg vstack failed: ${stderr.slice(-200)}`));
    });
    proc.on("error", reject);
  });
}

export async function run({ args, state }) {
  const fullPage = !args.includes("--viewport");
  const stitch = fullPage; // stitch is the default for full-page

  let preset = "medium";
  if (args.includes("--small")) preset = "small";
  if (args.includes("--medium")) preset = "medium";
  if (args.includes("--full")) preset = "full";

  const cfg = PRESETS[preset];

  let quality = cfg.quality;
  const qi = args.indexOf("--quality");
  const qualityExplicit = qi !== -1;
  if (qi !== -1 && args[qi + 1])
    quality = Math.min(100, Math.max(1, parseInt(args[qi + 1], 10) || 80));
  if (qualityExplicit && cfg.format === "png") {
    console.error("Warning: --quality applies to JPEG output only; ignored for lossless PNG");
  }

  const positional = args
    .filter((a) => !a.startsWith("--") && !/^\d+$/.test(a))
    .filter((a) => {
      const idx = args.indexOf(a);
      return args[idx - 1] !== "--quality";
    });
  const outName =
    positional.length > 0
      ? positional[0].endsWith(`.${cfg.ext}`)
        ? positional[0]
        : `${positional[0]}.${cfg.ext}`
      : `screenshot-${Date.now()}.${cfg.ext}`;

  const sDir = state.sessionDir;
  const artifactsDir = join(sDir, "artifacts");

  if (!VALID_OUT_NAME_RE.test(outName) || outName === "." || outName === "..") {
    console.error(
      `Invalid output name: "${outName}". Must match ^[A-Za-z0-9._-]+$ — no path separators, no traversal.`,
    );
    process.exit(1);
  }
  if (!resolve(artifactsDir, outName).startsWith(resolve(artifactsDir) + sep)) {
    console.error(
      `Invalid output name: "${outName}" — resolved path escapes the artifacts directory.`,
    );
    process.exit(1);
  }

  await ensurePrivateDir(artifactsDir);

  const client = await connect(state);

  let sessionId;
  try {
    const attached = await attachFirstPage(client);
    sessionId = attached.sessionId;

    await dismissCookies(client, sessionId);

    if (stitch && fullPage) {
      const stickyHeight = await getStickyHeight(client, sessionId);
      const dims = await client.send(
        "Runtime.evaluate",
        {
          expression: "JSON.stringify({h:document.body.scrollHeight,wh:window.innerHeight})",
          returnByValue: true,
        },
        sessionId,
      );
      const body = JSON.parse(dims.result.value);
      const bodyH = body.h || 4096;
      const winH = body.wh || 875;
      const step = winH - stickyHeight;
      const cappedH = Math.min(bodyH, MAX_STITCH_HEIGHT_PX);
      const totalTiles = cappedH <= winH ? 1 : 1 + Math.ceil((cappedH - winH) / step);
      const MAX_TILES = 60;

      if (totalTiles > MAX_TILES) {
        console.error(
          `Full page too large (${totalTiles} tiles). Re-run with --viewport for a single-viewport capture.`,
        );
        process.exit(1);
      }

      const tmpFiles = [];
      const outPath = join(artifactsDir, outName);
      // Page height already present in the tiles taken so far.
      let covered = 0;
      let tiles = 0;
      try {
        let y = 0;
        while (covered < cappedH) {
          const tileNum = tmpFiles.length + 1;
          process.stderr.write(JSON.stringify({ tile: tileNum, total: totalTiles }) + "\n");
          await scrollAndWait(client, sessionId, y);
          const actualY =
            tileNum === 1
              ? 0
              : await scrollPosition(client, sessionId, y, Math.max(0, bodyH - winH));
          // Drop the sticky header plus whatever the previous tile already
          // showed, and anything below the captured height.
          const top = tileNum === 1 ? 0 : Math.max(stickyHeight, covered - actualY);
          const height = Math.min(winH - top, cappedH - actualY - top);
          if (height <= 0) break;
          const buf = await captureOne(client, sessionId, { format: "png" });
          const tmpPath = join(artifactsDir, `.stitch-${tileNum}.png`);
          await secureWrite(tmpPath, buf);

          const trimBottom = bodyH > winH && top + height < winH;
          if (top > 0 || trimBottom) {
            const cropPath = join(artifactsDir, `.stitch-${tileNum}-crop.png`);
            const filter = trimBottom ? `crop=iw:${height}:0:${top}` : `crop=iw:ih-${top}:0:${top}`;
            await ffmpegCrop(tmpPath, cropPath, filter);
            await unlink(tmpPath);
            tmpFiles.push(cropPath);
          } else {
            tmpFiles.push(tmpPath);
          }
          covered = actualY + top + height;
          tiles = tmpFiles.length;
          y += step;
        }

        await ffmpegVstack(tmpFiles, outPath, cfg.format === "jpeg" ? quality : null);
      } finally {
        for (const f of tmpFiles) {
          try {
            await unlink(f);
          } catch {}
        }
        try {
          for (const f of await readdir(artifactsDir)) {
            if (f.startsWith(".stitch-")) {
              try {
                await unlink(join(artifactsDir, f));
              } catch {}
            }
          }
        } catch {}
      }

      // Read output dimensions; they are left out if they cannot be read.
      let size = null;
      try {
        size = imageSize(await import("fs").then((m) => m.promises.readFile(outPath)));
      } catch {}

      const output = {
        path: outPath,
        bytes: (await import("fs").then((m) => m.promises.stat(outPath))).size,
        format: cfg.ext,
        preset,
        stitched: true,
        tiles,
        ...size,
      };
      // Short of the page either because of the height cap or because the page
      // would not scroll any further.
      if (covered < bodyH) {
        output.truncated = true;
        output.sourceHeight = bodyH;
        output.cappedHeight = covered;
      }
      process.stdout.write(JSON.stringify(output) + "\n");
    } else {
      // ── Single capture (original behavior) ──
      const params = { format: cfg.format, captureBeyondViewport: fullPage };
      if (cfg.format === "jpeg") params.quality = quality;

      const buf = await captureOne(client, sessionId, params);
      const outPath = join(artifactsDir, outName);
      await secureWrite(outPath, buf);

      const output = {
        path: outPath,
        bytes: buf.length,
        format: cfg.ext,
        preset,
        ...imageSize(buf),
      };

      process.stdout.write(JSON.stringify(output) + "\n");
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  } finally {
    try {
      await client.close();
    } catch {}
  }
}
