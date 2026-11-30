// A NetworkSA to test against: its status page over HTTP and its SCPI port, with a tinySA Ultra "plugged in"
// whose sweep carries one carrier a third of the way across the span.

import http from 'node:http';
import net from 'node:net';

export async function startFakeNetworkSA({ analyzer = 'tinySA Ultra' } = {}) {
  const state = { analyzer, start: 470e6, stop: 608e6, points: 0 };
  const sockets = new Set();

  const web = http.createServer((req, res) => {
    if (req.url !== '/api/status') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      name: 'rf-test', host: 'NetworkSA', label: 'Test rack', status: state.analyzer, version: 'fake1',
      sweeps: [{ start: state.start, stop: state.stop, points: 1024 }],
    }));
  });

  const points = () => state.points || (state.stop - state.start > 10e6 ? 450 : 101);
  const scpi = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        for (const raw of line.split(';')) {
          const c = raw.trim().replace(/^:/, '').toUpperCase();
          const [cmd, arg] = c.split(/\s+/);
          const out = (s) => socket.write(`${s}\n`);
          if (cmd === '*IDN?') out('MuffStuff,rf-dongle,rf-test,fake1');
          else if (cmd === '*OPC?') out('1');
          else if (cmd === 'FREQ:STAR?') out(state.start.toFixed(0));
          else if (cmd === 'FREQ:STOP?') out(state.stop.toFixed(0));
          else if (cmd === 'SWE:POIN?') out(String(points()));
          else if (cmd === 'FREQ:STAR' && Number(arg) > 0) state.start = Number(arg);
          else if (cmd === 'FREQ:STOP' && Number(arg) > 0) state.stop = Number(arg);
          else if (cmd === 'SWE:POIN' && Number(arg) >= 2 && Number(arg) <= 1024) state.points = Number(arg);
          else if (cmd === 'TRAC:DATA?') {
            if (state.analyzer.startsWith('Nothing')) { out(''); continue; }
            const n = points(), carrier = Math.round(n / 3);
            out(Array.from({ length: n }, (_, k) => (Math.abs(k - carrier) <= 1 ? -45 : -98 + (k % 3))).join(','));
          }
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
