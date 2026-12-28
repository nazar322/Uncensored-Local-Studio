const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createRuntimeLog } = require("../server/runtime-log.cjs");

function setup(t) {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "uls-logging-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  fs.mkdirSync(path.join(app, "config"));
  const lines = [];
  t.mock.method(console, "log", line => lines.push(line));
  t.mock.method(console, "error", line => lines.push(line));
  return { app, dir: path.join(app, "logs"), log: createRuntimeLog(app), lines };
}

test("console is the default and no log directory is created", async t => {
  const { dir, log, lines } = setup(t);
  assert.deepEqual(log.settings(), { api: "console", llama: "console", verbosity: 3, warnings: [] });
  log.api("Request received");
  log.llama("Backend failed", true);
  await log.flush();
  assert.match(lines[0], /Z \[api-server\] Request received/);
  assert.match(lines[1], /Z \[llm-err\] Backend failed/);
  assert.equal(fs.existsSync(dir), false);
});

test("independent, persistent file outputs append in order, rotate and stop writing on switch to console", async t => {
  const { app, dir, log, lines } = setup(t);
  const apiFile = path.join(dir, "api-server.log");
  const llamaFile = path.join(dir, "llama-server.log");
  log.configure({ api: "file", llama: "both", verbosity: 4 });
  for (let i = 0; i < 100; i++) log.api("Row " + i);
  log.llama("Ready");
  await log.flush();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Ready/);
  assert.match(fs.readFileSync(llamaFile, "utf8"), /Ready/);
  assert.deepEqual(fs.readFileSync(apiFile, "utf8").trim().split("\n").map(line => Number(line.split("Row ")[1])),
    Array.from({ length: 100 }, (_, i) => i));
  fs.truncateSync(apiFile, 10 * 1024 * 1024);
  const restored = createRuntimeLog(app);
  assert.equal(restored.verbosity, 4);
  restored.api("Rotated");
  await restored.flush();
  assert.equal(fs.statSync(apiFile + ".1").size, 10 * 1024 * 1024);
  restored.configure({ api: "console", llama: "console", verbosity: 3 });
  restored.api("Only console");
  await restored.flush();
  assert.match(fs.readFileSync(apiFile, "utf8"), /Rotated/);
  assert.doesNotMatch(fs.readFileSync(apiFile, "utf8"), /Only console/);
});

test("write failures fall back to the console, appear in settings and can be retried", async t => {
  const { dir, log, lines } = setup(t);
  const config = { api: "file", llama: "console", verbosity: 3 };
  fs.writeFileSync(dir, "");
  log.configure(config);
  log.api("One");
  await log.flush();
  assert.equal(log.settings().warnings.length, 1);
  log.api("Two");
  assert.match(lines.join("\n"), /One[\s\S]+Two/);
  fs.unlinkSync(dir);
  log.configure(config);
  log.api("Three");
  await log.flush();
  assert.deepEqual(log.settings().warnings, []);
  assert.match(fs.readFileSync(path.join(dir, "api-server.log"), "utf8"), /Three/);
});
