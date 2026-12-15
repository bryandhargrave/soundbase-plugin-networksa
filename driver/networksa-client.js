// NetworkSA on the wire. Knows nothing about SoundBase.
//
// NetworkSA (https://tinytools.muffstuff.net/networksa) puts a USB spectrum analyzer (tinySA, RF Explorer) on the
// network. Two of its published interfaces are used here:
//   - HTTP GET /api/status: JSON with its name, firmware version, which analyzer is on its USB jack, and its UHF
//     sweep (sweeps[0]: start, stop, points, rbw in kHz, 0 = auto) as set on its page. Read-only, no side effects.
//   - SCPI on TCP port 5025: the bench-analyzer subset rosterRF uses. It serves rosterRF and one other app at a time,
//     and closes the connection of another (/api/status "app" names the one it serves).
//       *IDN?                       -> MuffStuff,rf-dongle,<name>,<firmware>
//       :FREQ:STAR <hz> / :FREQ:STOP <hz> / :SWE:POIN <n>   the part of NetworkSA's sweep this app wants, and how
//                                      many points; they change nothing on the box
//       :INIT:IMM;*OPC?             -> 1, once NetworkSA's next whole sweep is done
//       :TRAC:DATA? TRACE1          -> -91.25,-90.50,... (dBm), empty if there was nothing to sweep with

import net from 'node:net';

const CONNECT_TIMEOUT_MS = 3_000;
const STATUS_TIMEOUT_MS = 1_500;

export class NetworkSAClient {
  #socket = null;
  #buffered = '';
  #pending = [];

  constructor({ host, port }) {
    this.host = host;
    this.port = port;
    /** set by the adapter; called when the connection dies unprompted */
    this.onFatal = null;
  }

  async connect() {
    this.#socket = await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`NetworkSA at ${this.host} did not answer on port ${this.port} within 3 s`));
      }, CONNECT_TIMEOUT_MS);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 5_000);
        resolve(socket);
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    this.#socket.setEncoding('ascii');
    this.#socket.on('data', (chunk) => this.#consume(chunk));
    const die = (err) => {                    // once: an error is followed by a close
      const reason = err ?? new Error(`connection to NetworkSA at ${this.host} closed`);
      for (const { reject, timer } of this.#pending.splice(0)) { clearTimeout(timer); reject(reason); }
      const fatal = this.onFatal;
      this.onFatal = null;
      fatal?.(reason);
    };
    this.#socket.on('error', die);
    this.#socket.on('close', () => die(null));
  }

  #consume(chunk) {
    this.#buffered += chunk;
    let i;
    while ((i = this.#buffered.indexOf('\n')) >= 0) {
      const line = this.#buffered.slice(0, i).trim();
      this.#buffered = this.#buffered.slice(i + 1);
      const waiter = this.#pending.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      }
    }
  }

  /** Commands with no reply. */
  send(line) {
    if (!this.#socket || this.#socket.destroyed) throw new Error(`not connected to NetworkSA at ${this.host}`);
    this.#socket.write(`${line}\n`);
  }

  /** A query: one line out, one line back. */
  query(line, timeoutMs = 5_000) {
    if (!this.#socket || this.#socket.destroyed) {
      return Promise.reject(new Error(`not connected to NetworkSA at ${this.host}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.#pending.findIndex((p) => p.timer === timer);
        if (i >= 0) this.#pending.splice(i, 1);
        reject(new Error(`NetworkSA did not answer "${line}" within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.#pending.push({ resolve, reject, timer });
      this.#socket.write(`${line}\n`);
    });
  }

  async identify() {
    const [manufacturer, model] = (await this.query('*IDN?')).split(',');
    return { manufacturer, model };
  }

  /** The range and points this app's traces come in. */
  setRange({ startHz, stopHz, pointCount }) {
    this.send(`:FREQ:STAR ${Math.round(startHz)};:FREQ:STOP ${Math.round(stopHz)};:SWE:POIN ${Math.round(pointCount)}`);
  }

  /** One sweep in dBm, or [] when NetworkSA couldn't sweep (nothing on USB, out of the analyzer's range). */
  async sweep(timeoutMs) {
    await this.query(':INIT:IMM;*OPC?', timeoutMs);
    const reply = await this.query(':TRAC:DATA? TRACE1', 15_000);     // the sweep is done: only sending it is left
    return reply ? reply.split(',').map(Number) : [];
  }

  close() {
    this.onFatal = null; // a close we asked for is not a failure
    this.#socket?.destroy();
    this.#socket = null;
  }
}

/**
 * Set NetworkSA's UHF sweep, as its page does (for every app on it). rbwHz absent is auto. A NetworkSA with a
 * password needs it. Resolves { ok, status, text }: status 401 is a missing or wrong password, 0 no answer.
 */
export async function writeSweep(host, httpPort, { startHz, stopHz, pointCount, rbwHz }, password = '') {
  const q = `view=0&start=${startHz}&stop=${stopHz}&points=${pointCount}&rbw=${rbwHz ? Math.round(rbwHz / 1000) : 0}`;
  try {
    const res = await fetch(`http://${host}:${httpPort}/api/sweep?${q}`, {
      method: 'POST',
      headers: { 'X-Box': '1', 'X-Pass': password, 'X-App': 'SoundBase' },   // X-App: refused while another app has it
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS * 2),
    });
    return { ok: res.ok, status: res.status, text: (await res.text()).trim() };
  } catch {
    return { ok: false, status: 0, text: '' };
  }
}

/**
 * NetworkSA's status page, or null if what answers isn't a NetworkSA (or nothing does). Quick, silent, and
 * never throws: discovery asks it every second. `httpPort` is 80 on a real unit; the tests run a fake on another port.
 */
export async function readStatus(host, httpPort = 80) {
  try {
    const res = await fetch(`http://${host}:${httpPort}/api/status`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
    if (!res.ok) return null;
    const s = await res.json();
    return typeof s?.version === 'string' && typeof s?.status === 'string' && s.sweeps?.[0]?.points > 0 ? s : null;
  } catch {
    return null;
  }
}
