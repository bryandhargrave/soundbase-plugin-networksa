// A NetworkSA to test against: its status page over HTTP and its SCPI port, with a tinySA Ultra "plugged in"
// whose sweep carries one carrier a third of the way across each app's range. state.box is the UHF sweep as set on
// its page; each app's :FREQ:STAR/:FREQ:STOP/:SWE:POIN pick its part of it. Like the real one it serves rosterRF
// (known by its opening) and one other app, and closes the connection of another.

const ROSTER = ['*IDN?', '*CLS', ':INIT:CONT OFF', ':FORM ASC', ':FORM:TRAC:DATA ASC'];
const v4 = (a = '') => a.replace(/^::ffff:/, '');

import http from 'node:http';
import net from 'node:net';

export async function startFakeNetworkSA({ analyzer = 'tinySA Ultra' } = {}) {
  const state = { analyzer, box: { start: 470e6, stop: 608e6, points: 1024, rbw: 100 }, apps: [], pass: '', down: false };   // down: restarting, answers nothing
  const sockets = new Set();
  const holder = () => state.apps.find((a) => a.kind === 'app' && !a.socket.destroyed);

  const web = http.createServer((req, res) => {
    if (state.down) { req.socket.destroy(); return; }
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/sweep') {      // as the real one checks it
      if (!req.headers['x-box'] || (req.headers['x-pass'] ?? '') !== state.pass) { res.writeHead(401).end('wrong or missing password'); return; }
      const app = holder();
      if (req.headers['x-app'] && app && app.who !== v4(req.socket.remoteAddress)) { res.writeHead(409).end(`in use by ${app.who}`); return; }
      const q = Object.fromEntries(url.searchParams), c = { ...state.box };
      for (const k of ['start', 'stop', 'points', 'rbw']) if (k in q) c[k] = Number(q[k]);
      if (!(c.start > 0 && c.start < c.stop && c.stop <= 6e9 && c.points >= 20 && c.points <= 40_001)
          || ![0, 3, 10, 30, 100, 300, 600, 850].includes(c.rbw)) { res.writeHead(400).end('bad sweep'); return; }
      state.box = c;
      res.writeHead(200).end('ok');
      return;
    }
    if (url.pathname !== '/api/status') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      name: 'rf-test', host: 'NetworkSA', label: 'Test rack', status: state.analyzer, version: 'fake1',
      sweeps: [{ ...state.box, lna: 0 }], app: holder()?.who ?? '',
    }));
  });

  const scpi = net.createServer((socket) => {
    if (state.down) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const app = { points: 101, kind: 'unsure', step: 0, who: v4(socket.remoteAddress), socket };
    state.apps.push(app);
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        for (const raw of line.split(';')) {
          if (app.kind === 'unsure') {
            if (raw.trim().toUpperCase() === ROSTER[app.step]) { if (++app.step === ROSTER.length) app.kind = 'rosterRF'; }
            else if (holder()) { socket.destroy(); return; }
            else app.kind = 'app';
          }
          const c = raw.trim().replace(/^:/, '').toUpperCase();
          const [cmd, arg] = c.split(/\s+/);
          const out = (s) => socket.write(`${s}\n`);
          if (cmd === '*IDN?') out('MuffStuff,rf-dongle,rf-test,fake1');
          else if (cmd === '*OPC?') out('1');
          else if (cmd === 'FREQ:STAR') app.start = Number(arg);
          else if (cmd === 'FREQ:STOP') app.stop = Number(arg);
          else if (cmd === 'SWE:POIN' && Number(arg) >= 2 && Number(arg) <= 40_001) app.points = Number(arg);
          else if (cmd === 'TRAC:DATA?') {
            if (state.analyzer.startsWith('Nothing')) { out(''); continue; }
            const n = app.points, carrier = Math.round(n / 3);
            out(Array.from({ length: n }, (_, k) => (Math.abs(k - carrier) <= 1 ? -45 : -98 + (k % 3))).join(','));
          } else if (cmd.endsWith('?')) out('0');
        }
      }
    });
  });

  await Promise.all([
    new Promise((r) => web.listen(0, '127.0.0.1', r)),
    new Promise((r) => scpi.listen(0, '127.0.0.1', r)),
  ]);
  return {
    httpPort: web.address().port,
    scpiPort: scpi.address().port,
    state,
    dropConnections() { for (const s of sockets) s.destroy(); },
    async close() {
      for (const s of sockets) s.destroy();
      await Promise.all([new Promise((r) => web.close(r)), new Promise((r) => scpi.close(r))]);
    },
  };
}
