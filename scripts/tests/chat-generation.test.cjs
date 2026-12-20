const assert = require("node:assert/strict");
const test = require("node:test");
const chat = import("../../app/frontend/src/utils/chatGeneration.js");

const starting = { role: "assistant", content: "", generationStats: { status: "starting" } };
const partial = { role: "assistant", content: "Partial", generationStats: { status: "streaming", tokens: 1 } };

test("switching chats hides the pending reply and returning shows the latest tokens", async () => {
  const { createChatGeneration, generationForChat } = await chat;
  const request = createChatGeneration("a", 24, starting);
  const open = id => generationForChat(request, id);
  assert.equal(open("a").getSnapshot(), starting);
  assert.equal(open("a").promptTokens, 24);

  const other = open("b");
  const unsubscribe = other.subscribe(() => assert.fail("another chat received a token"));
  request.update(partial);
  assert.equal(other.getSnapshot(), null);
  assert.equal(open(null).getSnapshot(), null);
  assert.equal(open("a").getSnapshot(), partial);
  assert.equal(request.signal.aborted, false);
  unsubscribe();
  request.dispose();
  assert.equal(generationForChat(null, "a").getSnapshot(), null);
});

test("frames are batched and cannot update a different chat or a finished reply", async t => {
  const { createChatGeneration } = await chat;
  const frames = new Map();
  let nextId = 0;
  global.requestAnimationFrame = callback => {
    frames.set(nextId, callback);
    return nextId++;
  };
  global.cancelAnimationFrame = id => frames.delete(id);
  t.after(() => {
    delete global.requestAnimationFrame;
    delete global.cancelAnimationFrame;
  });

  const request = createChatGeneration("a", 24, starting);
  const updates = [];
  const unsubscribe = request.subscribe(() => updates.push(request.getSnapshot().content));
  request.update(partial);
  request.update({ ...partial, content: "Partial answer" });
  assert.equal(frames.size, 1);
  frames.get(0)();
  frames.delete(0);
  assert.deepEqual(updates, ["Partial answer"]);

  request.update({ ...partial, content: "More text" });
  unsubscribe();
  frames.get(1)();
  frames.delete(1);
  assert.deepEqual(updates, ["Partial answer"]);

  assert.equal(request.getSnapshot().content, "More text");
  request.subscribe(() => assert.fail("updated after finishing"));
  request.update({ ...partial, content: "Final answer" });
  assert.equal(frames.size, 1);
  request.dispose();
  assert.equal(frames.size, 0);
});

test("Stop preserves a partial reply, while clearing or deleting discards it", async () => {
  const { createChatGeneration } = await chat;
  const stopped = createChatGeneration("a", 24, starting);
  stopped.update(partial);
  stopped.stop();
  assert.equal(stopped.signal.aborted, true);
  assert.deepEqual(stopped.getStoppedReply(), {
    ...partial, generationStats: { status: "complete", tokens: 1 },
  });

  const discarded = createChatGeneration("b", 24, starting);
  discarded.update(partial);
  discarded.discard();
  assert.equal(discarded.signal.aborted, true);
  assert.equal(discarded.getStoppedReply(), null);

  const empty = createChatGeneration("c", 24, starting);
  empty.stop();
  assert.equal(empty.getStoppedReply(), null);
});
