// Run: node test.mjs — checks the HID++ logic against a simulated mouse (no hardware needed).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// The protocol code lives inline in index.html so the page is a single file.
new Function(readFileSync(new URL('index.html', import.meta.url), 'utf8').match(/<script id="hidpp">([\s\S]*?)<\/script>/)[1])();
const { Mouse, crc16, voltsToPercent } = globalThis.Hidpp;

const SIZE = 255; // not a multiple of 16, to exercise the tail read/write
const withCrc = (d) => { const c = crc16(d.subarray(0, SIZE - 2)); d.set([c >> 8, c & 0xff], SIZE - 2); return d; };

function romProfile() {
  const d = new Uint8Array(SIZE).fill(0xff);
  d.set([1, 1, 0xff]); // 1000 Hz, default slot 1
  [400, 800, 1600, 3200, 0xffff].forEach((v, i) => d.set([v & 0xff, v >> 8], 3 + 2 * i));
  return withCrc(d);
}

class FakeMouse extends EventTarget {
  constructor({ receiver }) {
    super();
    this.opened = false;
    this.index = receiver ? 1 : 0xff;
    this.mem = new Map([[0x0101, romProfile()]]);
    this.mode = 1; this.current = 0x0101; this.dpiIndex = 1; this.writes = [];
  }
  async open() { this.opened = true; }
  reply(bytes) {
    const e = new Event('inputreport');
    const b = new Uint8Array(19); b.set(bytes);
    e.data = new DataView(b.buffer);
    setTimeout(() => this.dispatchEvent(e), 1);
  }
  async sendReport(id, m) {
    assert.equal(id, 0x11);
    const [idx, feat, fnsw] = m, p = m.subarray(3), fn = fnsw >> 4;
    if (idx !== this.index) return this.reply([idx, 0x8f, feat, fnsw, 0x01]);
    const ok = (...r) => this.reply([idx, feat, fnsw, ...r]);
    const err = (code) => this.reply([idx, 0xff, feat, fnsw, code]);
    if (feat === 0) return ok({ 0x8100: 5, 0x1001: 6 }[(p[0] << 8) | p[1]] ?? 0);
    if (feat === 6) return ok(0x0f, 0xa0, 0x00); // 4000 mV, not charging
    if (feat !== 5) return err(0x05);
    const sector = (p[0] << 8) | p[1];
    switch (fn) {
      case 0: return ok(1, 4, 1, 1, 1, 5, 16, SIZE >> 8, SIZE & 0xff, 0, 2);
      case 1: this.mode = p[0]; return ok();
      case 2: return ok(this.mode);
      case 3: this.current = sector; return ok();
      case 4: return ok(this.current >> 8, this.current & 0xff);
      case 5: {
        const off = (p[2] << 8) | p[3];
        if (off > SIZE - 16) return err(0x02);
        if (!this.mem.has(sector)) return err(0x02); // like the G305: unwritten sector errors
        return ok(...this.mem.get(sector).subarray(off, off + 16));
      }
      case 6: this.w = { sector, buf: [] }; return ok();
      case 7: this.w.buf.push(...p.subarray(0, 16)); return ok();
      case 8: this.mem.set(this.w.sector, Uint8Array.from(this.w.buf.slice(0, SIZE))); this.writes.push(this.w.sector); return ok();
      case 11: return ok(this.dpiIndex);
      case 12: this.dpiIndex = p[0]; return ok();
    }
    return err(0x05);
  }
}

assert.equal(crc16(new TextEncoder().encode('123456789')), 0x29b1); // CRC-16/CCITT-FALSE check value
assert.equal(voltsToPercent(4200), 100);
assert.equal(voltsToPercent(3400), 0);

for (const receiver of [true, false]) {
  const hid = new FakeMouse({ receiver });
  const m = new Mouse(hid);
  await m.connect();
  assert.equal(m.index, receiver ? 1 : 0xff);

  // Factory profile active: read it, then save as user profile 1 with a directory entry.
  assert.deepEqual(await m.load(), { reportRate: 1000, dpi: [400, 800, 1600, 3200, 0], activeDpi: 1, factoryProfile: true });
  await m.save({ reportRate: 500, dpi: [800, 1600, 0, 0, 0], activeDpi: 0 });
  assert.deepEqual(hid.writes, [0x0001, 0x0000]);
  assert.equal(hid.current, 0x0001);
  assert.equal(hid.dpiIndex, 0);
  const dir = hid.mem.get(0);
  assert.deepEqual([...dir.subarray(0, 8)], [0, 1, 1, 0, 0xff, 0xff, 0, 0]);
  assert.ok(crc16(dir.subarray(0, SIZE - 2)) === ((dir[SIZE - 2] << 8) | dir[SIZE - 1]));
  assert.deepEqual(hid.mem.get(0x0101), romProfile()); // factory profile untouched

  // Fresh connection reads back what we wrote; saving again rewrites only the profile.
  const m2 = new Mouse(hid);
  await m2.connect();
  assert.deepEqual(await m2.load(), { reportRate: 500, dpi: [800, 1600, 0, 0, 0], activeDpi: 0, factoryProfile: false });
  const p = hid.mem.get(1);
  assert.deepEqual([...p.subarray(11, 13)], [0xff, 0xff]); // slot 5 keeps the firmware's unused marker
  assert.deepEqual([...p.subarray(13, 20)], [...romProfile().subarray(13, 20)]); // bytes we don't own are preserved
  await m2.save({ reportRate: 1000, dpi: [800, 1600, 0, 0, 0], activeDpi: 1 });
  assert.deepEqual(hid.writes, [0x0001, 0x0000, 0x0001]);

  assert.deepEqual(await m2.battery(), { percent: 85, mv: 4000, charging: false });

  // A corrupt profile must never be edited.
  hid.mem.get(1)[5] ^= 1;
  const m3 = new Mouse(hid);
  await m3.connect();
  await assert.rejects(m3.load(), /checksum/);
}

console.log('all checks passed');
