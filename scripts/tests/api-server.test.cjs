const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { json } = require("node:stream/consumers");
const test = require("node:test");
const { createApiServer, MANAGEMENT } = require("../server/api-server.cjs");
const { createRuntimeLog } = require("../server/runtime-log.cjs");

const host = "127.0.0.1";

async function listen(t, handler) {
  const server = http.createServer(handler).listen(0, host);
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return server;
}

// Connect over loopback while sending the Host header a real client would use.
function getModelsStatus(port, authority, key) {
  return new Promise((resolve, reject) => {
    const headers = { Host: authority };
    if (key) headers.Authorization = `Bearer ${key}`;
    http.get({ host, port, path: "/v1/models", headers }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
}

async function setup(t, handler, studioHost = host) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uls-api-"));
  const file = path.join(dir, "api-server.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "config"));
  const lines = [];
  t.mock.method(console, "log", line => lines.push(line));
  t.mock.method(console, "error", line => lines.push(line));
  const backend = await listen(t, handler);
  const state = { port: backend.address().port, model: "local.gguf", chats: 0 };
  function create() {
    return createApiServer({
      file, studioHost, logging: createRuntimeLog(dir), getBackend: () => state, reservedPorts: () => [10086], maxBodyBytes: 1024,
      trackChat(res) {
        state.chats++;
        res.once("close", () => state.chats--);
      },
    });
  }
  let api = create();
  t.after(() => api.stop());
  const studio = await listen(t, (req, res) => api.manage(req, res, json));
  const url = `http://${host}:${studio.address().port}${MANAGEMENT}`;
  const manage = async (action, data, expected = 200) => {
    const res = await fetch(url + action, {
      method: data ? "POST" : "GET", body: JSON.stringify(data),
      headers: { "X-ULS-API": "1", "Content-Type": "application/json" },
    });
    const body = await res.json();
    assert.equal(res.status, expected, body.error);
    return body;
  };
  const probe = await listen(t);
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = `http://${host}:${port}`;
  return {
    state, file, url, manage, port, base, studio, lines,
    start: () => manage("start", { port, host }),
    restartStudio() { api.stop(); api = create(); },
  };
}

// Simulate the VPS network while keeping the test listeners on loopback.
function remoteDashboard(studio, address) {
  const client = { host: `${address}:1420`, peer: "198.51.100.42" };
  studio.prependListener("request", req => {
    Object.defineProperty(req.socket, "remoteAddress", { value: client.peer, configurable: true });
    req.headers.host = client.host;
    if (req.method === "POST") req.headers.origin = client.origin ?? `http://${client.host}`;
  });
  return client;
}

function simulateBind(t, peer) {
  const network = { peer };
  const listenLocal = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function (number, requested, callback) {
    network.bound = requested;
    this.prependListener("request", req => {
      Object.defineProperty(req.socket, "remoteAddress", { value: network.peer, configurable: true });
    });
    return listenLocal.call(this, number, host, callback);
  });
  return network;
}

test("default studio rejects management from a remote peer even with a loopback Host", async t => {
  const { studio, manage } = await setup(t);
  const client = remoteDashboard(studio, "203.0.113.5");
  await manage("status", undefined, 403);
  client.host = "localhost:1420";
  await manage("keys", { name: "Remote" }, 403);
});

test("wildcard studio manages a keyed API from the dashboard's public IP", async t => {
  const address = "203.0.113.5";
  const { studio, manage, url, port, restartStudio } = await setup(t, (req, res) => res.end('{"data":[]}'), "0.0.0.0");
  const client = remoteDashboard(studio, address);
  const network = simulateBind(t, client.peer);
  const status = await manage("status");
  assert.equal(status.host, "0.0.0.0");
  assert.equal(status.studioHost, status.host);
  assert.equal(status.studioLocal, false);
  assert.equal((await fetch(url + "status")).status, 403);
  assert.match((await manage("start", { port, host: status.host }, 400)).error, /API key/);
  for (const origin of ["http://example.org:1420", `http://${address}:1421`, "null"]) {
    client.origin = origin;
    await manage("keys", { name: "Wrong origin" }, 403);
  }
  delete client.origin;
  client.host = "other.example:1420";
  await manage("status", undefined, 403);
  client.host = `${address}:1420`;
  const { secret, keys } = await manage("keys", { name: "Remote" }, 201);
  assert.equal(keys.length, 1);
  await manage("start", { port, host: "203.0.113.99" }, 400);
  await manage("start", { port, host: status.host });
  assert.equal(network.bound, "0.0.0.0");
  const authority = `${address}:${port}`;
  assert.equal(await getModelsStatus(port, authority), 401);
  assert.equal(await getModelsStatus(port, authority, "uls_invalid"), 401);
  assert.equal(await getModelsStatus(port, authority, secret), 200);
  assert.equal(await getModelsStatus(port, `${address}:80`, secret), 403);
  assert.equal(await getModelsStatus(port, `other.example:${port}`, secret), 403);
  assert.equal((await manage("stop", {})).host, "0.0.0.0");
  restartStudio();
  assert.equal((await manage("status")).running, false);
  await manage("start", { port });
  assert.equal(network.bound, "0.0.0.0");
  assert.equal((await manage("revoke", { id: keys[0].id })).running, false);
});

test("a specific studio IP is the API default and cannot be widened to all interfaces", async t => {
  const address = "203.0.113.5";
  const { studio, manage, port } = await setup(t, (req, res) => res.end('{"data":[]}'), address);
  const client = remoteDashboard(studio, address);
  const network = simulateBind(t, client.peer);
  const { secret } = await manage("keys", { name: "Remote" }, 201);
  await manage("start", { port, host: "0.0.0.0" }, 400);
  await manage("start", { port });
  assert.equal(network.bound, address);
  assert.equal(await getModelsStatus(port, `${address}:${port}`, secret), 200);
  assert.equal(await getModelsStatus(port, `203.0.113.6:${port}`, secret), 403);
  await manage("stop", {});
  await manage("start", { port, host });
  assert.equal(network.bound, host);
  assert.equal((await manage("stop", {})).host, address);
  client.host = "203.0.113.6:1420";
  await manage("status", undefined, 403);
});

test("server starts only on request and keeps model controls off the client port", async t => {
  const { state, url, manage, port, base, start } = await setup(t);
  const status = await manage("status");
  assert.equal(status.host, host);
  assert.equal(status.running, false);
  assert.equal(status.port, 10087);
  assert.equal((await fetch(url + "status")).status, 403);
  const crossOrigin = await fetch(url + "start", {
    method: "POST", headers: { "X-ULS-API": "1", Origin: "https://other.example" },
    body: JSON.stringify({ host, port }),
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.get("access-control-allow-origin"), null);

  for (const invalid of [0, 1023, 65536, 1234.5, "10087"]) {
    await manage("start", { port: invalid, host }, 400);
  }
  await manage("start", { port: 10086, host }, 409);
  await manage("start", { port: state.port, host }, 409);
  await manage("start", { port, host: "0.0.0.0" }, 400);
  t.mock.method(os, "networkInterfaces", () => ({
    Ethernet: [{ address: "192.168.1.5", family: "IPv4" }, { address: "203.0.113.5", family: "IPv4" }],
  }));
  assert.deepEqual((await manage("status")).addresses, [{ name: "Ethernet", address: "192.168.1.5" }]);
  assert.match((await manage("start", { port, host: "192.168.1.5" }, 400)).error, /API key/);
  assert.equal((await start()).running, true);
  await manage("start", { port, host }, 409);
  for (const path of ["/api/llm/stop", MANAGEMENT + "keys", "/props", "/metrics", "/v1/chat/completions"]) {
    assert.equal((await fetch(base + path)).status, 404);
  }
  state.model = null;
  assert.equal((await fetch(base + "/v1/models")).status, 503);
  state.optimizing = true;
  assert.match((await (await fetch(base + "/v1/models")).json()).error.message, /optimization/);
  assert.equal((await manage("stop", {})).running, false);
  await assert.rejects(fetch(base + "/v1/models"));
});

test("model discovery publishes the running slot and preserves a smaller output limit", async t => {
  const meta = { n_ctx: 32768, n_ctx_train: 131072, n_params: 7_000_000_000, ftype: "Q4_K_M" };
  const model = {
    id: "local.gguf", meta, architecture: { input_modalities: ["text", "image"] },
    context_length: 131072, limit: { output: 4096, input: 8192 }, top_provider: { is_moderated: false },
  };
  const { base, start, state } = await setup(t, (req, res) => {
    res.end(JSON.stringify({ object: "list", models: [{ name: model.id }], data: [model] }));
  });
  state.contextLimitsOutput = true;
  await start();
  const result = await (await fetch(base + "/v1/models")).json();
  assert.deepEqual(result, {
    object: "list", models: [{ name: model.id }],
    data: [{
      ...model, context_window: 32768, context_length: 32768, max_model_len: 32768, max_output_tokens: 4096,
      limit: { input: 8192, context: 32768, output: 4096 },
      top_provider: { is_moderated: false, context_length: 32768, max_completion_tokens: 4096 },
    }],
  });
});

test("model limits follow reloads and never use the training window or another model's slot", async t => {
  const { base, start, state } = await setup(t, (req, res) => {
    res.end(JSON.stringify({ data: [
      { id: state.model, meta: { n_ctx_train: 131072 } },
      { id: "other.gguf", meta: { n_ctx_train: 262144 } },
    ] }));
  });
  const list = async () => (await (await fetch(base + "/v1/models")).json()).data;
  state.contextLimitsOutput = true;
  state.actualContext = 32768;
  await start();
  const [active, other] = await list();
  assert.equal(active.meta.n_ctx, 32768);
  assert.equal(active.context_window, 32768);
  assert.equal(active.max_output_tokens, 32768);
  assert.deepEqual(other, { id: "other.gguf", meta: { n_ctx_train: 262144 } });

  state.actualContext = 8192;
  state.contextLimitsOutput = false;
  const [reloaded] = await list();
  assert.equal(reloaded.context_window, 8192);
  assert.equal(reloaded.max_output_tokens, undefined);
  state.actualContext = 0;
  assert.deepEqual((await list())[0], { id: state.model, meta: { n_ctx_train: 131072 } });
});

test("model discovery preserves upstream HTTP errors", async t => {
  const { base, start } = await setup(t, (req, res) => {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("Loading");
  });
  await start();
  const response = await fetch(base + "/v1/models");
  assert.equal(response.status, 503);
  assert.equal(await response.text(), "Loading");
});

test("proxy follows the loaded model and forwards SSE as tokens arrive", { timeout: 10000 }, async t => {
  let stream;
  let received;
  const { base, start, state } = await setup(t, async (req, res) => {
    received = { path: req.url, key: req.headers.authorization, body: await json(req) };
    res.writeHead(200, { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" });
    stream = res;
    res.write("data: first\n\n");
  });
  await start();
  const body = { stream: true, messages: [{ role: "user", content: "Привіт" }] };
  const response = await fetch(base + "/v1/chat/completions", {
    method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json; charset=UTF-8", Authorization: "Bearer local" },
  });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(received, { path: "/v1/chat/completions", key: undefined, body });
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
  assert.equal(state.chats, 1);
  stream.end("data: [DONE]\n\n");
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: [DONE]\n\n");
  assert.equal((await reader.read()).done, true);
  assert.equal(state.chats, 0);

  const next = await listen(t, (req, res) => {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Context exceeded" } }));
  });
  state.port = next.address().port;
  const send = (value, type) => fetch(base + "/v1/completions", {
    method: "POST", body: value, headers: { "Content-Type": type },
  });
  assert.equal((await send("{}", "text/plain")).status, 415);
  assert.equal((await send("x".repeat(1025), "application/json")).status, 413);
  const error = await send("{}", "application/json");
  assert.equal(error.status, 400);
  assert.equal((await error.json()).error.message, "Context exceeded");
});

test("named keys are shown once, persist as digests and can be revoked independently", async t => {
  const { start, file, base, manage, restartStudio, port } = await setup(t, (req, res) => {
    res.end(JSON.stringify({ data: [{ id: "local.gguf" }] }));
  });
  const list = secret => fetch(base + "/v1/models", { headers: secret ? { Authorization: `Bearer ${secret}` } : {} });
  await start();
  assert.equal((await list()).status, 200);
  await manage("keys", { name: " " }, 400);
  const a = await manage("keys", { name: "Editor" }, 201);
  const b = await manage("keys", { name: "Phone" }, 201);
  assert.notEqual(a.secret, b.secret);
  assert.ok(!fs.readFileSync(file, "utf8").includes(a.secret));
  const status = await manage("status");
  assert.equal(status.secret, undefined);
  assert.deepEqual(Object.keys(status.keys[0]).sort(), ["id", "name", "suffix"]);
  assert.equal((await list()).status, 401);
  assert.equal((await list("uls_invalid")).status, 401);
  assert.equal((await list(a.secret)).status, 200);
  await manage("revoke", { id: a.keys[0].id });
  assert.equal((await list(a.secret)).status, 401);
  assert.equal((await list(b.secret)).status, 200);
  restartStudio();
  assert.equal((await manage("status")).port, port);
  assert.equal((await manage("status")).running, false);
  await start();
  assert.equal((await list()).status, 401);
  assert.equal((await list(b.secret)).status, 200);
  const last = await manage("revoke", { id: b.keys[1].id });
  assert.equal(last.running, false);
  await assert.rejects(list());
});

test("local API accepts host.docker.internal only on its own port with a valid key", async t => {
  const { start, manage, port } = await setup(t, (req, res) => res.end('{"data":[]}'));
  const docker = `host.docker.internal:${port}`;
  await start();
  assert.equal(await getModelsStatus(port, `localhost:${port}`), 200);
  assert.equal(await getModelsStatus(port, docker), 401);

  const { secret } = await manage("keys", { name: "Docker" }, 201);
  assert.equal(await getModelsStatus(port, docker), 401);
  assert.equal(await getModelsStatus(port, docker, "uls_invalid"), 401);
  assert.equal(await getModelsStatus(port, docker, secret), 200);
  assert.equal(await getModelsStatus(port, `HOST.DOCKER.INTERNAL:${port}`, secret), 200);
  assert.equal(await getModelsStatus(port, "host.docker.internal:80", secret), 403);
  assert.equal(await getModelsStatus(port, `host.docker.internal.example:${port}`, secret), 403);
});

test("LAN mode binds the selected address and requires both a private peer and a valid key", async t => {
  const { manage, port } = await setup(t, (req, res) => res.end('{"data":[]}'));
  const address = "192.168.1.5";
  t.mock.method(os, "networkInterfaces", () => ({
    Ethernet: [{ address, family: "IPv4" }],
  }));
  const { secret } = await manage("keys", { name: "Tablet" }, 201);

  const network = simulateBind(t, "192.168.1.9");
  const get = key => getModelsStatus(port, `${address}:${port}`, key);
  await manage("start", { port, host: address });
  assert.equal(network.bound, address);
  assert.equal(await get(), 401);
  assert.equal(await get(secret), 200);
  assert.equal(await getModelsStatus(port, `host.docker.internal:${port}`, secret), 403);
  network.peer = "203.0.113.7";
  assert.equal(await get(secret), 403);
  assert.equal((await manage("stop", {})).host, host);
});

test("stopping the API during a reply disconnects the upstream stream", { timeout: 5000 }, async t => {
  let closed;
  const { start, manage, state, base } = await setup(t, (req, res) => {
    closed = once(res, "close");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: partial\n\n");
  });
  await start();
  const reply = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: '{"stream":true}',
  });
  const reader = reply.body.getReader();
  assert.equal((await reader.read()).done, false);
  const aborted = assert.rejects(reader.read());
  await manage("stop", {});
  await Promise.all([closed, aborted]);
  assert.equal(state.chats, 0);
});

test("authenticated management reports real queue metrics and only safe slot counters", async t => {
  let reads = 0;
  const { url, start, manage, base, restartStudio } = await setup(t, (req, res) => {
    reads++;
    if (req.url === "/metrics") res.end("# HELP ...\nllamacpp:requests_processing 1\nllamacpp:requests_deferred 3\nllamacpp:prompt_tokens_seconds 4.51e2\nllamacpp:predicted_tokens_seconds 0\n");
    else if (req.url === "/slots") res.end(JSON.stringify([{
      id: 0, is_processing: true, n_ctx: 4096, id_task: 5, n_prompt_tokens_processed: 122,
      n_prompt_tokens_cache: 4, next_token: [{ n_decoded: 18 }], params: { prompt: "secret text" },
    }]));
    else res.end("{}");
  });
  assert.equal((await fetch(url + "monitor")).status, 403);
  assert.equal((await fetch(url + "report")).status, 403);
  assert.equal(reads, 0);
  const [a, b] = await Promise.all([manage("monitor"), manage("monitor")]);
  assert.equal(reads, 2);
  assert.deepEqual(a.queue, b.queue);
  assert.equal(a.queue.queued, 3);
  assert.equal(a.queue.processing, 1);
  assert.equal(a.queue.promptRate, 451);
  assert.equal(a.queue.outputRate, 0);
  assert.deepEqual(a.queue.slots, [{ id: 0, busy: true, context: 4096, task: 5, processed: 122, cached: 4, decoded: 18 }]);
  assert.equal((await manage("status")).logging.api, "console");
  await manage("logging", { api: "../oops", llama: "console", verbosity: 1 }, 400);
  await manage("logging", { api: "console", llama: "both", verbosity: 6 }, 400);
  await manage("logging", { api: "console", llama: "both", verbosity: 2 });
  restartStudio();
  assert.equal((await manage("status")).logging.llama, "both");
  await start();
  assert.equal((await fetch(base + MANAGEMENT + "monitor")).status, 404);
  assert.equal((await fetch(base + MANAGEMENT + "report")).status, 404);
  assert.equal((await fetch(base + "/slots")).status, 404);
  assert.equal((await fetch(base + "/metrics")).status, 404);
});

test("missing backend data is unknown and model unload clears queue state", async t => {
  const { manage, state } = await setup(t, (req, res) => {
    res.writeHead(503);
    res.end("loading");
  });
  const { queue } = await manage("monitor");
  assert.equal(queue.processing, null);
  assert.equal(queue.queued, null);
  assert.equal(queue.slots, null);
  state.model = null;
  assert.equal((await manage("monitor")).queue, null);
});

test("logs distinguish headers, first streamed output and late errors without leaking keys or input", { timeout: 8000 }, async t => {
  let stream;
  const { manage, start, base, lines } = await setup(t, (req, res) => {
    if (req.url === "/metrics") return res.end("llamacpp:requests_deferred 2\n");
    if (req.url === "/slots") return res.end("[]");
    stream = res;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.flushHeaders();
  });
  const { secret } = await manage("keys", { name: "privateName" }, 201);
  await start();
  const res = await fetch(base + "/v1/chat/completions?api_key=privateQuery", {
    method: "POST", headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json" },
    body: '{"messages":[{"role":"user","content":"privateInput"}]}',
  });
  const reader = res.body.getReader();
  const pref = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n: ping\n\ndata: {"prompt_progress":{"processed":1}}\n\n';
  stream.write(pref);
  await reader.read();
  const active = (await manage("monitor")).active[0];
  assert.equal(active.status, 200);
  assert.equal(active.firstTokenMs, null);
  assert.equal(active.peakQueue, 2);
  stream.write('data: {"choices":[{"del');
  await reader.read();
  stream.write('ta":{"reasoning_content":"privateReply"}}]}\n\n');
  await reader.read();
  stream.end('data: {"error":{"message":"out of memory privateInput"}}\n\n');
  while (!(await reader.read()).done) {}
  const snapshot = await manage("monitor");
  const row = snapshot.recent[0];
  assert.equal(snapshot.inFlight, 0);
  assert.equal(row.phase, "Failed");
  assert.match(row.error, /Out of memory/);
  assert(row.firstTokenMs != null && row.firstTokenMs >= row.headersMs && row.durationMs >= row.firstTokenMs);
  assert.equal(lines.filter(line => line.includes("durationMs=")).length, 1);
  assert.match(lines.join("\n"), /POST \/v1\/chat\/completions .*headersMs=.*firstTokenMs=.*durationMs=/);
  const output = lines.join("\n") + JSON.stringify(snapshot) + JSON.stringify(await manage("report"));
  assert(!output.includes(secret));
  assert.doesNotMatch(output, /private|Authorization|api_key/);
});

test("request history covers validation, model errors, JSON timings and client cancellation before headers", { timeout: 8000 }, async t => {
  const waiting = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const { manage, start, base, lines } = await setup(t, (req, res) => {
    if (req.url === "/metrics") return res.end("");
    if (req.url === "/slots") return res.end("[]");
    if (req.url === "/v1/models") {
      res.once("close", closed.resolve);
      waiting.resolve();
      return;
    }
    if (req.url === "/v1/completions") {
      res.writeHead(400);
      return res.end('{"error":{"type":"exceed_context_size_error","n_prompt_tokens":8200,"n_ctx":8192}}');
    }
    res.end('{"choices":[{"text":"private data"}],"usage":{"prompt_tokens":123,"completion_tokens":12},"timings":{"prompt_ms":98,"predicted_ms":400,"predicted_per_second":30}}');
  });
  await start();
  const controller = new AbortController();
  const result = fetch(base + "/v1/models", { signal: controller.signal }).catch(err => err.name);
  await waiting.promise;
  assert.equal((await manage("monitor")).active[0].phase, "Awaiting headers");
  controller.abort();
  assert.equal(await result, "AbortError");
  await closed.promise;
  for (const path of ["/v1/chat/completions", "/v1/completions"]) {
    const response = await fetch(base + path, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
    await response.text();
  }
  const { secret } = await manage("keys", { name: "safe" }, 201);
  assert.equal((await fetch(base + "/v1/models")).status, 401);
  assert.equal((await fetch(base + "/v1/" + secret)).status, 404);
  const { recent, inFlight } = await manage("monitor");
  assert.equal(inFlight, 0);
  assert.deepEqual(recent.map(r => r.status), [404, 401, 400, 200, null]);
  assert.match(recent[2].error, /8200 input, 8192 context/);
  assert.equal(recent[3].firstTokenMs, null);
  assert.equal(recent[3].outputTokens, 12);
  assert.equal(recent[3].generationMs, 400);
  assert.match(recent[4].error, /Client disconnected.*headers/);
  assert(!lines.join("").includes(secret));
  assert.doesNotMatch(lines.join(""), /private data/);
});

test("a stalled request logs slot progress before the client times out, even without a dashboard", { timeout: 8500 }, async t => {
  const { manage, base, start, lines } = await setup(t, (req, res) => {
    if (req.url === "/metrics") return res.end("llamacpp:requests_deferred 1\nllamacpp:requests_processing 1\n");
    if (req.url === "/slots") return res.end(JSON.stringify([{
      id: 0, id_task: 26, n_prompt_tokens_processed: 1528, next_token: [{ n_decoded: 0 }], is_processing: true,
    }]));
    // Withhold response headers until the caller cancels.
    req.resume();
  });
  await start();
  const controller = new AbortController();
  const reply = fetch(base + "/v1/chat/completions", {
    signal: controller.signal, method: "POST", body: "{}", headers: { "Content-Type": "application/json" },
  }).catch(e => e.name);
  for (let i = 0; i < 55 && !lines.some(line => line.includes("processing=1")); i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  controller.abort();
  assert.equal(await reply, "AbortError");
  assert.match(lines.join("\n"), /processing=1 queued=1 slot0\(task=26,prompt=1528,generated=0\).*#1 Awaiting headers/);
  for (let i = 0; i < 10 && !lines.some(line => line.includes("durationMs=")); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  const { recent, samples } = await manage("report");
  assert.equal(samples[0].queue.queued, 1);
  assert.equal(samples[0].queue.slots[0].processed, 1528);
  assert.equal(samples[0].waiting[0].id, recent[0].id);
  assert.equal((await manage("monitor")).samples, undefined);
  assert.equal(recent[0].peakQueueBeforeHeaders, 1);
  assert.equal(recent[0].headersMs, null);
  assert.equal(recent[0].firstTokenMs, null);
  assert.equal(recent[0].error, "Client disconnected before headers");
});

test("unreadable model lists and upstream resets show as distinct 502 failures", async t => {
  const { start, base, manage } = await setup(t, (req, res) => {
    if (req.url === "/v1/models") return res.end("invalid upstream response");
    if (req.url === "/v1/completions") return res.destroy();
    res.end("[]");
  });
  await start();
  assert.equal((await fetch(base + "/v1/models")).status, 502);
  assert.equal((await fetch(base + "/v1/completions", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  })).status, 502);
  const { recent } = await manage("monitor");
  assert.match(recent[0].error, /ECONNRESET/);
  assert.match(recent[1].error, /Invalid JSON/);
  assert.deepEqual(recent.map(r => r.status), [502, 502]);
});
