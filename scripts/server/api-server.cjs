const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const { isIP } = require("node:net");
const os = require("node:os");
const { createMonitor } = require("./llm-monitor.cjs");
const { createRequestTracker } = require("./api-requests.cjs");

const LOCAL = "127.0.0.1";
const DEFAULT_PORT = 10087;
const MAX_MODEL_LIST_BYTES = 4 * 1024 * 1024;
const MANAGEMENT = "/api/llm/server/";
const routes = new Map([
  ["GET /v1/models", "/v1/models"],
  ["POST /v1/chat/completions", "/v1/chat/completions"],
  ["POST /v1/completions", "/v1/completions"],
]);

function privateIPv4(address) {
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address);
}

function loopback(address) {
  return [LOCAL, "localhost", "::1", "::ffff:127.0.0.1"].includes(address);
}

function requestHost(authority, port) {
  const parts = /^(?:\[([a-f\d:.]+)\]|([\w.-]+))(?::(\d+))?$/i.exec(authority || "");
  if (!parts || (port && parts[3] !== String(port))) return null;
  return (parts[1] || parts[2]).toLowerCase();
}

// A wildcard is a listen address. Clients send the actual IP in Host.
// Do not accept arbitrary DNS names on an unauthenticated studio.
function matchesStudioHost(address, studioHost) {
  if (studioHost === "0.0.0.0" || studioHost === "::") {
    return address === "localhost" || isIP(address) !== 0;
  }
  return address === studioHost.toLowerCase();
}

function canManage(req, studioHost) {
  const { host, origin } = req.headers;
  const address = requestHost(host);
  if (!address || req.headers["x-uls-api"] !== "1") return false;
  if (loopback(address)) {
    // The local Vite proxy uses different loopback ports for the UI and backend.
    return loopback(req.socket.remoteAddress) &&
      (!origin || /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin));
  }
  return !loopback(studioHost) && matchesStudioHost(address, studioHost) &&
    (!origin || origin === `http://${host}` || origin === `https://${host}`);
}

function lanAddresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, entries]) =>
    (entries || []).filter(i => !i.internal && i.family === "IPv4" && privateIPv4(i.address))
      .map(i => ({ name, address: i.address })));
}

function reply(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function tokenCount(...values) {
  // Clients store token counts as signed 32-bit integers. Ignore unset and unlimited sentinels.
  return values.find(n => Number.isInteger(n) && n > 0 && n <= 0x7fffffff);
}

function metadataObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function addModelLimits(entry, backend) {
  if (typeof entry?.id !== "string" || !entry.id) return;
  const active = entry.id === backend.model;
  // n_ctx belongs to the running slot. Older builds report it only in /props.
  // n_ctx_train and the requested launch size can both exceed that slot.
  const slot = tokenCount(entry.meta?.n_ctx, active && backend.actualContext);
  const context = slot ?? tokenCount(
    entry.context_window, entry.context_length, entry.max_model_len,
    entry.limit?.context, entry.top_provider?.context_length,
  );
  let output = tokenCount(
    entry.max_output_tokens, entry.limit?.output, entry.top_provider?.max_completion_tokens,
    entry.max_completion_tokens, entry.meta?.max_output_tokens, entry.meta?.max_completion_tokens,
  );
  // Without context shifting, prompt and reply share a single window. A
  // request's max_tokens and the studio chat defaults are not model limits.
  if (active && backend.contextLimitsOutput && context) {
    output = Math.min(output ?? context, context);
  }
  if (!context && !output) return;

  // Keep the original llama.cpp metadata and provider-specific fields intact.
  const limit = metadataObject(entry.limit);
  const provider = metadataObject(entry.top_provider);
  if (context) {
    entry.context_window = context;
    entry.context_length = context;
    entry.max_model_len = context;
    limit.context = context;
    provider.context_length = context;
    if (slot) {
      entry.meta = metadataObject(entry.meta);
      entry.meta.n_ctx = slot;
    }
  }
  if (output) {
    entry.max_output_tokens = output;
    limit.output = output;
    provider.max_completion_tokens = output;
  }
  entry.limit = limit;
  entry.top_provider = provider;
}

async function readModelList(response, backend) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_MODEL_LIST_BYTES) throw new Error("Model list is too large.");
    chunks.push(chunk);
  }
  const list = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (Array.isArray(list?.data)) {
    for (const entry of list.data) addModelLimits(entry, backend);
  }
  return list;
}

function digest(secret) {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

function readConfig(file) {
  if (!fs.existsSync(file)) return { port: DEFAULT_PORT, keys: [] };
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!validPort(config.port) || !Array.isArray(config.keys) ||
      !config.keys.every(k => typeof k.id === "string" && typeof k.name === "string" &&
        typeof k.suffix === "string" && /^[0-9a-f]{64}$/.test(k.hash))) {
    throw new Error("Invalid API server settings");
  }
  return config;
}

