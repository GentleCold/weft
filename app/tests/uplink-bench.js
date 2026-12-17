// Run from app with node tests/uplink-bench.js. Use the production pump,
// a virtual clock, ordered acknowledgements and one shared FIFO bottleneck.
import { createServer } from "vite";
import { readFile } from "node:fs/promises";
import { setImmediate as tick } from "node:timers/promises";
import assert from "node:assert/strict";
const vite = await createServer({ configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true } });
const { Uplink, prioritizeInput } = await vite.ssrLoadModule("/src/lib/uplink.ts");
// Supply a generated JPEG to reproduce the browser run. The fallback has
// the same length and exercises the same binary transport without decoding.
const jpeg = process.argv[2] ? await readFile(process.argv[2]) : Buffer.alloc(5_900_000, "payload");
const cases = [
  ["small", [jpeg.subarray(0, 400000)]], ["jpeg", [jpeg]], ["large", [Buffer.alloc(20 << 20, "large")]],
  ["four", Array(4).fill(jpeg.subarray(0, 1500000))],
];
let now = 0;
performance.now = () => now;
async function run(name, files, rtt, scenario, warm) {
  now += 60_000;
  const pump = new Uplink(undefined, name === "small" ? "shared" : "background");
  let start = now, busy = now, initial, pending = 0, peak = 0, parts = 0, bytes = 0;
  const events = [], controls = [];
  const slot = (size) => {
    busy = Math.max(now, busy);
    const drop = scenario === "drop" ? start + 1200 : Infinity;
    const rate = scenario === "nearby" ? 125000 : scenario === "unlimited" ? Infinity : 2500;
    const fast = Math.min(size, Math.max(0, drop - busy) * rate);
    busy += fast / rate + (size - fast) / 250;
    return busy + rtt;
  };
  const batch = async () => {
    const jobs = files.map(file => {
      let cursor = 0;
      return pump.send(file, (offset, data, end) => {
        assert.equal(offset, cursor);
        assert.ok(file.subarray(offset, end).equals(data));
        cursor = end;
        const at = slot(data.length + 256);
        pending += data.length;
        peak = Math.max(pending, peak);
        parts++;
        return new Promise(resolve => events.push({ at, fire() {
          initial ??= now - start;
          pending -= data.length;
          bytes += data.length;
          resolve();
        }}));
      }).then(() => assert.equal(cursor, file.length));
    });
    await tick();
    while (events.length) {
      events.sort((a,b) => a.at - b.at);
      const e = events.shift();
      now = e.at;
      e.fire();
      await tick();
    }
    await Promise.all(jobs);
    assert.equal(bytes, files.reduce((n,f) => n + f.length, 0));
  };
  if (warm) {
    await batch();
    initial = undefined;
    start = now;
    peak = parts = bytes = 0;
  }
  if (scenario === "busy" || scenario === "drop") {
    for (const ms of [800, 1350, 2000, 3000, 4000, 5000, 6000, 7000]) {
      events.push({at:start+ms, fire() {
        if (!pending) return;
        prioritizeInput();
        controls.push(slot(1024) - now, slot(128) - now);
      }});
    }
  }
  if (scenario === "recent") prioritizeInput();
  await batch();
  const elapsed = busy + rtt - start;
  console.log(name, rtt, scenario, warm ? "warm" : "cold", initial.toFixed(1), parts, peak >> 10,
    elapsed.toFixed(0), (bytes * 8 / elapsed / 1000).toFixed(2), Math.max(0,...controls).toFixed(0));
}
console.log("file rtt scenario cache firstAckMs parts peakKiB ms Mbps worstControlRttMs");
for (const [name, files] of cases) {
  for (const scenario of ["nearby", "unlimited"]) {
    for (const warm of [false, true]) await run(name, files, 1, scenario, warm);
  }
  for (const rtt of [20, 500]) {
    for (const s of ["idle","recent","busy","drop"]) await run(name, files, rtt, s, false);
    await run(name, files, rtt, "idle", true);
  }
}
await vite.close();
