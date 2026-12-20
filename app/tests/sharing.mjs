import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";
import { randomBytes } from "node:crypto";

const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { openShared, prepareShared, sharingIdentity } = await vite.ssrLoadModule("/src/lib/sharing.ts");
const { marked } = await vite.ssrLoadModule("/src/lib/markdownSource.ts");
const id = () => randomBytes(32).toString("hex");
const hub = id(), sender = id(), receiver = id(), later = id();
const clients = [sender, receiver].map(sharingIdentity);

test("each original recipient opens a signed message, including an offline recipient", async () => {
  const text = "Start at the old mill.";
  const { message } = await prepareShared(hub, sender, clients, text);
  assert.ok(!JSON.stringify(message).includes(text));
  for (const secret of [sender, receiver]) assert.equal((await openShared(hub, secret, message)).text, text);
  await assert.rejects(openShared(hub, later, message));
  await assert.rejects(openShared(id(), receiver, message));
  for (const change of [{ id: id() }, { ephemeral: id() }, { keys: message.keys.slice(1) },
    { sender: clients[1].signing_key }, { parts: 1 }, { body: message.body.slice(4) }]) {
    await assert.rejects(openShared(hub, receiver, { ...message, ...change }));
  }
});

test("file names stay private and parts cannot be swapped, shortened or mixed between messages", async () => {
  const content = randomBytes((1 << 20) + 5);
  const file = new File([content], "private-example.gpx");
  const packet = await prepareShared(hub, sender, clients, "", file);
  assert.equal(packet.message.parts, 2);
  assert.ok(!JSON.stringify(packet.message).includes(file.name));
  const opened = await openShared(hub, receiver, packet.message);
  assert.equal(opened.file.name, file.name);
  const parts = await Promise.all([0, 1].map(index => packet.part(index)));
  assert.deepEqual(Buffer.from(await (await opened.download(i => parts[i])).arrayBuffer()), content);
  await assert.rejects(opened.download(i => parts[1 - i]));
  await assert.rejects(opened.download(i => parts[i].slice(0, -4)));
  const other = await prepareShared(hub, sender, clients, "", file);
  await assert.rejects(opened.download(i => other.part(i)));
  await assert.rejects(prepareShared(hub, sender, clients, "", { size: (20 << 20) + 1 }));
  const empty = await prepareShared(hub, sender, clients, "", new File([], "empty"));
  const item = await openShared(hub, receiver, empty.message);
  assert.equal((await item.download(assert.fail)).size, 0);
});

test("only local image links become automatic thumbnails", () => {
  const source = [
    "[see](<./field notes/trail.PNG>)", "[a](file:///example/pic.webp)", "[source](photo.png#L2)",
    "[remote](https://example.invalid/photo.png)", "[network](//example.invalid/other.png)",
    "[encoded](%2f%2fexample.invalid/map.png)", "![linked](https://example.invalid/x.jpg)",
    "![normal](./photo.png)", "[text](report.md)", "`[code](code.png)`",
  ].join(" ");
  const output = marked.parse(source);
  assert.equal(output.match(/data-file="thumbnail"/g).length, 2);
  assert.equal(output.match(/data-file="image"/g).length, 1);
  assert.doesNotMatch(output, /<img/);
});

test("a Markdown parser failure keeps the source inert and leaves the next render usable", async t => {
  globalThis.window = { matchMedia: () => ({}) };
  t.after(() => { delete globalThis.window; });
  const { blockRenderer } = await vite.ssrLoadModule("/src/lib/markdown.ts");
  // Reproduce the nested blockquote failure independently of V8's stack size.
  const lexer = t.mock.method(marked, "lexer", () => { throw new RangeError("parser stack"); });
  const render = blockRenderer();
  const options = { final: true, image: assert.fail };
  const text = '> $ <img src="example.png"> & [image](example.png)';
  const fallback = [
    '<span class="raw-prose">&gt; $ &lt;img src=&quot;example.png&quot;&gt; &amp; [image](example.png)</span>',
  ];
  assert.deepEqual(render(text, options), fallback);
  assert.deepEqual(render(text, options), fallback);
  assert.equal(lexer.mock.callCount(), 1);
  lexer.mock.restore();
  assert.deepEqual(render("", options), []);
});
