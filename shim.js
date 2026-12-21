const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");

// Shared object storage is REQUIRED for running more than one shim replica:
// local /tmp is per-container, so another replica returns 404 for a job/output
// written by this instance. Completed outputs and status.json are mirrored to
// provider-agnostic S3-compatible storage (B2, R2, AWS S3, or any custom
// endpoint) via storage.js; any replica can poll status and stream the output.
const { createStorageRouter } = require("./storage");
const storage = createStorageRouter(process.env);
if (storage.enabled) {
  console.log(`HyperFrames shared object storage enabled: ${storage.describe()}`);
} else {
  console.warn("HyperFrames shared object storage is NOT configured; running this instance alone is required");
}

const PORT = 8082;
// Only the live child process handles are kept in memory. Job STATE lives on
// disk under /tmp/hf-<id>, so any shim instance can answer /render/:id and
// serve the finished file (the previous in-memory Map broke with >1 instance).
const processes = new Map();

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function jobDir(id) {
  return path.join(os.tmpdir(), `hf-${id}`);
}
function statusFile(id) {
  return path.join(jobDir(id), "status.json");
}
function objectKey(id, name) {
  const dir = String(id).replace(/[^A-Za-z0-9._-]/g, "_");
  return `${dir}/${name}`;
}

async function writeStatus(id, status, error, extra = {}) {
  let previous = {};
  try {
    previous = JSON.parse(fs.readFileSync(statusFile(id), "utf8"));
  } catch (e) {}
  if (storage.enabled) {
    try {
      const stored = await storage.readJson(objectKey(id, "status.json"));
      if (stored) previous = { ...stored, ...previous };
    } catch (e) {
      // storage.js already logged the provider failure
    }
  }
  const payload = {
    ...previous,
    status,
    error: error || null,
    updatedAt: new Date().toISOString(),
    ...extra,
  };
  try {
    fs.writeFileSync(statusFile(id), JSON.stringify(payload));
  } catch (e) {}
  if (storage.enabled) {
    try {
      await storage.put(
        objectKey(id, "status.json"),
        Buffer.from(JSON.stringify(payload)),
        "application/json"
      );
    } catch (e) {
      console.warn(`shared storage status upload failed for ${id}: ${e}`);
    }
  }
  return payload;
}

// Run a HyperFrames CLI command without blocking the Node event loop.
// The old synchronous helper froze /health for 15-120s, causing Render to mark
// the replica unhealthy, kill it mid-render, and emit server-failure alerts.
function runCli(args, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn("npx", ["hyperframes", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const output = `${stdout}${stderr}`.trim();
      let jsonValue = null;
      try { jsonValue = JSON.parse(stdout || "null"); } catch (e) {}
      resolve({ ok: status === 0, status, output, stdout, stderr, json: jsonValue });
    };
    child.stdout.on("data", (d) => {
      if (stdout.length < 16 * 1024 * 1024) stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 16 * 1024 * 1024) stderr += d.toString();
    });
    child.on("error", (err) => { stderr += String(err); finish(-1); });
    child.on("close", (code) => finish(code));
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch (e) {}
      finish(-1);
    }, timeoutMs);
  });
}

