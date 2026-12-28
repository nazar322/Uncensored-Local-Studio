const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const child = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const limits = import("../../app/frontend/src/utils/responseTokens.js");
const frontend = import("../../app/frontend/src/services/api.js");
const generation = import("../../app/frontend/src/utils/chatGeneration.js");
const backend = import("../server/llm-chat.mjs");
const invalid = ["", " ", "-2", "1.2", "1e3", "4K", "1,000", "42x", null, -1, 0, 0.5,
  true, [], {}, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];

test("missing, Auto and Unlimited ignore stale limits; only saved manual values migrate", async () => {
  const { migrateResponseSettings: migrate, responseLimit, unlimitedResponse } = await limits;
  const { chatPayload } = await backend;
  for (const stored of [undefined, {}, { maxTokens: 4096 }, { responseTokenMode: "auto", maxTokens: 4096 },
    { responseTokenMode: "unlimited", maxTokens: 1024 }, { responseTokenMode: "manual" }]) {
    assert.deepEqual(migrate(stored), { responseTokenMode: "unlimited", maxTokens: null });
    assert.equal(responseLimit(migrate(stored)), undefined);
  }
  const payload = chatPayload({ maxTokens: responseLimit(unlimitedResponse) }, {});
  for (const key of ["max_tokens", "max_completion_tokens", "n_predict"]) assert(!Object.hasOwn(payload, key));
  for (const maxTokens of [1, 384, 4096, 8192, 11999, 1048577]) {
    const result = migrate({ responseTokenMode: "manual", maxTokens });
    assert.equal(result.responseTokenMode, [4096, 8192].includes(maxTokens) ? "preset" : "custom");
    assert.equal(responseLimit(result), maxTokens);
    assert.deepEqual(migrate(JSON.parse(JSON.stringify(result))), result);
  }
});

test("all presets and Custom validate identically in the picker, API client and server", async () => {
  const { RESPONSE_PRESETS, responseLimit } = await limits;
  const { chatPayload } = await backend;
  const { chatWithLlm, streamChatWithLlm } = await frontend;
  assert.deepEqual(RESPONSE_PRESETS.map(p => [p.label, p.tokens]),
    [1, 2, 4, 8, 16, 32, 64, 128, 256].map(k => [k + "K", k * 1024]));
  for (const n of [...RESPONSE_PRESETS.map(p => p.tokens), 1, 513, 12001, 1048577]) {
    assert.equal(responseLimit({ responseTokenMode: "custom", maxTokens: String(n) }), n);
    assert.equal(chatPayload({ max_tokens: n }, {}).max_tokens, n);
    assert.equal(chatPayload({ maxTokens: String(n) }, {}).max_tokens, n);
  }
  const slot = { contextPlan: { actualTokens: 262144 } };
  assert.equal(chatPayload({ maxTokens: Number.MAX_SAFE_INTEGER }, slot).max_tokens, 262144);
  for (const value of invalid) {
    assert.equal(responseLimit({ responseTokenMode: "custom", maxTokens: value }), null);
    for (const key of ["maxTokens", "max_tokens"]) {
      assert.throws(() => chatPayload({ [key]: value }, {}), { statusCode: 400 });
      for (const call of [chatWithLlm, streamChatWithLlm]) {
        await assert.rejects(call([], { [key]: value }), /positive whole number/);
      }
    }
  }
});

test("a broken stream never looks like a completed reply and Stop keeps the pending long frame", async () => {
  const { readChatStream } = await import("../../app/shared/chat.mjs");
  const { createChatGeneration } = await generation;
  const request = createChatGeneration("a", 7, { content: "" });
  request.subscribe(() => assert.fail("disposed reply updated the UI"));
  const content = "a".repeat(50001);
  try {
    const stream = [Buffer.from(delta(content))];
    await assert.rejects(readChatStream(stream, {
      onToken: (_, text) => request.update({ content: text }),
    }), /disconnected/);
    request.stop();
    assert.equal(request.getStoppedReply().content, content);
  } finally {
    request.dispose();
  }
});

