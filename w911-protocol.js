// W911 Pro (YXT, VID 0xB6A4) configuration protocol over WebHID.
//
// Every message is HID feature report 6, 40 data bytes:
//   [0]=0x00 [1]=0x01 [2]=cmd [3]=seq [4]=arg [5..6]=addr (LE16) [7]=len [8..39]=data
// cmd | 0x80 reads what cmd writes. The reply to a read is fetched with GET_FEATURE(6) and
// echoes the header (cmd + seq), followed by `len` data bytes.
//
// See device-info/ for the full reference and how this was worked out.

const W911 = (() => {
  const VID = 0xb6a4;
  const VIDS = [VID, 0x36a4]; // the vendor app also accepts 0x36A4 (no unit with it seen yet)
  const PIDS = { 0x4100: "USB 线", 0x4101: "2.4G 接收器" };
  const REPORT_ID = 6;
  const MAX_DATA = 32;

  const CMD = {
    INFO: 0x01,      // 81: 3 bytes
    SETTING: 0x02,   // arg 2 = active profile (1 byte), arg 3 = sleep seconds (LE16), arg 4 = power-off seconds
    KEY: 0x04,       // arg 0 = bank 0 (keys 0..159), addr = index*4, 4 bytes per key
    KNOB: 0x05,      // arg 0 = knob layer 1, arg 1 = knob layer 2; addr = slot*4
    MACRO: 0x08,     // arg = macro slot, addr = byte offset, data = macro stream
    LIGHT: 0x09,     // addr 0 = header (mode, LED mask); addr mode*25 = per-mode record (25 bytes)
    VERSION: 0xf0,   // arg 1 = firmware version string, arg 2 = board id string
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class Device {
    constructor(hid, log) {
      this.hid = hid;
      this.log = log || (() => {});
      this.seq = 0;
      this.queue = Promise.resolve();
    }

    static isSupported() {
      return "hid" in navigator;
    }

    get connectionName() {
      return PIDS[this.hid.productId] || "unknown";
    }

    static hasConfigReport(dev) {
      return Device.configRank(dev) > 0;
    }

    static configRank(dev) {
      let rank = 0;
      for (const collection of dev.collections) {
        for (const report of collection.featureReports || []) {
          if (report.reportId !== REPORT_ID) continue;
          const bits = (report.items || []).reduce((n, item) => n + item.reportSize * item.reportCount, 0);
          if (bits && bits !== 320) continue;
          rank = Math.max(rank, 1 + Number(bits === 320) + 2 * Number(collection.usagePage === 0xff01));
        }
      }
      return rank;
    }

    static async request(log) {
      const filters = VIDS.flatMap((vendorId) => Object.keys(PIDS).map((pid) => ({ vendorId, productId: Number(pid) })));
      const picked = await navigator.hid.requestDevice({ filters });
      return Device.pick(picked, log);
    }

    static async reconnect(log) {
      const granted = await navigator.hid.getDevices();
      return Device.pick(granted.filter((d) => VIDS.includes(d.vendorId) && PIDS[d.productId]), log);
    }

    static async pick(devices, log) {
      // Prefer the cable connection; the 2.4G receiver only relays when the keyboard is in 2.4G mode.
      const candidates = devices.filter(Device.hasConfigReport)
        .sort((a, b) => a.productId - b.productId || Device.configRank(b) - Device.configRank(a));
      if (!candidates.length) return null;
      const hid = candidates[0];
      if (!hid.opened) await hid.open();
      return new Device(hid, log);
    }

    // Input report 5 (vendor page 0xFF00, 24 bytes) streams the switch matrix while keys are held:
    // byte row+1, bit col is set for matrix index row*8 + col. Calls back with the held indexes on every report.
    onKeys(cb) {
      this.keyListener = (e) => {
        if (e.reportId !== 5) return;
        const b = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
        const held = [];
        for (let row = 0; row + 1 < b.length; row++) {
          for (let col = 0; col < 8; col++) if (b[row + 1] & (1 << col)) held.push(row * 8 + col);
        }
        cb(held);
      };
      this.hid.addEventListener?.("inputreport", this.keyListener);
    }

    async close() {
      if (this.keyListener) this.hid.removeEventListener?.("inputreport", this.keyListener);
      if (this.hid.opened) await this.hid.close();
    }

    // Serialize all traffic; the device has a single command buffer.
    run(fn) {
      const p = this.queue.then(fn, fn);
      this.queue = p.catch(() => {});
      return p;
    }

    packet(cmd, arg, addr, len, data) {
      const p = new Uint8Array(40);
      this.seq = (this.seq + 1) & 0xff;
      p.set([0x00, 0x01, cmd, this.seq, arg, addr & 0xff, (addr >> 8) & 0xff, len]);
      if (data) p.set(data.slice(0, MAX_DATA), 8);
      return p;
    }

    async receive() {
      const dv = await this.hid.receiveFeatureReport(REPORT_ID);
      let b = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      if (b.length === 41 && b[0] === REPORT_ID) b = b.subarray(1);
      this.featureBytes = dv.byteLength;
      return b;
    }

    hex(b) {
      return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
    }

    // Read `len` (<= 32) bytes.
    read(cmd, arg, addr, len) {
      return this.run(async () => {
        const p = this.packet(cmd | 0x80, arg, addr, len);
        await this.hid.sendFeatureReport(REPORT_ID, p);
        for (let i = 0; i < 15; i++) {
          await sleep(i === 0 ? 10 : 20);
          const r = await this.receive();
          // A stale or short report must not count as a verified lighting read.
          if (cmd === CMD.LIGHT && (r.length !== 40 || !p.subarray(0, 8).every((v, j) => r[j] === v))) continue;
          if (r[2] === p[2] && r[3] === p[3] && r.length >= 8 + len) {
            this.log(`RD ${this.hex(p.subarray(2, 8))} -> ${this.hex(r.subarray(8, 8 + len))}`);
            return r.slice(8, 8 + len);
          }
        }
        if (cmd === CMD.LIGHT) throw new Error(`灯光 USB 回包无效，地址 ${addr}，收到 ${this.featureBytes} 字节`);
        throw new Error(`No reply to read cmd 0x${(cmd | 0x80).toString(16)}`);
      });
    }

    // Read any length by chunking.
    async readLong(cmd, arg, addr, len) {
      const out = new Uint8Array(len);
      for (let off = 0; off < len; off += MAX_DATA) {
        const n = Math.min(MAX_DATA, len - off);
        out.set(await this.read(cmd, arg, addr + off, n), off);
      }
      return out;
    }

    write(cmd, arg, addr, data) {
      return this.run(async () => {
        const p = this.packet(cmd, arg, addr, data.length, data);
        await this.hid.sendFeatureReport(REPORT_ID, p);
        this.log(`WR ${this.hex(p.subarray(2, 8 + data.length))}`);
        await sleep(50); // the vendor app waits 50 ms after every write
      });
    }

    async writeLong(cmd, arg, addr, data) {
      for (let off = 0; off < data.length; off += MAX_DATA) {
        await this.write(cmd, arg, addr + off, data.slice(off, off + MAX_DATA));
      }
    }

    // ---- High-level operations ----

    async readInfo() {
      const str = (b) => new TextDecoder().decode(b.subarray(0, b.indexOf(0) < 0 ? b.length : b.indexOf(0)));
      return {
        firmware: str(await this.read(CMD.VERSION, 1, 0, 8)),
        board: str(await this.read(CMD.VERSION, 2, 0, 16)),
      };
    }

    async readProfile() {
      return (await this.read(CMD.SETTING, 2, 0, 1))[0];
    }

    async setProfile(p) {
      await this.write(CMD.SETTING, 2, 0, [p]);
      await sleep(150);
    }

    async readPowerTimers() {
      const le = (b) => b[0] | (b[1] << 8);
      return {
        sleepSeconds: le(await this.read(CMD.SETTING, 3, 0, 2)),
        powerOffSeconds: le(await this.read(CMD.SETTING, 4, 0, 2)),
      };
    }

    async setSleepSeconds(s) {
      await this.write(CMD.SETTING, 3, 0, [s & 0xff, (s >> 8) & 0xff]);
    }

    // Returns Uint8Array(count*4)
    async readKeys(count) {
      return this.readLong(CMD.KEY, 0, 0, count * 4);
    }

    async readKey(index) {
      const bank = index < 160 ? 0 : 1;
      return this.read(CMD.KEY, bank, (index - bank * 160) * 4, 4);
    }

    async writeKey(index, value4) {
      const bank = index < 160 ? 0 : 1;
      await this.write(CMD.KEY, bank, (index - bank * 160) * 4, value4);
    }

    // Whole key table (bank 0, indexes 0..count-1), 8 keys per packet.
    async writeKeys(bytes) {
      await this.writeLong(CMD.KEY, 0, 0, bytes);
    }

    async writeKnobTable(layer, bytes8) {
      await this.writeLong(CMD.KNOB, layer, 0, bytes8);
    }

    async readKnob(layer) {
      return this.read(CMD.KNOB, layer, 0, 16);
    }

    async writeKnob(layer, slot, value4) {
      await this.write(CMD.KNOB, layer, slot * 4, value4);
    }

    // Compare the physical RGB switch with the register used by the web UI.
    // Only issue read requests. Do not repeatedly fetch the eight palettes.
    async watchLightingMode(profile, ready, connected) {
      const guard = async () => {
        if (!connected() || await this.readProfile() !== profile) throw new Error("设备或配置已切换，检测已停止");
      };
      const readHeader = async () => (await this.read(CMD.LIGHT, 0, 0, 25)).slice(0, 3);
      await guard();
      const before = await readHeader();
      ready(before);
      const end = Date.now() + 10000;
      while (Date.now() < end) {
        await sleep(350);
        if (!connected()) throw new Error("设备已断开");
        const after = await readHeader();
        if (after.some((b, i) => b !== before[i])) {
          await guard();
          return { before, after };
        }
      }
      await guard();
      return { before, after: null };
    }

    async readLighting() {
      const header = (await this.read(CMD.LIGHT, 0, 0, 25)).slice(0, 3);
      const modes = [];
      for (let m = 1; m <= 8; m++) modes[m] = await this.readLong(CMD.LIGHT, 0, m * 25, 25);
      return { header, modes };
    }

    async writeLightingHeader(header3) {
      const b = new Uint8Array(25);
      b.set(header3);
      await this.write(CMD.LIGHT, 0, 0, b);
    }

    async writeLightingMode(mode, record25) {
      await this.write(CMD.LIGHT, 0, mode * 25, record25);
    }

    // SXS-W911 V1.0.7 selects the effect before sending its record.
    // One queue entry keeps the pair together. A failed header stops the record.
    writeLightingEffect(header, record) {
      const mode = header[0] & 0x3f;
      if (mode === 9) return this.writeLightingHeader(header);
      if (mode < 1 || mode > 8 || record?.length !== 25) throw new Error("灯效记录无效");
      return this.run(async () => {
        for (const [addr, data] of [[0, header], [mode * 25, record]]) {
          const packet = this.packet(CMD.LIGHT, 0, addr, 25, data);
          await this.hid.sendFeatureReport(REPORT_ID, packet);
          this.log(`WR ${this.hex(packet.subarray(2, 33))}`);
          await sleep(50);
        }
      });
    }

    async restoreLighting(header, modes) {
      const active = header[0] & 0x3f;
      for (let m = 1; m <= 8; m++) {
        if (m !== active) await this.writeLightingMode(m, modes[m]);
      }
      if (active >= 1 && active <= 8) await this.writeLightingEffect(header, modes[active]);
      else await this.writeLightingHeader(header);
    }

    async applyLighting(profile, header, record, force = false) {
      if (this.hid.productId !== 0x4100) throw new Error("请通过 USB 数据线连接键盘");
      const mode = header[0] & 0x3f;
      if (header.length !== 3 || mode < 1 || mode > 9 || (mode !== 9 && record?.length !== 25)) {
        throw new Error("灯光参数不完整，请重新读取键盘");
      }
      const checkProfile = async () => {
        if (await this.readProfile() !== profile) throw new Error("当前配置已切换，请重新读取键盘");
      };
      const matches = (expected, actual) =>
        expected.length === actual.length && expected.every((v, i) => v === actual[i]);
      await checkProfile();
      let original;
      try {
        if (force && mode !== 9) {
          const previous = (await this.read(CMD.LIGHT, 0, 0, 25)).slice(0, 3);
          if (previous.length !== 3) throw new Error("无法读取原灯光模式");
          original = previous;
          await checkProfile();
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await this.writeLightingEffect(header, record);
          await sleep(350);
          await checkProfile();
          const light = await this.readLighting();
          await checkProfile();
          const modeOK = mode === 9 || matches(record, light.modes[mode]);
          if (modeOK && matches(header, light.header)) {
            if (original) {
              // A mode transition may load the stored palette only on entry.
              // Stage AND verify it before leaving, then verify the off state too.
              const off = [0x89, header[1], header[2]];
              await this.writeLightingHeader(off);
              await sleep(400);
              const interim = (await this.read(CMD.LIGHT, 0, 0, 25)).slice(0, 3);
              await checkProfile();
              await this.writeLightingHeader(header);
              await sleep(350);
              await checkProfile();
              if (!matches(off, interim)) {
                throw new Error("设备未返回关灯模式，无法确认灯效切换");
              }
              light.transition = [header[0], interim[0], header[0]];
            }
            // Check again after the device has had time to reload its live profile.
            await sleep(450);
            const stable = (await this.read(CMD.LIGHT, 0, 0, 25)).slice(0, 3);
            const data = mode === 9 ? null : await this.read(CMD.LIGHT, 0, mode * 25, 25);
            await checkProfile();
            if (matches(header, stable) && (!data || matches(record, data))) return light;
            throw new Error("灯光配置在延迟复查时已变化，请读取 USB 诊断");
          }
          this.log(`灯光第 ${attempt + 1} 次写入后，${modeOK ? "灯光头" : "灯效参数"}读回不一致`);
        }
        throw new Error("灯光写入未通过校验，请检查 USB 连接并重新读取键盘");
      } catch (error) {
        if (original) {
          await checkProfile();
          await this.writeLightingHeader(original);
        }
        throw error;
      }
    }

    // Macro stream: [LE16 repeat][LE16 event-byte length][events...], max 512 bytes.
    async readMacro(slot) {
      const head = await this.read(CMD.MACRO, slot, 0, MAX_DATA);
      const len = head[2] | (head[3] << 8);
      if (len === 0 || len > 508) return { repeat: head[0] | (head[1] << 8), events: new Uint8Array(0) };
      const all = len + 4 <= MAX_DATA ? head : await this.readLong(CMD.MACRO, slot, 0, len + 4);
      return { repeat: all[0] | (all[1] << 8), events: all.slice(4, 4 + len) };
    }

    async writeMacro(slot, repeat, events) {
      if (events.length + 4 > 512) throw new Error("Macro too long (max 508 bytes)");
      const b = new Uint8Array(4 + events.length);
      b.set([repeat & 0xff, (repeat >> 8) & 0xff, events.length & 0xff, (events.length >> 8) & 0xff]);
      b.set(events, 4);
      await this.writeLong(CMD.MACRO, slot, 0, b);
    }
  }

  // W909 issue #11 suggests a second layout. Ambiguous records don't vote.
  function speedFirst(modes) {
    let votes = 0;
    for (const r of modes) {
      if (!r || r.length !== 25) continue;
      const speed = r[0] <= 7 && r[1] <= 1 && r[2] <= 5;
      const legacy = r[0] <= 6 && r[1] <= 7 && r[2] <= 1;
      votes += Number(speed) - Number(legacy);
    }
    return votes > 0;
  }

  function needsModeReload(info) {
    return info?.board === "K2009-B01-261104" && info.firmware === "3.0.3605";
  }

  function colorOrder(info) {
    return info?.board === "K2009-B01-261104" && info.firmware === "3.0.3605" ? "GRB" : "RGB";
  }

  return { Device, CMD, VID, VIDS, PIDS, speedFirst, needsModeReload, colorOrder };
})();
