// NetworkSA as a live-scan analyzer in SoundBase. NetworkSA is a PoE box that puts a tinySA or RF Explorer on the
// show network; this plugin finds it by address and shows its sweep. NetworkSA serves rosterRF and one other app at a
// time, and runs one sweep for both: a change in SoundBase changes it on NetworkSA's page, and a change made there is
// followed here. The wire protocol is in driver/.

import { NetworkSAClient, readStatus, writeSweep } from './driver/networksa-client.js';

export const PRODUCT = 'plugin:networksa/networksa';

/** NetworkSA's fixed ports. Tests point these at a fake NetworkSA. */
export const ports = { http: 80, scpi: 5025 };

// The analyzer on NetworkSA's USB jack, as its status page names it, and what that analyzer tunes. NetworkSA
// itself goes to 6 GHz.
function rangeOf(analyzer = '') {
  if (analyzer.startsWith('tinySA Ultra')) return { minFrequencyHz: 100_000, maxFrequencyHz: 6_000_000_000 };
  if (analyzer.startsWith('tinySA')) return { minFrequencyHz: 100_000, maxFrequencyHz: 960_000_000 };
  if (analyzer.startsWith('RF Explorer')) return { minFrequencyHz: 240_000_000, maxFrequencyHz: 960_000_000 };
  return { minFrequencyHz: 100_000, maxFrequencyHz: 6_000_000_000 };
}

// NetworkSA's UHF sweep from its status page, in the shape applyConfig resolves. rbwHz is absent when it's auto.
function sweepOf(status) {
  const s = status.sweeps[0];
  const out = { startHz: s.start, stopHz: s.stop, pointCount: s.points };
  if (s.rbw > 0) out.rbwHz = s.rbw * 1000;
  return out;
}

const same = (a, b) => !!a && !!b && a.startHz === b.startHz && a.stopHz === b.stopHz && a.pointCount === b.pointCount
  && a.rbwHz === b.rbwHz;

const POINTS = [20, 40_001];                                      // what NetworkSA's UHF sweep takes
const RBWS_KHZ = [3, 10, 30, 100, 300, 600, 850];                 // and its RBWs (0 = auto); 850 on a tinySA Ultra only
const rbwsOf = (analyzer = '') => (analyzer.startsWith('tinySA Ultra') ? RBWS_KHZ : RBWS_KHZ.slice(0, -1));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// What SoundBase asked for, made into a sweep NetworkSA takes; a range or points it left out stay as NetworkSA has them.
// A step is turned into points here, not by the shell, which stops at 2000. A stop at or below the start gets 1 MHz.
function wanted(cfg, box, range, rbws) {
  const startHz = clamp(Math.round(isNum(cfg.startHz) ? cfg.startHz : box.startHz), range.minFrequencyHz, range.maxFrequencyHz - 1e6);
  const stopHz = clamp(Math.round(isNum(cfg.stopHz) ? cfg.stopHz : box.stopHz), startHz + 1e6, range.maxFrequencyHz);
  const points = isNum(cfg.stepHz) && cfg.stepHz > 0 ? (stopHz - startHz) / cfg.stepHz + 1
    : isNum(cfg.pointCount) ? cfg.pointCount : box.pointCount;
  const out = { startHz, stopHz, pointCount: clamp(Math.round(points), ...POINTS) };
  // The nearest RBW NetworkSA has. The shell sends SoundBase's whole setting and leaves auto out, so with a range and
  // no RBW it's auto; with no range at all (Live before anything was set) NetworkSA keeps its own.
  const rbw = isNum(cfg.rbwHz) && cfg.rbwHz > 0 ? cfg.rbwHz
    : isNum(cfg.startHz) || isNum(cfg.stopHz) ? null : box.rbwHz;
  if (rbw) out.rbwHz = rbws.reduce((x, y) => (Math.abs(y * 1000 - rbw) < Math.abs(x * 1000 - rbw) ? y : x)) * 1000;
  return out;
}

const NO_ANALYZER = {
  id: 'no-analyzer',
  severity: 'critical',
  message: "NetworkSA isn't sweeping: nothing on its USB jack, a range outside the analyzer's, or its serial bridge " +
    "(port 2323) in use. Plug a tinySA or RF Explorer into NetworkSA, or change the range here or on NetworkSA's page.",
};
// Why there's no sweep: NetworkSA isn't answering, another app has it, or it answers but SCPI failed (err says how).
const away = (host, status, err) => (!status
  ? { id: 'reconnecting', severity: 'warning',
      message: `NetworkSA at ${host} isn't answering. SoundBase keeps trying and carries on when it's back.` }
  : status.app
    ? { id: 'in-use', severity: 'warning',
        message: `NetworkSA at ${host} is in use by ${status.app}. It serves rosterRF and one other app at a time; SoundBase carries on when that app closes.` }
    : { id: 'no-sweep', severity: 'warning',
        message: `NetworkSA at ${host} answers, but SoundBase couldn't sweep with it (${err?.message ?? 'no reason given'}). SoundBase keeps trying.` });