test("Off, Low, High and XHigh do not introduce a shared 4K limit", async () => {
  const { chatPayload } = await backend;
  const reasoningLevels = ["off", "low", "high", "xhigh"];
  for (const reasoningBudget of [-1, 128, 12000]) {
    const settings = { reasoningLevels, supportsReasoningBudget: true, reasoningBudget };
    for (const reasoning_effort of reasoningLevels) {
      for (const maxTokens of [undefined, 2048, 16384]) {
        const payload = chatPayload({ reasoning_effort, maxTokens }, settings);
        assert.equal(payload.max_tokens, maxTokens);
        assert.equal(payload.reasoning_effort, reasoning_effort === "off" ? "none" : reasoning_effort);
        assert.equal(payload.reasoning_budget_tokens, reasoning_effort === "off" ? undefined : reasoningBudget);
      }
    }
  }
});

const event = obj => "data: " + JSON.stringify(obj) + "\n\n";
const delta = content => event({ choices: [{ delta: { content } }] });
const done = "data: [DONE]\n\n";
const model = "mock.gguf";

// Use the real ULS launch, chat, save and list routes in a disposable tree.
// Only llama.cpp, external web results and hardware probes are replaced.
async function mockStudio(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uls-chat-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["scripts/server", "scripts/search", "app/shared"]) {
    fs.cpSync(path.resolve(__dirname, "../..", name), path.join(root, name), { recursive: true });
  }
  const models = path.join(root, "app/llm-models");
  fs.mkdirSync(models);
  const header = Buffer.alloc(24);
  header.write("GGUF");
  header.writeUInt32LE(3, 4);
  fs.writeFileSync(path.join(models, model), header);
  const env = process.env;
  process.env = { ...env, LOCALAI_LLM_SYSTEM_SERVER: __filename };
  t.after(() => { process.env = env; });
  t.mock.method(child, "execSync", () => "");
  t.mock.method(child, "spawnSync", () => ({ status: 0, stdout: "--reasoning-budget --reasoning --load-mode" }));
  t.mock.method(require(path.join(root, "scripts/search/core.js")), "comprehensiveWebSearch",
    async () => ({ context: "Search results", sources: [{ title: "Example" }] }));
  const state = { calls: [], prompt: 7, natural: 12, thinking: 0 };
  const llama = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: model }] }));
    if (req.url === "/props") return res.end(JSON.stringify({
      default_generation_settings: { n_ctx: state.context },
      chat_template: "{% if enable_thinking %}",
      chat_template_caps: { reasoning_effort_levels: ["low", "high", "xhigh"] },
    }));
    assert.equal(req.url, "/v1/chat/completions");
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    state.calls.push(body);
    if (state.respond) return state.respond(res);
    const { prompt, context, natural, thinking } = state;
    if (prompt >= context) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: { type: "exceed_context_size_error", n_prompt_tokens: prompt, n_ctx: context } }));
    }
    const count = Math.min(natural, context - prompt, body.max_tokens ?? Infinity);
    const think = Math.min(count, thinking, body.reasoning_budget_tokens > 0 ? body.reasoning_budget_tokens : Infinity);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(event({ prompt_progress: { total: prompt, processed: prompt } }));
    if (think) res.write(event({ choices: [{ delta: { reasoning_content: "R".repeat(think) } }] }));
    for (let i = think; i < count; i += 97) res.write(delta("Ж".repeat(Math.min(97, count - i))));
    res.write(event({ choices: [{ finish_reason: count === natural ? "stop" : "length", delta: {} }] }));
    res.end(event({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: count, total_tokens: prompt + count } }) + done);
  });
  t.mock.method(child, "spawn", (file, args) => {
    assert.equal(file, __filename);
    state.args = args;
    llama.listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");
    return Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(),
      kill() { llama.close(); },
    });
  });
  let studio;
  const listen = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function () {
    studio = this;
    return listen.call(this, 0, "127.0.0.1");
  }, { times: 1 });
  const timer = t.mock.method(global, "setInterval", () => {});
  require(path.join(root, "scripts/server/serve.cjs"));
  timer.mock.restore();
  t.after(() => {
    for (const server of [studio, llama]) {
      server.close();
      server.closeAllConnections();
    }
  });
  await once(studio, "listening");
  const base = "http://127.0.0.1:" + studio.address().port;
  const send = global.fetch;
  t.mock.method(global, "fetch", (url, options) => send(new URL(url, base), options));
  state.load = async (context, parallelSlots) => {
    state.context = context;
    const { startLlm } = await frontend;
    const { settings } = await startLlm(model, { contextSize: 8192, parallelSlots });
    assert.equal(settings.contextSize, context);
    assert(state.args.includes("--no-context-shift"));
    for (const flag of ["--n-predict", "--reasoning-budget"]) {
      assert.equal(state.args[state.args.indexOf(flag) + 1], "-1");
    }
  };
  return state;
}