// Keep the studio UI, model controls and llama.cpp administration off the shared port.
function createApiServer({ file, getBackend, reservedPorts, trackChat, maxBodyBytes, studioHost = LOCAL, logging, getResources }) {
  let config;
  let listener = null;
  let host = studioHost;
  let starting = false;
  const log = logging?.api ?? ((message, error) => (error ? console.error : console.log)("[api-server]", message));
  const readMonitor = createMonitor(getBackend);
  const requests = createRequestTracker(log, readMonitor, getResources);

  function save(next) {
    const temp = file + "." + crypto.randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(temp, file);
      config = next;
    } catch {
      fs.rmSync(temp, { force: true });
      fail(500, "Could not save app/config/api-server.json.");
    }
  }

  function status() {
    const { model, loading, optimizing, runtime } = getBackend();
    return {
      running: Boolean(listener), host, port: config.port,
      studioHost, studioLocal: loopback(studioHost),
      addresses: lanAddresses().filter(i => i.address !== studioHost),
      model, loading, optimizing, runtime, logging: logging?.settings(),
      keys: config.keys.map(({ id, name, suffix }) => ({ id, name, suffix })),
    };
  }

  function authorized(req, loopbackHost) {
    // Docker's hostname always requires a key, even on the local listener.
    if (!config.keys.length) return loopback(host) && loopbackHost;
    const match = /^Bearer (uls_[\w-]+)$/i.exec(req.headers.authorization || "");
    if (!match) return false;
    const hash = Buffer.from(digest(match[1]), "hex");
    return config.keys.some(k => crypto.timingSafeEqual(hash, Buffer.from(k.hash, "hex")));
  }

  function serve(req, res) {
    const request = requests.begin(req, res);
    const reject = (status, message, type = "invalid_request_error") => {
      request.fail(message);
      reply(res, status, { error: { message, type, code: status } });
    };
    const address = requestHost(req.headers.host, config.port);
    const loopbackHost = loopback(address);
    const allowed = loopback(host)
      ? loopbackHost || address === "host.docker.internal"
      : host === studioHost
        ? matchesStudioHost(address, studioHost)
        : address === host && privateIPv4(req.socket.remoteAddress);
    if (!listener || !allowed) {
      return reject(403, "This address is not allowed.");
    }
    const path = routes.get(`${req.method} ${req.url.split("?")[0]}`);
    if (!path) return reject(404, "Unknown API endpoint.");
    if (!authorized(req, loopbackHost)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      return reject(401, "A valid API key is required.", "authentication_error");
    }
    const backend = getBackend();
    const { model, port, optimizing } = backend;
    if (!model) {
      return reject(503, optimizing ? "Model optimization is in progress." : "Load a text model in ULS.", "server_error");
    }
    const post = req.method === "POST";
    if (post && !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      return reject(415, "Send a JSON request with Content-Type application/json.");
    }
    if (Number(req.headers["content-length"]) > maxBodyBytes) return reject(413, "Request is too large.");

    // Forward only the JSON body. In particular, never pass the client's key or
    // its choice of Host, target or other headers through to llama.cpp.
    const forward = (body) => {
      if (res.destroyed) return;
      if (post) trackChat(res);
      request.sent();
      const upstream = http.request({
        hostname: LOCAL, port, method: req.method, path,
        headers: post ? { "Content-Type": "application/json", "Content-Length": body.length } : {},
      }, (response) => {
        request.headers(response);
        // Only the successful model list needs buffering. Stream completions and errors as received.
        if (path === "/v1/models" && response.statusCode === 200) {
          return readModelList(response, backend).then(list => {
            if (!res.destroyed) reply(res, 200, list);
          }).catch(err => {
            request.fail(err instanceof SyntaxError ? "Invalid JSON in model list" : "Could not read the model list.");
            if (!res.destroyed && !res.headersSent) reject(502, "Could not read the model list.", "server_error");
          });
        }
        res.writeHead(response.statusCode, {
          "Content-Type": response.headers["content-type"] || "application/json",
          "Cache-Control": "no-store",
        });
        // Send actual backend headers immediately, even while the model is
        // processing a long prompt. Never fabricate an early 200 response.
        res.flushHeaders();
        response.on("error", err => {
          if (!res.destroyed) request.fail("Backend stream disconnected (" + (err.code || "read error") + ")");
          res.destroy();
        });
        response.pipe(res);
      });
      res.once("close", () => upstream.destroy());
      upstream.on("error", err => {
        if (res.destroyed) return;
        request.fail(`llama.cpp on port ${port} disconnected (${err.code || "request failed"})`);
        if (res.headersSent) res.destroy();
        else if (!res.destroyed) reject(502, "The text model disconnected.", "server_error");
      });
      upstream.end(body);
    };
    if (!post) return forward();
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      if (size > maxBodyBytes) return;
      size += chunk.length;
      if (size > maxBodyBytes) return reject(413, "Request is too large.");
      chunks.push(chunk);
    });
    req.on("error", () => {
      request.fail("Client disconnected during upload");
      res.destroy();
    });
    req.on("end", () => {
      if (size > maxBodyBytes) return;
      const current = getBackend();
      if (model !== current.model || port !== current.port || !authorized(req, loopbackHost)) {
        return reject(409, "The model or API key changed. Retry the request.");
      }
      forward(Buffer.concat(chunks));
    });
  }

  async function start({ port, host: address = studioHost }) {
    if (listener) fail(409, "Stop the API server before changing its settings.");
    if (!validPort(port)) fail(400, "Choose a port between 1024 and 65535.");
    if (reservedPorts().includes(port)) fail(409, `Port ${port} is reserved by ULS. Choose another port.`);
    if (address !== LOCAL && address !== studioHost && !lanAddresses().some(i => i.address === address)) {
      fail(400, "Choose the studio address or an available private network address.");
    }
    if (!loopback(address) && !config.keys.length) {
      fail(400, "Create an API key before sharing over the network.");
    }
    const server = http.createServer(serve);
    starting = true;
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, address, resolve);
      });
      if (port !== config.port) save({ ...config, port });
      host = address;
      listener = server;
      log(`Listening on ${address}:${port}`);
    } catch (err) {
      server.close();
      if (err.statusCode) throw err;
      fail(409, `Cannot listen on ${address}:${port}. Choose a different port or network.`);
    } finally {
      starting = false;
    }
  }

  function stop() {
    if (listener) {
      requests.stop();
      log(`Stopped listening on ${host}:${config.port}`);
    }
    listener?.close();
    listener?.closeAllConnections();
    listener = null;
    host = studioHost;
  }

  async function manage(req, res, readBody) {
    // Handle this before ULS's permissive CORS handler. A different site may
    // neither manage listeners nor read a newly issued secret.
    if (!canManage(req, studioHost)) {
      log("Dashboard access denied (403)", true);
      return reply(res, 403, { error: "Manage the API server from the ULS dashboard on the configured studio host." });
    }
    try {
      config ??= readConfig(file);
      const action = req.url.slice(MANAGEMENT.length);
      if (req.method === "GET" && action === "status") return reply(res, 200, status());
      if (req.method === "GET" && (action === "monitor" || action === "report")) {
        const data = requests.snapshot(await readMonitor(), action === "report");
        if (action === "report") {
          const { architecture, backend, slots, context, shared, fallback, placement, verbosity } = getBackend().runtime || {};
          data.runtime = { architecture, backend, slots, context, shared, fallback, placement, verbosity };
        }
        return reply(res, 200, data);
      }
      if (req.method !== "POST") fail(405, "Use POST for this operation.");
      const body = await readBody(req).catch(() => fail(400, "Invalid JSON request."));
      if (!body || typeof body !== "object") fail(400, "Invalid API server settings.");
      if (starting) fail(409, "The API server is starting. Try again in a moment.");
      if (action === "logging" && logging) {
        logging.configure(body);
        log("Logging settings saved");
      } else if (action === "start") {
        await start(body);
      } else if (action === "stop") {
        stop();
      } else if (action === "keys") {
        const name = typeof body.name === "string" && body.name.trim();
        if (!name || name.length > 64) fail(400, "Enter a key name of up to 64 characters.");
        const secret = "uls_" + crypto.randomBytes(32).toString("base64url");
        const key = { id: crypto.randomUUID(), name, suffix: secret.slice(-4), hash: digest(secret) };
        save({ ...config, keys: [...config.keys, key] });
        return reply(res, 201, { ...status(), secret });
      } else if (action === "revoke") {
        const keys = config.keys.filter(k => k.id !== body.id);
        if (keys.length === config.keys.length) fail(404, "This key no longer exists.");
        // Never leave a protected listener running anonymously.
        if (!keys.length) stop();
        save({ ...config, keys });
      } else {
        fail(404, "Unknown API server operation.");
      }
      reply(res, 200, status());
    } catch (err) {
      const status = err.statusCode || 500;
      const error = err.statusCode ? err.message : "Check app/config/api-server.json and restart ULS.";
      log(`Dashboard HTTP ${status} | ${error}`, true);
      reply(res, status, { error });
    }
  }

  return { manage, stop };
}

module.exports = { createApiServer, MANAGEMENT };