const notChanged = (host, why) => ({
  id: 'not-changed',
  severity: 'warning',
  message: `NetworkSA kept its own settings: ${why}. You can also change them on NetworkSA's page, http://${host}/`,
});

// The plugin settings as last pushed. An adapter is made with the settings of its moment; a password entered after
// that arrives here, through discovery, which the host keeps calling.
let settings = {};

/**
 * NetworkSAs at the addresses in the plugin settings (NetworkSA.local by default). Asks each one's status page,
 * which changes nothing on the box, so it is safe to call every second.
 */
export async function discoverDevices(pluginConfig = {}) {
  settings = pluginConfig;
  const hosts = String(pluginConfig.addresses || 'NetworkSA.local')
    .split(',').map((h) => h.trim()).filter(Boolean);
  const found = await Promise.all(hosts.map(async (host) => {
    const s = await readStatus(host, ports.http);
    if (!s) return null;
    return {
      id: `net:${host}`,                      // stable: the address and nothing else
      name: `NetworkSA ${s.label || s.name || ''} (${host})`.replace(/\s+/g, ' '),
      product: PRODUCT,
      transport: { kind: 'network', host, port: ports.scpi },
    };
  }));
  return found.filter(Boolean);
}

export function createSpectrumAnalyzerAdapter(device, pluginConfig = {}) {
  settings = pluginConfig;
  return new NetworkSAAdapter(device);
}

class NetworkSAAdapter {
  constructor(device) {
    this.host = hostOf(device);
    this.client = null;
    this.range = rangeOf();
    this.rbws = rbwsOf();
    this.box = null;          // NetworkSA's sweep, as its page last said
    this.sent = null;         // the range and points last sent over SCPI
    this.sweeping = false;
    this.run = 0;             // which sweep loop is the live one: a stop and start can't leave two going
    this.asked = null;        // a refused change worth trying again: { cfg, status, password } (see applyConfig)
    this.applying = Promise.resolve();   // changes go one at a time, in the order asked
    this.warnings = { analyzer: false, refused: null, away: null };   // away: a warning from away(), or null
    this.onWarnings = null;         // assigned by the shell (core 1.1)
    this.onEffectiveConfig = null;  // assigned by the shell (SpectrumAnalyzer 1.1)
  }

  // The SCPI port is taken only while SoundBase sweeps: NetworkSA serves one app besides rosterRF.
  async open() {
    const status = await this.read();
    if (!status) throw new Error(`No NetworkSA answers at ${this.host}. Check the address and that this computer can open http://${this.host}/`);
    return {
      capabilities: { ...this.range, rbwHz: this.rbws.map((k) => k * 1000) },
      identity: { manufacturer: 'MuffStuff', model: `NetworkSA with ${status.status}`, firmware: status.version },
    };
  }

  async read() {
    const status = await readStatus(this.host, ports.http);
    if (status) {
      this.range = rangeOf(status.status);
      this.rbws = rbwsOf(status.status);
      this.box = sweepOf(status);
      if (!this.sweeping) this.warn({ analyzer: status.status.startsWith('Nothing') });   // while Live, the traces say
    }
    return status;
  }