test("ULS applies saved verbosity on reload and uses the actual context per slot", { timeout: 15000 }, async t => {
  const state = await mockStudio(t);
  const { apiServerRequest, previewLlm } = await frontend;
  assert.equal((await apiServerRequest()).logging.verbosity, 3);
  await apiServerRequest("logging", { api: "console", llama: "console", verbosity: 2 });
  const { effective } = await previewLlm(model, { parallelSlots: 2, contextSize: 8192 }, { mode: "global" });
  assert.match(effective.launchCommand, /-lv 2 .*--parallel 2 .*--ctx-size 8192/);
  await state.load(4096, 2);
  assert.equal(state.args[state.args.indexOf("--parallel") + 1], "2");
  assert.equal(state.args[state.args.indexOf("-lv") + 1], "2");
  const status = await apiServerRequest();
  assert.equal(status.runtime.slots, 2);
  assert.equal(status.runtime.context, 4096);
  assert.equal(status.runtime.verbosity, 2);
});

test("real studio routes respect slot size, preserve long Unicode history and cancel both response modes", { timeout: 30000 }, async t => {
  const state = await mockStudio(t);
  const { chatWithLlm, streamChatWithLlm, saveLlmConversation, listLlmConversations, saveModelProfile } = await frontend;
  const { completionStats, createChatGeneration } = await generation;
  const { responseLimit, unlimitedResponse } = await limits;
  const messages = [{ role: "system", content: "Instructions" }, { role: "user", content: "Hello" }];
  const post = body => fetch("/api/llm/chat", { method: "POST", body: JSON.stringify(body) });
  for (const [context, prompt, limit, expected, reason] of [
    [8192, 7, undefined, 8185, "context"],
    [32768, 10, undefined, 32758, "context"],
    [65536, 100, 16384, 16384, "response"],
    [262144, 204800, undefined, 57344, "context"],
    [262144, 204800, 16384, 16384, "response"],
    [262144, 204800, 131072, 57344, "context"],
    [1048576, 17, 262144, 262144, "response"],
    [1048576, 1048575, undefined, 1, "context"],
  ]) {
    await t.test(`slot ${context}, prompt ${prompt}, limit ${limit ?? "Unlimited"}`, async () => {
      if (state.context !== context) await state.load(context);
      state.natural = Infinity;
      state.prompt = prompt;
      const maxTokens = limit ?? responseLimit(unlimitedResponse);
      const input = [...messages, { role: "user", content: "Ї".repeat(prompt - 7) }];
      let progress;
      const result = await streamChatWithLlm(input, {
        maxTokens, reasoningEffort: "off", onProgress: ({ total }, slot) => { progress = [total, slot]; },
      });
      const payload = state.calls.at(-1);
      assert.deepEqual(payload.messages, input);
      assert.equal(payload.max_tokens, limit);
      assert.equal(payload.n_predict, undefined);
      assert.equal(payload.reasoning_effort, "none");
      assert.equal(payload.return_progress, true);
      assert.equal(payload.stream_options.include_usage, true);
      assert.equal(payload.sse_ping_interval, -1);
      assert.deepEqual(progress, [prompt, context]);
      assert.equal(result.content, "Ж".repeat(expected));
      assert.equal(result.finishReason, "length");
      const stats = completionStats(result, { contextSize: context, maxTokens, promptTokens: 5000000 });
      assert.equal(stats.contextFull, reason === "context");
      assert.equal(stats.contextTokens, prompt + expected);
      if (context === 32768) {
        const history = [...input, { role: "assistant", content: result.content, generationStats: stats }];
        await saveLlmConversation({ id: "long", messages: history });
        assert.deepEqual((await listLlmConversations())[0].messages, history);
      }
    });
  }

  await t.test("invalid limits and oversized prompts are rejected without dropping input", async () => {
    const count = state.calls.length;
    for (const maxTokens of ["", 0, -1, null, 2.5, "5a"]) assert.equal((await post({ messages, maxTokens })).status, 400);
    assert.equal(state.calls.length, count);
    for (const prompt of [state.context, state.context + 1]) {
      state.prompt = prompt;
      for (const call of [chatWithLlm, streamChatWithLlm]) {
        await assert.rejects(call(messages), {
          message: /fills or exceeds the context window.*1,048,576/, contextTokens: prompt,
        });
        assert.deepEqual(state.calls.at(-1).messages, messages);
      }
    }
  });

  await t.test("web search, history, attachments, explicit stop and camelCase survive a JSON request", async () => {
    state.prompt = 9000;
    state.natural = 7000;
    state.thinking = 5000;
    const input = [...messages, { role: "assistant", content: "History" }, { role: "user", content: [
      { type: "text", text: "[Attached File: doc.pdf]\n[Page 1]\nContents" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
    ] }];
    const res = await post({ messages: input, useWeb: true, webQuery: "test", maxTokens: 10000, stop: "END", reasoning_effort: "xhigh" });
    const data = await res.json();
    const payload = state.calls.at(-1);
    assert.deepEqual(payload.messages, [messages[0], { role: "user", content: "Search results" }, ...input.slice(1)]);
    assert.equal(payload.reasoning_budget_tokens, -1);
    assert.equal(payload.max_tokens, 10000);
    assert.deepEqual(payload.stop, ["END"]);
    assert.equal(data.choices[0].finish_reason, "stop");
    assert.equal(data.choices[0].message.reasoning_content.length, 5000);
    assert.equal(data.choices[0].message.content.length, 2000);
    assert.deepEqual(data.web_sources, [{ title: "Example" }]);
    await saveModelProfile(model, {}, { mode: "global" }, 256);
    for (const call of [streamChatWithLlm, chatWithLlm]) {
      for (const maxTokens of [undefined, 6000, 128]) {
        const result = await call(messages, { maxTokens, reasoningEffort: "xhigh" });
        assert.equal(state.calls.at(-1).reasoning_budget_tokens, 256);
        assert.equal(state.calls.at(-1).max_tokens, maxTokens);
        assert.equal(result.reasoningContent.length, Math.min(256, maxTokens ?? Infinity));
        assert.equal(result.content.length + result.reasoningContent.length, maxTokens ?? 7000);
        assert.equal(result.finishReason, maxTokens ? "length" : "stop");
      }
    }
  });

  await t.test("Stop closes the upstream request and another chat can run", async () => {
    for (const call of [streamChatWithLlm, chatWithLlm]) {
      const request = createChatGeneration("long", 7, { content: "" });
      const closed = new Promise(resolve => {
        state.respond = res => {
          res.once("close", resolve);
          res.write(delta("partial"));
          if (call === chatWithLlm) setTimeout(request.stop, 10);
        };
      });
      const reply = call(messages, { signal: request.signal }, (_, content) => {
        request.update({ role: "assistant", content });
        request.stop();
      });
      await assert.rejects(reply);
      await closed;
      if (call === streamChatWithLlm) assert.equal(request.getStoppedReply().content, "partial");
      request.dispose();
      state.respond = null;
      assert.equal((await call(messages)).finishReason, "stop");
    }
  });
});

test("prompt progress and tokens renew the idle timeout, a stalled backend times out", { timeout: 5000 }, async t => {
  const { relayChat } = await backend;
  let stall = false;
  const llama = http.createServer(async (req, res) => {
    req.resume();
    if (stall) return;
    for (let i = 0; i < 6; i++) {
      res.write(i < 3 ? event({ prompt_progress: { total: 3, processed: i } }) : delta("x"));
      await delay(50);
    }
    res.end(event({ choices: [{ finish_reason: "stop" }] }) + done);
  });
  const studio = http.createServer(async (req, res) => {
    try {
      await relayChat(res, { port: llama.address().port, payload: {}, idleMs: 200 });
    } catch (err) {
      res.writeHead(err.statusCode || 500).end(err.message);
    }
  });
  for (const server of [llama, studio]) {
    server.listen(0, "127.0.0.1");
    t.after(() => { server.close(); server.closeAllConnections(); });
    await once(server, "listening");
  }
  const url = "http://127.0.0.1:" + studio.address().port;
  const result = await (await fetch(url)).json();
  assert.equal(result.choices[0].message.content, "xxx");
  stall = true;
  assert.equal((await fetch(url)).status, 504);
});
