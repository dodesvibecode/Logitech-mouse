// HID++ 2.0 over WebHID for Logitech G mice, written for the G Pro X Superlight.
// Protocol and onboard-memory layout follow libratbag (src/hidpp20.c).
// Classic script (not a module) so index.html also works when opened from disk.

const LONG_REPORT = 0x11;
const SW_ID = 0x0a;
const ONBOARD = 0x8100;

// CRC-16/CCITT-FALSE: the checksum the firmware stores in the last 2 bytes of each sector.
function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

const crcOk = (d) => crc16(d.subarray(0, d.length - 2)) === ((d[d.length - 2] << 8) | d[d.length - 1]);
const u16 = (hi, lo) => (hi << 8) | lo;

// Rough Li-ion discharge curve for mice that only report voltage (feature 0x1001).
const VOLT_CURVE = [[4150, 100], [4000, 85], [3900, 70], [3800, 50], [3750, 35], [3700, 20], [3650, 10], [3500, 0]];
function voltsToPercent(mv) {
  for (let i = 1; i < VOLT_CURVE.length; i++) {
    const [v1, p1] = VOLT_CURVE[i - 1], [v2, p2] = VOLT_CURVE[i];
    if (mv >= v2) return Math.round(Math.min(100, p2 + ((mv - v2) * (p1 - p2)) / (v1 - v2)));
  }
  return 0;
}