function readJsonIfExists(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

function listCaptureFiles(dir) {
  const found = [];
  // Capture writes assets/ and screenshots/ in filesystem order. Walking
  // assets first used to exhaust the 24-file cap before any real page
  // screenshot was reached, so the agent only saw icons and a contact sheet.
  // Prioritise individual screenshots, then the contact sheet, then real
  // assets, and only then the tiny inline SVGs.
  const rank = (rel) => {
    if (rel === "screenshots" || rel.startsWith("screenshots/")) {
      return rel.includes("contact-sheet") ? 1 : 0;
    }
    if (rel === "assets" || rel.startsWith("assets/")) {
      return rel.includes("/svgs") ? 4 : 2;
    }
    return 3;
  };
  const DATA_LIMIT = 8;
  function walk(current, prefix) {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    entries.sort((a, b) => {
      const ap = prefix ? `${prefix}/${a.name}` : a.name;
      const bp = prefix ? `${prefix}/${b.name}` : b.name;
      return rank(ap) - rank(bp) || ap.localeCompare(bp);
    });
    for (const entry of entries) {
      if (found.length >= 24) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (/\.(png|jpe?g|webp|svg|gif)$/i.test(entry.name)) {
        const size = fs.statSync(full).size;
        found.push({
          name: rel,
          // The render client uploads the first 8 entries. Put base64 data on
          // exactly those (screenshots sort first) so the response stays small
          // and the agent gets the real hero/product images.
          data:
            found.length < DATA_LIMIT && size <= 3_000_000
              ? fs.readFileSync(full).toString("base64")
              : "",
          bytes: size,
        });
      }
    }
  }
  if (fs.existsSync(dir)) walk(dir, "");
  return found;
}

async function readStatus(id) {
  if (storage.enabled) {
    try {
      const stored = await storage.readJson(objectKey(id, "status.json"));
      if (stored) return stored;
    } catch (e) {
      // storage.js already logged the provider failure
    }
  }
  try {
    return JSON.parse(fs.readFileSync(statusFile(id), "utf8"));
  } catch (e) {
    return null;
  }
}

function safeName(name) {
  const base = path.basename(String(name || "media"));
  return base.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "media";
}

async function startRender(html, resolution, media) {
  const id = crypto.randomUUID();
  const dir = jobDir(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), html, "utf8");

  // Write the submitted media bundle into the render project so the HTML can
  // use relative src="media/<name>" paths the local browser can always load.
  if (Array.isArray(media) && media.length) {
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    for (const item of media.slice(0, 12)) {
      const name = safeName(item && item.name);
      const data = item && typeof item.data === "string" ? item.data : "";
      if (!name || !data) continue;
      try {
        fs.writeFileSync(path.join(dir, "assets", name), Buffer.from(data, "base64"));
      } catch (e) {
        // Ignore a single bad asset; the render can still proceed.
      }
    }
  }

  const outFile = path.join(dir, "output.mp4");

  // HyperFrames skill contract: `check --json` reports violations with Fix
  // lines. Fail BEFORE spending a render on a composition the framework will
  // not animate correctly.
  const check = await runCli(["check", "--json"], dir, 90000);
  const checkOutput = check.output;
  let hasErrors = false;
  let findings = checkOutput;
  try {
    const report = check.json || JSON.parse(check.stdout || "{}");
    findings = report;
    const issues = report.errors || report.issues || report.findings || report.violations;
    hasErrors = Array.isArray(issues)
      ? issues.some((issue) => issue && (issue.severity === "error" || issue.level === "error"))
      : check.status !== 0;
  } catch (e) {
    hasErrors = check.status !== 0 && checkOutput.length > 0;
  }
  // Keep the FULL check envelope (errors, warnings, Fix lines) for the agent.
  if (hasErrors) {
    await writeStatus(
      id,
      "failed",
      `HyperFrames check failed: ${checkOutput.slice(0, 8000)}`,
      { check: findings }
    );
    return id;
  }
  await writeStatus(id, "pending", null, { check: findings });

  await writeStatus(id, "running", null);
  const args = ["render", "--output", outFile];
  if (resolution && ["portrait", "landscape", "square"].includes(String(resolution).toLowerCase())) {
    args.push("--resolution", String(resolution).toLowerCase());
  }
  const proc = spawn("hyperframes", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stdout.on("data", () => {});
  proc.stderr.on("data", (d) => { stderr += d.toString(); });

  const timer = setTimeout(async () => {
    try { proc.kill("SIGKILL"); } catch (e) {}
    await writeStatus(id, "failed", "render timed out after 10 minutes");
    processes.delete(id);
  }, 600000);
  processes.set(id, { proc, timer });

  proc.on("close", async (code) => {
    const entry = processes.get(id);
    if (entry && entry.timer) clearTimeout(entry.timer);
    processes.delete(id);
    if (code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
      try {
        if (storage.enabled) {
          await storage.put(objectKey(id, "output.mp4"), await fs.promises.readFile(outFile), "video/mp4");
        }
        // Visual review gate: annotated frame sheet + midpoint samples. The
        // agent inspects these before publishing; a passing check is not enough.
        const review = await runCli(["snapshot", "--at", "1,3,6,10", "--json"], dir, 120000);
        const reviewFiles = listCaptureFiles(path.join(dir, ".hyperframes"));
        await writeStatus(id, "done", null, {
          review: { output: review.output.slice(0, 4000), files: reviewFiles },
          storage: storage.enabled ? storage.providerNames.join(",") : "local",
        });
      } catch (e) {
        await writeStatus(id, "failed", `output upload/status failed: ${e}`);
      }
    } else {
      await writeStatus(id, "failed", stderr.trim().slice(-2000) || `hyperframes exited with code ${code}`);
    }
  });
  proc.on("error", async (e) => {
    await writeStatus(id, "failed", String(e));
    processes.delete(id);
  });

  return id;
}

// Motionmaxxing G5 page-chrome lint (DOM/geometry audit in headless Chromium).
// Runs through the same Chromium shipped for HyperFrames; returns the structured
// report so the Rust render gate can reject AI-slop slide-deck layouts.
function runMotionLint(html) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const dir = jobDir(`lint-${id}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), html, "utf8");
    const script = path.join(__dirname, "tools", "motionmaxxing", "lint.mjs");
    const env = {
      ...process.env,
      CHROME_PATH:
        process.env.CHROME_PATH ||
        process.env.HYPERFRAMES_CHROME_PATH ||
        "/usr/bin/chromium",
    };
    const proc = spawn(process.execPath, [script, "index.html", "--json"], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (code, extraError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let report = null;
      try {
        report = JSON.parse(stdout.trim());
      } catch (e) {}
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {}
      resolve({
        ok: code === 0 && report && report.gate === "PASS",
        exit_code: code,
        gate: report ? report.gate : "ERROR",
        report,
        stdout: stdout.slice(-8000),
        stderr: (stderr + (extraError ? `\n${extraError}` : "")).slice(-4000),
      });
    };
    proc.stdout.on("data", (d) => {
      stdout += d.toString();
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 500_000) stderr = stderr.slice(-250_000);
    });
    proc.on("error", (e) => finish(null, e.message));
    proc.on("close", (code) => finish(code));
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch (e) {}
      finish(null, "Motionmaxxing lint timed out after 180s");
    }, 180000);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/health") {
    return json(res, 200, { status: "ok" });
  }

  // Local registry search. Nothing is sent; the agent must use a named block
  // from these results instead of hand-authoring a known effect.
  if (req.method === "POST" && pathname === "/catalog") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const args = ["catalog", "--json"];
      if (body.query) args.push("--query", String(body.query).slice(0, 400));
      if (["block", "component"].includes(body.type)) args.push("--type", body.type);
      if (body.tag) args.push("--tag", String(body.tag).slice(0, 80));
      const dir = path.join(os.tmpdir(), `hf-catalog-${crypto.randomUUID()}`);
      fs.mkdirSync(dir, { recursive: true });
      const result = await runCli(args, dir, 90000);
      return json(res, result.ok ? 200 : 502, {
        ok: result.ok,
        query: body.query || null,
        result: result.json,
        output: result.output.slice(0, 12000),
      });
    } catch (e) {
      return json(res, 400, { error: String(e) });
    }
  }

  // Install a named registry item in a transient project and hand its files
  // back to the caller. The agent pastes/adapts the snippet; no template here.
  if (req.method === "POST" && pathname === "/add") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const name = String(body.name || "").trim();
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) {
        return json(res, 400, { error: "invalid registry item name" });
      }
      const dir = path.join(os.tmpdir(), `hf-add-${crypto.randomUUID()}`);
      fs.mkdirSync(dir, { recursive: true });
      const result = await runCli(["add", name, "--json", "--no-clipboard"], dir, 120000);
      const files = [];
      function walk(current, prefix) {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          if (files.length >= 12) return;
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) walk(full, rel);
          else if (/\.(html|css|js|json)$/i.test(entry.name)) {
            files.push({
              name: rel,
              text: fs.readFileSync(full, "utf8").slice(0, 12000),
            });
          }
        }
      }
      walk(dir, "");
      return json(res, result.ok ? 200 : 502, {
        ok: result.ok,
        name,
        result: result.json,
        output: result.output.slice(0, 6000),
        files,
      });
    } catch (e) {
      return json(res, 400, { error: String(e) });
    }
  }

  // Real site capture: transient headless crawl; files go back to the caller
  // which uploads them to the cloud bucket. Nothing persists on this server.
  if (req.method === "POST" && pathname === "/capture") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const url = String(body.url || "").trim();
      if (!/^https?:\/\//i.test(url)) {
        return json(res, 400, { error: "a http(s) url is required" });
      }
      const dir = path.join(os.tmpdir(), `hf-capture-${crypto.randomUUID()}`);
      fs.mkdirSync(dir, { recursive: true });
      const result = await runCli(
        ["capture", url, "-o", path.join(dir, "capture"), "--json", "--skip-vision"],
        dir,
        180000
      );
      const files = listCaptureFiles(path.join(dir, "capture"));
      // Compact brand tokens for the generation agent. colors/cssVariables are
      // written by the capture CLI to extracted/tokens.json; fonts already
      // come back in result.fontsDetailed.
      const tokens = readJsonIfExists(
        path.join(dir, "capture", "extracted", "tokens.json")
      );
      const brand = tokens
        ? {
            title: tokens.title || "",
            description: tokens.description || "",
            colors: Array.isArray(tokens.colors) ? tokens.colors.slice(0, 20) : [],
            cssVariables: tokens.cssVariables || {},
            fonts: Array.isArray(tokens.fonts) ? tokens.fonts.slice(0, 20) : [],
          }
        : null;
      return json(res, result.ok ? 200 : 502, {
        ok: result.ok,
        url,
        result: result.json,
        output: result.output.slice(0, 8000),
        files,
        brand,
      });
    } catch (e) {
      return json(res, 400, { error: String(e) });
    }
  }

  // Motionmaxxing G5 page-chrome lint for the Rust pre-render design gate.
  if (req.method === "POST" && pathname === "/lint") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const html = body.html;
      if (typeof html !== "string" || !html.trim()) {
        return json(res, 400, { error: "html is required" });
      }
      const lint = await runMotionLint(html);
      return json(res, 200, { ok: true, lint });
    } catch (e) {
      return json(res, 400, { error: String(e) });
    }
  }

  if (req.method === "POST" && pathname === "/render") {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const html = body.html;
      if (typeof html !== "string" || !html.trim()) {
        return json(res, 400, { error: "html is required" });
      }
      const id = await startRender(html, body.resolution, body.media);
      return json(res, 200, { job_id: id });
    } catch (e) {
      return json(res, 400, { error: String(e) });
    }
  }

  const m = pathname.match(/^\/render\/([^/]+)(?:\/file)?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const isFile = pathname.endsWith("/file");
    const state = await readStatus(id);
    if (!state) return json(res, 404, { error: "unknown job" });

    if (isFile) {
      if (state.status !== "done") {
        return json(res, 409, { error: "render not ready" });
      }
      const outFile = path.join(jobDir(id), "output.mp4");
      if (fs.existsSync(outFile)) {
        const stat = fs.statSync(outFile);
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": stat.size });
        fs.createReadStream(outFile).pipe(res);
        return;
      }
      if (storage.enabled) {
        try {
          const obj = await storage.getObject(objectKey(id, "output.mp4"));
          if (obj) {
            const headers = { "Content-Type": "video/mp4" };
            if (obj.contentLength) headers["Content-Length"] = String(obj.contentLength);
            res.writeHead(200, headers);
            obj.body.pipe(res);
            return;
          }
        } catch (e) {
          console.warn(`shared storage output fetch failed for ${id}: ${e}`);
          return json(res, 502, { error: "render output storage fetch failed" });
        }
      }
      return json(res, 404, { error: "render output not found" });
    }

    return json(res, 200, state);
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`HyperFrames shim listening on ${PORT}`);
});
