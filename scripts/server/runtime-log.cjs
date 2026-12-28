const fs = require("node:fs");
const path = require("node:path");

const defaults = { api: "console", llama: "console", verbosity: 3 };
const targets = ["console", "file", "both"];
const filenames = { api: "api-server.log", llama: "llama-server.log" };
const MiB = 1024 * 1024;

function validate(options) {
  const { api, llama, verbosity } = options ?? {};
  if (!targets.includes(api) || !targets.includes(llama) ||
      !Number.isInteger(verbosity) || verbosity < 1 || verbosity > 5) {
    throw Object.assign(new Error("Choose a valid output and llama.cpp log level."), { statusCode: 400 });
  }
  return { api, llama, verbosity };
}

// A slow filesystem must never block a model's stdout pipe or a streaming response.
// Batch writes, bound the waiting buffer and keep only one previous file per source.
function fileSink(filename, warn) {
  let pending = "", writing, size, timer;
  async function drain() {
    try {
      if (size == null) {
        await fs.promises.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
        size = (await fs.promises.stat(filename).catch(() => null))?.size ?? 0;
      }
      while (pending) {
        const batch = pending;
        pending = "";
        const bytes = Buffer.byteLength(batch);
        try {
          if (size && size + bytes > 10 * MiB) {
            await fs.promises.rename(filename, filename + ".1");
            size = 0;
          }
          await fs.promises.appendFile(filename, batch, { mode: 0o600 });
          size += bytes;
        } catch (err) {
          pending = batch + pending;
          throw err;
        }
      }
    } catch (err) {
      warn(err.code || "write failed", pending);
      pending = "";
      size = undefined;
    } finally {
      writing = null;
    }
  }
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (pending) writing ??= drain();
    return writing;
  }
  return {
    append(line) {
      if (pending.length + line.length > MiB) return warn("log backlog full", line);
      pending += line;
      if (pending.length >= 64 * 1024) flush();
      else if (!writing && !timer) timer = setTimeout(flush, 100);
    },
    flush,
  };
}

function createRuntimeLog(appDir) {
  const config = path.join(appDir, "config", "server-logging.json");
  let options = defaults;
  try {
    if (fs.existsSync(config)) options = validate(JSON.parse(fs.readFileSync(config, "utf8")));
  } catch {
    console.error("[uls] Invalid server-logging.json. Using console logging.");
  }

  const sinks = {};
  const failures = {};
  function write(source, message, error = false) {
    const target = options[source];
    const tag = source === "api" ? "api-server" : error ? "llm-err" : "llm";
    const line = `${new Date().toISOString()} [${tag}] ${message}`;
    if (target !== "file" || failures[source]) (error ? console.error : console.log)(line);
    if (target === "console" || failures[source]) return;
    sinks[source] ??= fileSink(path.join(appDir, "logs", filenames[source]), (reason, backlog) => {
      failures[source] = `${filenames[source]} (${reason}). Using the console until settings are saved again.`;
      console.error("[uls]", failures[source]);
      if (options[source] === "file") console.error(backlog.trimEnd());
    });
    sinks[source].append(line + "\n");
  }

  return {
    get verbosity() { return options.verbosity; },
    settings: () => ({ ...options, warnings: Object.values(failures) }),
    configure(value) {
      const next = validate(value);
      const temp = config + ".tmp";
      try {
        fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
        fs.renameSync(temp, config);
      } catch {
        fs.rmSync(temp, { force: true });
        throw Object.assign(new Error("Could not save logging settings."), { statusCode: 500 });
      }
      options = next;
      for (const source of Object.keys(failures)) delete failures[source];
    },
    api: (message, error) => write("api", message, error),
    llama: (message, error) => write("llama", message, error),
    flush: () => Promise.all(Object.values(sinks).map(s => s.flush())),
  };
}

module.exports = { createRuntimeLog };