class Mouse {
  constructor(hid) {
    this.hid = hid;
    this.index = 0xff; // 0xff = wired; 1 = first device paired to a Lightspeed receiver
    this.features = {};
    this.pending = null;
    this.lock = Promise.resolve();
    hid.addEventListener('inputreport', (e) => this.onReport(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength)));
  }

  onReport(b) {
    const p = this.pending;
    if (!p || b[0] !== this.index) return;
    if ((b[1] === 0xff || b[1] === 0x8f) && b[2] === p.feat && b[3] === p.fn) p.reject(new Error(`HID++ error 0x${b[4].toString(16)}`));
    else if (b[1] === p.feat && b[2] === p.fn) p.resolve(b.slice(3));
  }

  // One request at a time: the mouse answers in order and we match replies by feature/function.
  call(feat, fn, params = [], timeout = 2000) {
    const run = this.lock.then(() => new Promise((resolve, reject) => {
      const msg = new Uint8Array(19);
      msg.set([this.index, feat, (fn << 4) | SW_ID]);
      msg.set(params, 3);
      const done = (f) => (v) => { clearTimeout(timer); this.pending = null; f(v); };
      const timer = setTimeout(done(reject), timeout, new Error('Mouse did not answer (asleep? move it and retry)'));
      this.pending = { feat, fn: msg[2], resolve: done(resolve), reject: done(reject) };
      this.hid.sendReport(LONG_REPORT, msg).catch(this.pending.reject);
    }));
    this.lock = run.catch(() => {});
    return run;
  }

  async feature(id) {
    if (!(id in this.features)) this.features[id] = (await this.call(0, 0, [id >> 8, id & 0xff]))[0];
    return this.features[id]; // 0 = not supported
  }

  async connect() {
    if (!this.hid.opened) await this.hid.open();
    for (const index of [0xff, 1]) {
      this.index = index;
      this.features = {};
      try {
        if (await this.feature(ONBOARD)) return;
      } catch { /* a receiver rejects index 0xff; try the paired mouse */ }
    }
    throw new Error('No mouse answered. Is it switched on? Move it and try again.');
  }

  async readSector(sector) {
    const out = new Uint8Array(this.size);
    for (let off = 0; off < this.size; off += 16) {
      const o = Math.min(off, this.size - 16); // firmware rejects reads past size-16
      out.set((await this.call(this.fi, 5, [sector >> 8, sector & 0xff, o >> 8, o & 0xff])).subarray(0, 16), o);
    }
    return out;
  }

  async writeSector(sector, data) {
    const crc = crc16(data.subarray(0, this.size - 2));
    data.set([crc >> 8, crc & 0xff], this.size - 2);
    await this.call(this.fi, 6, [sector >> 8, sector & 0xff, 0, 0, this.size >> 8, this.size & 0xff]);
    for (let off = 0; off < this.size; off += 16) {
      const chunk = new Uint8Array(16);
      chunk.set(data.subarray(off, off + 16));
      await this.call(this.fi, 7, chunk);
    }
    await this.call(this.fi, 8);
  }

  async load() {
    this.fi = await this.feature(ONBOARD);
    const d = await this.call(this.fi, 0);
    // Memory model 1, profile formats 1-5 are the layouts libratbag knows; anything else we won't touch.
    if (d[0] !== 1 || d[1] < 1 || d[1] > 5) throw new Error(`Unsupported profile format ${d[0]}/${d[1]}`);
    this.profileCount = d[3];
    this.size = u16(d[7], d[8]);
    if ((await this.call(this.fi, 2))[0] !== 1) await this.call(this.fi, 1, [1]); // onboard mode, so settings persist
    const cur = await this.call(this.fi, 4);
    this.sector = u16(cur[0], cur[1]); // 0x00nn = user profile, 0x01nn = factory (ROM) profile
    this.data = await this.readSector(this.sector);
    // Proves we read the right size/layout before we ever write anything back.
    if (!crcOk(this.data)) throw new Error('Profile checksum mismatch; refusing to edit');
    const dpi = [0, 1, 2, 3, 4].map((i) => this.data[3 + 2 * i] | (this.data[4 + 2 * i] << 8));
    return {
      reportRate: 1000 / Math.max(1, this.data[0]),
      dpi: dpi.map((v) => (v === 0xffff ? 0 : v)),
      activeDpi: (await this.call(this.fi, 11))[0],
      factoryProfile: this.sector >= 0x100,
    };
  }

  async save({ reportRate, dpi, activeDpi }) {
    const d = this.data.slice();
    d[0] = 1000 / reportRate;
    d[1] = activeDpi; // default DPI slot on power-up
    dpi.forEach((v, i) => {
      const old = d[3 + 2 * i] | (d[4 + 2 * i] << 8);
      if (v || (old && old !== 0xffff)) d.set([v & 0xff, v >> 8], 3 + 2 * i); // keep the firmware's own "unused" marker
    });
    let target = this.sector;
    if (target >= 0x100) target &= 0xff; // factory profile is read-only: save as the matching user profile
    await this.writeSector(target, d);
    if (target !== this.sector) await this.addToDirectory(target);
    await this.call(this.fi, 3, [target >> 8, target & 0xff]); // reload so changes apply now
    await this.call(this.fi, 12, [activeDpi]);
    this.sector = target;
    this.data = d;
  }

  // Sector 0 lists user profiles as [addr hi, addr lo, enabled, 0], ended by 0xffff.
  async addToDirectory(sector) {
    let dir = await this.readSector(0).catch(() => null);
    if (!dir || !crcOk(dir)) dir = new Uint8Array(this.size).fill(0xff);
    let i = 0;
    while (u16(dir[4 * i], dir[4 * i + 1]) !== 0xffff && u16(dir[4 * i], dir[4 * i + 1]) !== sector) i++;
    if (i >= this.profileCount) throw new Error('Profile directory full');
    if (u16(dir[4 * i], dir[4 * i + 1]) === 0xffff) dir.set([0xff, 0xff, 0, 0], 4 * i + 4);
    dir.set([sector >> 8, sector & 0xff, 1, 0], 4 * i);
    await this.writeSector(0, dir);
  }

  async battery() {
    let f;
    if ((f = await this.feature(0x1004))) { const r = await this.call(f, 1); return { percent: r[0], charging: r[2] >= 1 && r[2] <= 3 }; }
    if ((f = await this.feature(0x1000))) { const r = await this.call(f, 0); return { percent: r[0], charging: r[2] >= 1 && r[2] <= 3 }; }
    if ((f = await this.feature(0x1001))) {
      const r = await this.call(f, 0);
      const mv = u16(r[0], r[1]);
      return { percent: voltsToPercent(mv), mv, charging: !!(r[2] & 0x80) };
    }
    return null;
  }
}

globalThis.Hidpp = { Mouse, crc16, voltsToPercent };