  // A connection to NetworkSA's SCPI port. One that drops (NetworkSA restarting, a cable out, another app on it) is
  // not a failure: the sweep loop tries again until it's back.
  async connect() {
    const client = new NetworkSAClient({ host: this.host, port: ports.scpi });
    client.onFatal = () => { if (this.client === client) this.client = null; };
    try {
      await client.connect();
      const id = await client.identify();
      if (id.manufacturer !== 'MuffStuff') throw new Error(`${this.host} is not a NetworkSA (it says "${id.manufacturer} ${id.model}")`);
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  /**
   * Changes NetworkSA's sweep (for every app on it) to what SoundBase asked for, then answers with what it sweeps.
   * One at a time: a retry from the sweep loop can't land after a newer change. `retry` is this.asked as it was when
   * the loop chose to try again; anything asked since replaces it.
   */
  applyConfig(cfg = {}, retry = null) {
    const go = () => (retry && this.asked !== retry ? this.effective() : this.#apply(cfg));
    return (this.applying = this.applying.then(go, go));
  }

  async #apply(cfg) {
    this.asked = null;
    await this.read();
    const want = wanted(cfg, this.box, this.range, this.rbws);
    let refused = null;
    if (!same(want, this.box)) {
      const password = String(settings.password ?? '');
      const res = await writeSweep(this.host, ports.http, want, password);
      const mhz = (hz) => hz / 1e6;                              // in the plugin log, which the user can open
      console.log(`NetworkSA ${this.host}: ${res.ok ? 'set to' : `kept its settings (${res.status} ${res.text}), asked for`} `
        + `${mhz(want.startHz)}-${mhz(want.stopHz)} MHz, ${want.pointCount} points, RBW ${want.rbwHz ? want.rbwHz / 1e3 + ' kHz' : 'auto'}`);
      // Worth trying again after a trace: another app had it (409), it didn't answer (0), or a password (401), once
      // the one in the settings has changed. Not a range or points it won't take (400).
      if ([0, 401, 409].includes(res.status)) this.asked = { cfg, status: res.status, password };
      if (res.ok) await this.read();
      else refused = res.status === 401
        ? (password ? 'its password is not the one in the NetworkSA plugin settings' : 'it has a password; enter it in the NetworkSA plugin settings')
        : res.text || (res.status ? `it answered HTTP ${res.status}` : 'it did not answer');   // 409: "in use by <the app>"
    }
    this.warn({ refused });
    return this.effective();
  }

  effective() {
    // a tinySA Ultra sweeps about 500 points/s at 33 kHz RBW or wider, slower when narrower (auto RBW follows the
    // step); the analyzers that stop at 960 MHz (tinySA, RF Explorer) take about twice as long. A guess for SoundBase's
    // display and our timeout, not a promise.
    const step = (this.box.stopHz - this.box.startHz) / (this.box.pointCount - 1);
    const perPoint = (this.range.maxFrequencyHz <= 960e6 ? 4 : 2) * Math.max(1, 100e3 / 3 / (this.box.rbwHz ?? step));
    return { ...this.box, resolved: { sweepTimeMs: Math.round(1_000 + this.box.pointCount * perPoint) } };
  }

  warn(change) {
    Object.assign(this.warnings, change);
    const { analyzer, refused, away: gone } = this.warnings, out = [];
    if (gone) out.push(gone);
    if (analyzer) out.push(NO_ANALYZER);
    if (refused) out.push(notChanged(this.host, refused));
    this.onWarnings?.(out);
  }

  async startSweep(onTrace) {
    if (this.sweeping) return;
    this.sweeping = true;
    const run = ++this.run, live = () => this.sweeping && this.run === run;
    (async () => {
      while (live()) {
        try {
          if (!this.client) {
            const client = await this.connect();
            if (!live()) { client.close(); return; }                // stopped (or restarted) meanwhile
            this.client = client;
            this.sent = null;
          }
          // Follow NetworkSA's page: a change there labels the traces from the next one on.
          const before = this.box;
          await this.read();
          if (!live()) return;                                    // stopped (or restarted) during the read
          if (!same(before, this.box)) this.onEffectiveConfig?.(this.effective());
          if (!same(this.sent, this.box)) {
            this.client.setRange(this.box);
            this.sent = { ...this.box };
          }
          // NetworkSA answers once its next whole sweep is done (rosterRF's quick sweeps can hold it up a little)
          const dbm = await this.client.sweep(2 * this.effective().resolved.sweepTimeMs + 30_000);
          if (!live()) return;
          this.warn({ analyzer: dbm.length === 0, away: null });
          // a trace of the range that was sent; one from before a change SoundBase just made is dropped
          if (same(this.sent, this.box) && dbm.length === this.box.pointCount) onTrace(dbm);
          else if (!dbm.length) await new Promise((r) => setTimeout(r, 1_000));   // nothing to sweep with: try again soon
          await this.#tryAgain();                                 // SoundBase has NetworkSA now
        } catch (err) {
          // NetworkSA went away or turned SoundBase away: say which, and try again every 2 s until SoundBase stops
          if (!live()) return;                                  // stopped: stopSweep has closed the connection
          this.client?.close();
          this.client = null;
          const status = await readStatus(this.host, ports.http);
          if (live()) this.warn({ away: away(this.host, status, err) });
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    })();
  }

  // A change NetworkSA refused, tried again (see applyConfig): a password refusal only once the password has changed.
  async #tryAgain() {
    const a = this.asked;
    if (a && (a.status !== 401 || String(settings.password ?? '') !== a.password)) {
      this.onEffectiveConfig?.(await this.applyConfig(a.cfg, a));
    }
  }

  async stopSweep() {                // and give NetworkSA's place back, for another app
    this.sweeping = false;
    this.client?.close();
    this.client = null;
    this.warn({ away: null, analyzer: false });   // the traces said; with none coming, neither is known now
  }

  async close() {
    await this.stopSweep();
  }
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function hostOf(device) {
  if (device.config?.host) return String(device.config.host).trim();
  const m = /^net:(.+)$/.exec(device.id ?? '');
  if (m) return m[1];
  throw new Error(`device ${device.id} has no address: set NetworkSA's address in its settings`);
}
