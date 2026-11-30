// NetworkSA as a live-scan analyzer in SoundBase. NetworkSA is a PoE box that puts a tinySA or RF Explorer on the
// show network; this plugin finds it by address and sweeps through it. The wire protocol is in driver/.

import { NetworkSAClient, readStatus } from './driver/networksa-client.js';

export const PRODUCT = 'plugin:networksa/networksa';

/** NetworkSA's fixed ports. Tests point these at a fake NetworkSA. */
export const ports = { http: 80, scpi: 5025 };

const MIN_POINTS = 2;
const MAX_POINTS = 1024;

// The analyzer on NetworkSA's USB jack, as its status page names it, and what that analyzer tunes. NetworkSA
// itself goes to 6 GHz.
function rangeOf(analyzer = '') {
  if (analyzer.startsWith('tinySA Ultra')) return { minFrequencyHz: 100_000, maxFrequencyHz: 6_000_000_000 };
  if (analyzer.startsWith('tinySA')) return { minFrequencyHz: 100_000, maxFrequencyHz: 960_000_000 };
  if (analyzer.startsWith('RF Explorer')) return { minFrequencyHz: 240_000_000, maxFrequencyHz: 960_000_000 };
  return { minFrequencyHz: 100_000, maxFrequencyHz: 6_000_000_000 };
}

const NO_ANALYZER = {
  id: 'no-analyzer',
  severity: 'critical',
  message: "NetworkSA has no analyzer on its USB jack, or this range is outside the analyzer's. " +
    'Plug a tinySA or RF Explorer into NetworkSA, or change the range.',
};

/**
 * NetworkSAs at the addresses in the plugin settings (NetworkSA.local by default). Asks each one's status page,
 * which changes nothing on the box, so it is safe to call every second.
 */
export async function discoverDevices(pluginConfig = {}) {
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

export function createSpectrumAnalyzerAdapter(device) {
  return new NetworkSAAdapter(device);
}

class NetworkSAAdapter {
  constructor(device) {
    this.host = hostOf(device);
    this.client = null;
    this.range = rangeOf();
    this.effective = null;
    this.sweeping = false;
    this.onFatal = null;      // assigned by the shell
    this.onWarnings = null;   // assigned by the shell (core 1.1)
  }

  async open() {
    const status = await readStatus(this.host, ports.http);
    if (!status) throw new Error(`No NetworkSA answers at ${this.host}. Check the address and that this computer can open http://${this.host}/`);
    this.range = rangeOf(status.status);
    this.client = new NetworkSAClient({ host: this.host, port: ports.scpi });
    this.client.onFatal = (err) => this.onFatal?.(err);
    await this.client.connect();
    const id = await this.client.identify();
    if (id.manufacturer !== 'MuffStuff') throw new Error(`${this.host} is not a NetworkSA (it says "${id.manufacturer} ${id.model}")`);
    this.onWarnings?.(status.status.startsWith('Nothing') ? [NO_ANALYZER] : []);
    return {
      capabilities: { ...this.range },
      identity: { manufacturer: 'MuffStuff', model: `NetworkSA with ${status.status}`, firmware: id.firmware },
    };
  }

  /** Clamp to what the analyzer tunes and NetworkSA's 2-1024 points, then report what NetworkSA settled on. */
  async applyConfig(cfg = {}) {
    const prev = this.effective ?? {};
    const clampHz = (v) => Math.min(this.range.maxFrequencyHz, Math.max(this.range.minFrequencyHz, v));
    let startHz = clampHz(isNum(cfg.startHz) ? cfg.startHz : (prev.startHz ?? 470_000_000));
    let stopHz = clampHz(isNum(cfg.stopHz) ? cfg.stopHz : (prev.stopHz ?? 608_000_000));
    if (stopHz <= startHz) stopHz = Math.min(this.range.maxFrequencyHz, startHz + 1_000_000);
    if (stopHz <= startHz) startHz = stopHz - 1_000_000;
    let pointCount = isNum(cfg.pointCount) ? cfg.pointCount
      : isNum(cfg.stepHz) && cfg.stepHz > 0 ? Math.floor((stopHz - startHz) / cfg.stepHz) + 1
        : (prev.pointCount ?? MAX_POINTS);
    pointCount = Math.min(MAX_POINTS, Math.max(MIN_POINTS, Math.round(pointCount)));
    const applied = await this.client.configure({ startHz, stopHz, pointCount });
    this.effective = {
      ...applied,
      // a tinySA sweeps about 1000 points/s plus setup; an RF Explorer is slower
      resolved: { sweepTimeMs: Math.round(1_000 + applied.pointCount * (this.range.maxFrequencyHz <= 960e6 ? 4 : 2)) },
    };
    return this.effective;
  }

  async startSweep(onTrace) {
    if (this.sweeping) return;
    this.sweeping = true;
    (async () => {
      let empty = false;
      while (this.sweeping) {
        try {
          const timeout = 5 * (this.effective?.resolved?.sweepTimeMs ?? 5_000) + 5_000;
          const dbm = await this.client.sweep(timeout);
          if (!this.sweeping) return;
          if (dbm.length === this.effective?.pointCount) {
            if (empty) { empty = false; this.onWarnings?.([]); }
            onTrace(dbm);
          } else {
            // nothing on USB, or a range the analyzer can't do: say so, keep trying
            if (!empty) { empty = true; this.onWarnings?.([NO_ANALYZER]); }
            await new Promise((r) => setTimeout(r, 1_000));
          }
        } catch (err) {
          if (this.sweeping) this.onFatal?.(err);
          return;
        }
      }
    })();
  }

  async stopSweep() {
    this.sweeping = false;
  }

  async close() {
    this.sweeping = false;
    this.client?.close();
    this.client = null;
  }
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function hostOf(device) {
  if (device.config?.host) return String(device.config.host).trim();
  const m = /^net:(.+)$/.exec(device.id ?? '');
  if (m) return m[1];
  throw new Error(`device ${device.id} has no address: set NetworkSA's address in its settings`);
}
