// NetworkSA on the wire. Knows nothing about SoundBase.
//
// NetworkSA (https://tinytools.muffstuff.net/networksa) puts a USB spectrum analyzer (tinySA, RF Explorer) on the
// network. Two of its published interfaces are used here:
//   - HTTP GET /api/status: JSON with its name, firmware version and which analyzer is on its USB jack. Read-only,
//     no side effects, so discovery uses it.
//   - SCPI on TCP port 5025: the bench-analyzer subset rosterRF uses. One app at a time.
//       *IDN?                       -> MuffStuff,rf-dongle,<name>,<firmware>
//       :FREQ:STAR <hz> / :FREQ:STOP <hz> / :SWE:POIN <n>   (no reply; queries with ? reply with the value)
//       :INIT:IMM;*OPC?             -> sweeps once, then 1
//       :TRAC:DATA? TRACE1          -> -91.25,-90.50,... (dBm), empty if the sweep failed
//     Points are 2..1024; a frequency NetworkSA can't use is left unchanged, so the queries tell what took effect.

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
    const die = (err) => {
      const reason = err ?? new Error(`connection to NetworkSA at ${this.host} closed`);
      for (const { reject } of this.#pending.splice(0)) reject(reason);
      this.onFatal?.(reason);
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
    const [manufacturer, model, name, firmware] = (await this.query('*IDN?')).split(',');
    return { manufacturer, model, name, firmware };
  }

  /** Set the range and points, then read back what NetworkSA settled on. */
  async configure({ startHz, stopHz, pointCount }) {
    if (startHz !== undefined) this.send(`:FREQ:STAR ${Math.round(startHz)}`);
    if (stopHz !== undefined) this.send(`:FREQ:STOP ${Math.round(stopHz)}`);
    if (pointCount !== undefined) this.send(`:SWE:POIN ${Math.round(pointCount)}`);
    const [start, stop, points] = [
      await this.query(':FREQ:STAR?'),
      await this.query(':FREQ:STOP?'),
      await this.query(':SWE:POIN?'),
    ];
    return { startHz: Number(start), stopHz: Number(stop), pointCount: Number(points) };
  }

  /** One sweep in dBm, or [] when NetworkSA couldn't sweep (nothing on USB, out of the analyzer's range). */
  async sweep(timeoutMs) {
    await this.query(':INIT:IMM;*OPC?', timeoutMs);
    const reply = await this.query(':TRAC:DATA? TRACE1');
    return reply ? reply.split(',').map(Number) : [];
  }

  close() {
    this.onFatal = null; // a close we asked for is not a failure
    this.#socket?.destroy();
    this.#socket = null;
  }
}

/**
 * NetworkSA's status page, or null if what answers isn't a NetworkSA. Used by discovery: quick, silent, and
 * never throws. `httpPort` is 80 on a real unit; the tests run a fake on another port.
 */
export async function readStatus(host, httpPort = 80) {
  try {
    const res = await fetch(`http://${host}:${httpPort}/api/status`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
    if (!res.ok) return null;
    const s = await res.json();
    return typeof s?.version === 'string' && typeof s?.status === 'string' && 'sweeps' in s ? s : null;
  } catch {
    return null;
  }
}
