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

test("retry the pair when the initial mode selection is lost", async () => {
  const { dev, writes } = setup((addr, n) => n === 1);
  const light = await dev.applyLighting(0, header, red);
  assert.deepEqual([...light.modes[1]], [...red]);
  assert.deepEqual(writes, [0, 25, 0, 25]);
});

test("retry the pair if the record was ignored", async () => {
  const { dev, writes } = setup((addr, n) => n === 2);
  await dev.applyLighting(0, header, red);
  assert.deepEqual(writes, [0, 25, 0, 25]);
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

test("force verifies the new record before leaving and re-entering the selected mode", async () => {
  const { dev, writes } = setup();
  const headers = [];
  const send = dev.hid.sendFeatureReport;
  dev.hid.sendFeatureReport = async (id, p) => {
    if (p[2] === 9 && !p[5]) headers.push(p[8]);
    return send(id, p);
  };
  await dev.applyLighting(0, header, red, true);
  assert.deepEqual(headers, [0x81, 0x89, 0x81]);
  assert.deepEqual(writes, [0, 25, 0, 0]);
});

test("force restores previous mode after a failed record transfer", async () => {
  const { dev } = setup(addr => { if (addr === 25) throw new Error("transfer failed"); });
  await assert.rejects(dev.applyLighting(0, header, red, true), /transfer failed/);
  assert.equal((await dev.readLighting()).header[0], 0x87);
});

const colors = vm.runInNewContext(readFileSync(join(__dirname, "..", "w911-colors.js"), "utf8") + "\n;W911Colors");

test("HEX round-trips exact RGB bytes, invalid colors are rejected", () => {
  assert.deepEqual([...colors.parse("#12abCD")], [18, 171, 205]);
  assert.equal(colors.hex(colors.parse("007aff")), "#007AFF");
  for (const bad of ["", "#123", "fffffg", "#12345678"]) assert.equal(colors.parse(bad), null);
});

test("edit enables an inactive color without changing the source or high flag", () => {
  const record = new Uint8Array(25);
  record[3] = 0x90;
  const draft = colors.draft(record);
  assert.equal(draft.slot, 4);
  draft.slot = 6;
  draft.set([1, 2, 3]);
  assert.equal(draft.encode(false)[3], 0xd0);
  assert.equal(record[3], 0x90);
  assert.deepEqual([...draft.encode(false).slice(-3)], [1, 2, 3]);
  draft.data[3] = 128;
  assert.throws(() => draft.encode(false), /至少/);
});

test("constant keeps the original selected slot across a device round trip", async () => {
  const { dev } = setup();
  const draft = colors.draft((await dev.readLighting()).modes[1]);
  draft.set(colors.parse("#FA007B"));
  const single = draft.encode(true);
  assert.equal(single[3], 16);
  assert.equal(single[4], 255);
  const record = draft.encode(true, true);
  const saved = await dev.applyLighting(0, header, record);
  assert.deepEqual([...saved.modes[1].slice(4)], Array(7).fill([250, 0, 123]).flat());
  assert.equal(colors.hex(colors.draft(saved.modes[1]).rgb()), "#FA007B");
});

test("custom solid colors preserve selected brightness and unrelated bytes in both layouts", () => {
  for (const [alt, brightness, expected] of [[true, 2, [7, 1, 3]], [false, 4, [4, 1, 0]]]) {
    for (const value of ["#BC7DF8", "#28CDA9", "#03172F", "#FFFFFF", "#000000"]) {
      const source = Uint8Array.from([7, 1, 0, 16, ...Array(21).fill(0)]);
      const rgb = colors.parse(value);
      const out = colors.solidRecord(source, rgb, brightness, alt);
      assert.deepEqual([...out], [...expected, 16, ...Array(7).fill([...rgb]).flat()]);
      assert.equal(source[0], 7);
    }
  }
});

test("W911 USB selects an effect before sending its record, even when memory accepts either order", async () => {
  const { dev } = setup();
  const send = dev.hid.sendFeatureReport;
  let active = 7, visible;
  const writes = [];
  dev.hid.sendFeatureReport = async (id, p) => {
    assert.equal(id, 6);
    assert.equal(p.length, 40);
    if (p[2] === 9) {
      writes.push([...p]);
      if (!p[5]) active = p[8] & 63;
      else if (p[5] === 25 * active) visible = [...p.slice(12, 15)];
    }
    return send(id, p);
  };
  const record = Uint8Array.from([7, 0, 0, 1, ...Array(7).fill([33, 144, 157]).flat()]);
  await dev.applyLighting(0, header, record);
  assert.deepEqual(visible, [33, 144, 157]);
  assert.deepEqual(writes[0], [0,1,9,2,0,0,0,25,...header,...Array(29).fill(0)]);
  assert.deepEqual(writes[1], [0,1,9,3,0,25,0,25,...record,...Array(7).fill(0)]);
});

test("accept 40-byte payload and 41-byte numbered report, reject wrong address and short data", async () => {
  const { dev } = setup();
  const receive = dev.hid.receiveFeatureReport;
  const numbered = await dev.readLighting();
  dev.hid.receiveFeatureReport = async () => new DataView((await receive()).buffer, 1);
  assert.deepEqual(await dev.readLighting(), numbered);
  for (const short of [true, false]) {
    dev.hid.receiveFeatureReport = async () => {
      const view = await receive();
      if (short) return new DataView(view.buffer, 1, 32);
      view.setUint8(6, 25);
      return view;
    };
    await assert.rejects(dev.readLighting(), /回包无效/);
  }
});

test("choose the wired vendor interface of the correct report size", async () => {
  const hid = (pid, usagePage, count) => ({
    productId: pid, opened: true,
    collections: [{usagePage, featureReports: [{reportId: 6, items: [{reportSize: 8, reportCount: count}]}]}]
  });
  const usb = hid(0x4100, 0xff01, 40);
  const receiver = hid(0x4101, 0xff01, 40);
  const device = await W911.Device.pick([receiver, hid(0x4100, 0xff01, 32), hid(0x4100, 1, 40), usb]);
  assert.equal(device.hid, usb);
  await assert.rejects(new W911.Device(receiver).applyLighting(0, header, red), /USB/);
});

test("delayed rollback and disconnection cannot report success", async () => {
  const { dev } = setup();
  const send = dev.hid.sendFeatureReport;
  let checks = 0;
  dev.hid.sendFeatureReport = async (id, p) => {
    if (p[2] === 0x89 && !p[5] && ++checks === 2) await send(6, dev.packet(9, 0, 0, 3, [0x87, 255, 1]));
    return send(id, p);
  };
  await assert.rejects(dev.applyLighting(0, header, red), /延迟复查/);
  dev.hid.receiveFeatureReport = async () => { throw new Error("disconnected"); };
  await assert.rejects(dev.applyLighting(0, header, red), /disconnected/);
});

test("restore writes inactive records first and finishes with the selected effect", async () => {
  const { dev, writes } = setup();
  const { modes } = await dev.readLighting();
  await dev.restoreLighting(header, modes);
  assert.deepEqual(writes, [50, 75, 100, 125, 150, 175, 200, 0, 25]);
});

test("a failed USB header stops its record and releases the queue", async () => {
  const { dev, writes } = setup((addr, n) => { if (n === 1) throw new Error("USB transfer"); });
  await assert.rejects(dev.writeLightingEffect(header, red), /USB transfer/);
  assert.deepEqual(writes, [0]);
  assert.equal(await dev.readProfile(), 0);
});

test("B01 3.0.3605 compatibility is scoped to the observed device", () => {
  const info = { board: "K2009-B01-261104", firmware: "3.0.3605" };
  assert.equal(W911.needsModeReload(info), true);
  assert.equal(W911.needsModeReload({ ...info, board: "K2009-B00.260421" }), false);
  assert.equal(W911.needsModeReload({ ...info, firmware: "2.3.0003" }), false);
});

test("a display that latches only on mode entry picks up the new palette", async () => {
  const { dev } = setup();
  const green = Uint8Array.from([4, 0, 0, 1, ...Array(7).fill([0, 255, 0]).flat()]);
  await dev.writeLightingHeader(header);
  await dev.writeLightingMode(1, green);
  const send = dev.hid.sendFeatureReport;
  let active = 1, stored = green, visible = green;
  dev.hid.sendFeatureReport = async (id, p) => {
    if (p[2] === 9 && p[5] === 25) stored = p.slice(8, 33);
    if (p[2] === 9 && !p[5]) {
      const next = p[8] & 63;
      if (next !== active && next === 1) visible = stored;
      active = next;
    }
    return send(id, p);
  };
  const custom = colors.solidRecord(green, [35, 78, 206], 4, false);
  const result = await dev.applyLighting(0, header, custom, true);
  assert.deepEqual([...result.transition], [129, 137, 129]);
  assert.deepEqual([...visible], [...custom]);
});

test("ignored off request cannot produce a false transition confirmation", async () => {
  const { dev } = setup((addr, n) => n === 3);
  await assert.rejects(dev.applyLighting(0, header, red, true), /未返回关灯模式/);
  assert.equal((await dev.readLighting()).header[0], 0x87);
});

test("read the full 3.0.3605 firmware and 16-byte B01 board ID from Feature 6", async () => {
  const source = readFileSync(join(__dirname, "..", "w911-protocol.js"), "utf8");
  const api = vm.runInNewContext(source + "\n;W911", { setTimeout, TextDecoder });
  let packet;
  const dev = new api.Device({
    async sendFeatureReport(id, p) {
      assert.equal(id, 6);
      assert.equal(p[2], 0xf0);
      packet = p;
    },
    async receiveFeatureReport() {
      const value = packet[4] === 1 ? "3.0.3605" : "K2009-B01-261104";
      assert.equal(value.length, packet[7]);
      packet.set(Buffer.from(value), 8);
      return new DataView(Uint8Array.from([6,...packet]).buffer);
    }
  });
  assert.equal(api.needsModeReload(await dev.readInfo()), true);
});

test("physical mode probe sends only reads and detects a changed header", async () => {
  const { dev, writes } = setup();
  let changed = false;
  const receive = dev.hid.receiveFeatureReport;
  dev.hid.receiveFeatureReport = async () => {
    const view = await receive();
    if (changed && view.getUint8(3) === 0x89) view.setUint8(9, 0x88);
    return view;
  };
  const result = await dev.watchLightingMode(0, () => { changed = true; }, () => true);
  assert.deepEqual([...result.before], [0x87,255,1]);
  assert.deepEqual([...result.after], [0x88,255,1]);
  await assert.rejects(dev.watchLightingMode(1, () => {}, () => true), /配置已切换/);
  assert.deepEqual(writes, []);
});

test("B01 GRB swaps R/G in every slot and reverses cleanly without changing backup bytes", () => {
  const info = { board: "K2009-B01-261104", firmware: "3.0.3605" };
  assert.equal(W911.colorOrder(info), "GRB");
  assert.equal(W911.colorOrder({ ...info, board: "K2009-B00.260421" }), "RGB");
  assert.equal(W911.colorOrder({ ...info, firmware: "2.3.0003" }), "RGB");
  const raw = [4,0,0,1, ...Array.from({length:21}, (_,i) => i)];
  const record = Uint8Array.from(raw);
  const converted = colors.convertRecord(record, "GRB");
  assert.deepEqual([...converted.slice(0,4)], raw.slice(0,4));
  for (let i = 4; i < 25; i += 3) {
    assert.deepEqual([...converted.slice(i,i+3)], [raw[i+1],raw[i],raw[i+2]]);
  }
  assert.deepEqual([...record], raw);
  assert.deepEqual([...colors.convertRecord(converted, "GRB")], raw);
  assert.deepEqual([...colors.convertRecord(record, "RGB")], raw);
  assert.equal(colors.convertRecord(undefined, "GRB"), undefined);
});

test("reported green selection needs FF 00 00 on the B01 wire", async () => {
  const { dev } = setup();
  const record = colors.solidRecord(red, [0,255,0], 4, false);
  const wire = colors.convertRecord(record, "GRB");
  assert.deepEqual([...wire.slice(4)], Array(7).fill([255,0,0]).flat());
  const light = await dev.applyLighting(0, header, wire);
  assert.equal(colors.hex(colors.draft(colors.convertRecord(light.modes[1], "GRB")).rgb()), "#00FF00");
});
