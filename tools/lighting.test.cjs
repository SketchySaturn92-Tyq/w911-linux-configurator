const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const source = ["w911-protocol.js", "w911-mock.js"]
  .map(file => readFileSync(join(__dirname, "..", file), "utf8")).join("\n");
const { W911, W911Mock } = vm.runInNewContext(source + "\n;({ W911, W911Mock })", { setTimeout });
const header = [0x81, 0xff, 1];
const red = Uint8Array.from([6, 0, 0, 1, 255, ...Array(20).fill(0)]);

function setup(drop) {
  const hid = W911Mock.create();
  const send = hid.sendFeatureReport;
  const writes = [];
  hid.sendFeatureReport = async (id, p) => {
    if (p[2] === 9) {
      writes.push(p[5]);
      if (drop?.(p[5], writes.length)) return;
    }
    return send(id, p);
  };
  return { dev: new W911.Device(hid), writes };
}

test("restore a lost color record and refresh even in the same mode", async () => {
  const { dev, writes } = setup((addr, n) => n === 1);
  const light = await dev.applyLighting(0, header, red);
  assert.deepEqual([...light.modes[1]], [...red]);
  assert.deepEqual(writes, [25, 0, 25, 0]);
});

test("retry only the header when the mode record persisted", async () => {
  const { dev, writes } = setup((addr, n) => n === 2);
  await dev.applyLighting(0, header, red);
  assert.deepEqual(writes, [25, 0, 0]);
});

test("reject ignored writes after one retry", async () => {
  const { dev, writes } = setup(() => true);
  await assert.rejects(dev.applyLighting(0, header, red), /未通过校验/);
  assert.equal(writes.length, 4);
});

test("off has no record and a stale profile cannot write", async () => {
  const { dev, writes } = setup();
  await assert.rejects(dev.applyLighting(1, header, red), /配置已切换/);
  await dev.applyLighting(0, [0x89, 255, 1]);
  assert.deepEqual(writes, [0]);
});

test("infer both layouts and ignore ambiguous or invalid records", () => {
  const row = (...bytes) => Uint8Array.from([...bytes, ...Array(22).fill(0)]);
  assert.equal(W911.speedFirst([row(7, 0, 0), row(3, 1, 5), row(255, 255, 255)]), true);
  assert.equal(W911.speedFirst([row(5, 7, 0), row(4, 0, 0)]), false);
  assert.equal(W911.speedFirst([row(4, 0, 1)]), false);
});

test("force cycles off, writes the record and reactivates the requested mode", async () => {
  const { dev, writes } = setup();
  const headers = [];
  const send = dev.hid.sendFeatureReport;
  dev.hid.sendFeatureReport = async (id, p) => {
    if (p[2] === 9 && !p[5]) headers.push(p[8]);
    return send(id, p);
  };
  await dev.applyLighting(0, header, red, true);
  assert.deepEqual(headers, [0x89, 0x81]);
  assert.deepEqual(writes, [0, 25, 0]);
});

test("force restores previous mode after a failed record transfer", async () => {
  const { dev } = setup(addr => { if (addr === 25) throw new Error("transfer failed"); });
  await assert.rejects(dev.applyLighting(0, header, red, true), /transfer failed/);
  assert.equal((await dev.readLighting()).header[0], 0x87);
});
