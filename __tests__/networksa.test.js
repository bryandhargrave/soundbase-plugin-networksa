// The plugin under the real shell, against a fake NetworkSA (driver/fake-networksa.js): discovery, changing
// NetworkSA's sweep and following a change made elsewhere, sweeps, no analyzer, NetworkSA restarting, and another
// app on it.

import test from 'node:test';
import net from 'node:net';
import assert from 'node:assert/strict';
import { runPlugin, SoundBasePlugin } from '@soundbase/plugin-shell';
import { startFakeNetworkSA } from '../driver/fake-networksa.js';
import { PRODUCT, ports, createSpectrumAnalyzerAdapter, discoverDevices } from '../adapter.js';

const box = await startFakeNetworkSA();
ports.http = box.httpPort;
ports.scpi = box.scpiPort;
const DEVICE_ID = 'net:127.0.0.1';
const DEVICE = `/devices/${encodeURIComponent(DEVICE_ID)}`;

class Plugin extends SoundBasePlugin {
  async discoverDevices() { return discoverDevices(this.config); }
  createSpectrumAnalyzerAdapter(device) { return createSpectrumAnalyzerAdapter(device, this.config); }
}
const handle = await runPlugin(Plugin, {
  manifestPath: new URL('../soundbase-plugin.json', import.meta.url),
  handleSignals: false,
});
const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const device = async () => (await request('GET', '/devices')).body.devices.find((d) => d.id === DEVICE_ID);
const until = async (what, ok) => {
  let v;
  for (let end = Date.now() + 5_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    v = await what();
    if (ok(v)) return v;
  }
  return v;
};
await request('PUT', '/config', { values: { addresses: '127.0.0.1' } });

test.after(async () => { await handle.close(); await box.close(); });

test('discovery finds NetworkSA from its status page', async () => {
  const d = await device();
  assert.ok(d);
  assert.equal(d.product, PRODUCT);
  assert.match(d.name, /NetworkSA Test rack \(127\.0\.0\.1\)/);
});

test('an address with no NetworkSA is an empty result, not an error', async () => {
  assert.deepEqual(await discoverDevices({ addresses: '127.0.0.1:1, 192.0.2.1' }), []);
});

test('a sweep arrives with NetworkSA\'s geometry and the carrier in place', async (t) => {
  await request('POST', `${DEVICE}/sweep/start`);
  t.after(() => request('POST', `${DEVICE}/sweep/stop`));
  const trace = await until(async () => (await request('GET', `${DEVICE}/trace`)).body, (tr) => tr?.amplitudesDbm?.length);
  assert.equal(trace.amplitudesDbm.length, 1024);
  assert.equal(trace.startHz, 470e6);
  const peak = trace.amplitudesDbm.indexOf(Math.max(...trace.amplitudesDbm));
  assert.ok(Math.abs(peak - Math.round(1024 / 3)) <= 1, `carrier at ${peak}`);
  assert.deepEqual(box.state.box, { start: 470e6, stop: 608e6, points: 1024, rbw: 100 }, 'Live with nothing set in SoundBase changed nothing, RBW included');
});

const HOME = { start: 470e6, stop: 608e6, points: 1024, rbw: 100 };
const configure = (cfg) => request('POST', `${DEVICE}/configuration`, cfg);
const warnings = async () => (await device()).status.warnings?.map((w) => w.id) ?? [];

test("a change in SoundBase changes NetworkSA's sweep, for every app on it", async (t) => {
  t.after(() => { box.state.box = { ...HOME }; });
  const { status, body } = await configure({ startHz: 500e6, stopHz: 700e6, pointCount: 401, rbwHz: 25e3 });
  assert.equal(status, 200);
  assert.deepEqual(box.state.box, { start: 500e6, stop: 700e6, points: 401, rbw: 30 }, 'the nearest RBW NetworkSA has');
  assert.deepEqual([body.startHz, body.stopHz, body.pointCount, body.rbwHz], [500e6, 700e6, 401, 30e3]);
  assert.deepEqual(await warnings(), []);
  assert.deepEqual((await device()).capabilities?.rbwHz, [3e3, 10e3, 30e3, 100e3, 300e3, 600e3, 850e3], "NetworkSA's RBWs to pick from");
});

test("a step is made into points here, past the shell's 2000, and auto RBW is auto", async (t) => {
  t.after(() => { box.state.box = { ...HOME }; });
  const { body } = await configure({ startHz: 470e6, stopHz: 865e6, stepHz: 25e3, rbwHz: null });
  assert.deepEqual(box.state.box, { start: 470e6, stop: 865e6, points: 15_801, rbw: 0 });
  assert.equal(body.pointCount, 15_801);
  assert.equal(body.rbwHz, undefined);
});

test('a NetworkSA with a password keeps its settings and says why, until the plugin has the password', async (t) => {
  t.after(async () => {
    await request('POST', `${DEVICE}/sweep/stop`);
    box.state.pass = '';
    box.state.box = { ...HOME };
    await request('PUT', '/config', { values: { addresses: '127.0.0.1', password: '' } });
    await device();                                   // so the plugin has the empty password too
  });
  box.state.pass = 'pw';
  const { body } = await configure({ startHz: 500e6, stopHz: 700e6, pointCount: 401, rbwHz: 100e3 });
  assert.deepEqual(box.state.box, HOME);
  assert.equal(body.startHz, 470e6, "SoundBase is told what NetworkSA still sweeps");
  const w = (await device()).status.warnings;
  assert.deepEqual(w.map((x) => x.id), ['not-changed']);
  assert.match(w[0].message, /password/);
  await request('PUT', '/config', { values: { addresses: '127.0.0.1', password: 'pw' } });
  await device();                                     // discovery, as the host keeps doing, carries the new settings
  await request('POST', `${DEVICE}/sweep/start`);     // the refused change is made with no new one from SoundBase
  await until(async () => box.state.box.start, (x) => x === 500e6);
  assert.equal(box.state.box.start, 500e6);
  assert.deepEqual(await until(warnings, (x) => x.length === 0), []);
});

test('a plain tinySA is never asked for 850 kHz, which only the Ultra has', async (t) => {
  t.after(() => { box.state.analyzer = 'tinySA Ultra'; box.state.box = { ...HOME }; });
  box.state.analyzer = 'tinySA';
  await configure({ startHz: 500e6, stopHz: 700e6, pointCount: 401, rbwHz: 850e3 });
  assert.equal(box.state.box.rbw, 600);
  box.state.analyzer = 'tinySA Ultra';
  await configure({ startHz: 500e6, stopHz: 700e6, pointCount: 401, rbwHz: 850e3 });
  assert.equal(box.state.box.rbw, 850);
});

test("a change on NetworkSA's page is followed: the traces after it carry the new range", async (t) => {
  await request('POST', `${DEVICE}/sweep/start`);
  t.after(() => { box.state.box = { start: 470e6, stop: 608e6, points: 1024, rbw: 100 }; return request('POST', `${DEVICE}/sweep/stop`); });
  box.state.box = { start: 470e6, stop: 865e6, points: 15_801, rbw: 100 };
  const trace = await until(async () => (await request('GET', `${DEVICE}/trace`)).body, (tr) => tr?.pointCount === 15_801);
  assert.equal(trace.pointCount, 15_801);
  assert.equal(trace.stopHz, 865e6);
  assert.equal(trace.amplitudesDbm.length, 15_801);
  const { start, stop, points } = box.state.apps.at(-1);
  assert.deepEqual({ start, stop, points }, { start: 470e6, stop: 865e6, points: 15_801 }, 'NetworkSA was asked for its own range');
});

test('nothing on NetworkSA\'s USB jack is a critical warning, gone when an analyzer is back', async (t) => {
  await request('POST', `${DEVICE}/sweep/start`);
  t.after(() => { box.state.analyzer = 'tinySA Ultra'; return request('POST', `${DEVICE}/sweep/stop`); });
  box.state.analyzer = 'Nothing on USB';
  const ids = async () => (await device()).status.warnings?.map((w) => w.id) ?? [];
  assert.deepEqual(await until(ids, (w) => w.includes('no-analyzer')), ['no-analyzer']);
  box.state.analyzer = 'tinySA Ultra';
  assert.deepEqual(await until(ids, (w) => !w.length), []);
});

test('NetworkSA restarting is a warning, not a failure, and the sweep carries on when it is back', async (t) => {
  await request('POST', `${DEVICE}/sweep/start`);
  t.after(() => { box.state.down = false; box.state.box = { start: 470e6, stop: 608e6, points: 1024, rbw: 100 }; return request('POST', `${DEVICE}/sweep/stop`); });
  box.state.down = true;
  box.dropConnections();
  const d = await until(device, (x) => x?.status?.warnings?.some((w) => w.id === 'reconnecting'));
  assert.ok(d.status.warnings.some((w) => w.id === 'reconnecting'), 'says it is reconnecting');
  assert.notEqual(d.status.status, 'failed');
  box.state.box = { start: 470e6, stop: 700e6, points: 555, rbw: 100 };   // it came back with other settings
  box.state.down = false;
  const trace = await until(async () => (await request('GET', `${DEVICE}/trace`)).body, (tr) => tr?.pointCount === 555);
  assert.equal(trace.amplitudesDbm.length, 555, 'traces again, in what NetworkSA sweeps now');
  assert.deepEqual((await device()).status.warnings ?? [], []);
});

test("with rosterRF and another app on NetworkSA, SoundBase waits, says who has it, and makes its change when that app has gone", async (t) => {
  const scpi = (from, lines) => new Promise((ok, fail) => {
    const sock = net.connect({ host: '127.0.0.1', port: box.scpiPort, localAddress: from }, () => { sock.write(lines.map((l) => l + '\n').join('')); ok(sock); });
    sock.once('error', fail);
    sock.on('data', () => {});
  });
  const roster = await scpi('127.0.0.1', ['*IDN?', '*CLS', ':INIT:CONT OFF', ':FORM ASC', ':FORM:TRAC:DATA ASC']);
  const other = await scpi('127.0.0.2', [':SWE:POIN 501']).catch(() => null);   // another address: not on macOS
  if (!other) { roster.destroy(); t.skip('no 127.0.0.2 on this computer'); return; }
  other.on('error', () => {});
  t.after(() => { roster.destroy(); other.destroy(); box.state.box = { ...HOME }; return request('POST', `${DEVICE}/sweep/stop`); });
  await until(async () => box.state.apps.some((a) => a.kind === 'app'), Boolean);

  await request('POST', `${DEVICE}/sweep/start`);
  const w = await until(async () => (await device()).status.warnings ?? [], (x) => x.some((y) => y.id === 'in-use'));
  assert.match(w.find((y) => y.id === 'in-use').message, /in use by 127\.0\.0\.2/);
  await configure({ startHz: 500e6, stopHz: 700e6, pointCount: 401, rbwHz: 100e3 });
  assert.deepEqual(box.state.box, HOME, 'NetworkSA kept its settings');
  assert.match((await device()).status.warnings.find((y) => y.id === 'not-changed').message, /in use by 127\.0\.0\.2/);

  other.destroy();                                        // that app closes: SoundBase gets NetworkSA, and makes its change
  const trace = await until(async () => (await request('GET', `${DEVICE}/trace`)).body, (tr) => tr?.pointCount === 401);
  assert.deepEqual(box.state.box, { start: 500e6, stop: 700e6, points: 401, rbw: 100 });
  assert.equal(trace.amplitudesDbm.length, 401);
  assert.deepEqual(await until(warnings, (x) => !x.includes('in-use')), []);
  assert.ok(!roster.destroyed && box.state.apps.find((a) => a.socket.remotePort === roster.localPort)?.kind === 'rosterRF', 'rosterRF stayed on');

  await request('POST', `${DEVICE}/sweep/stop`);           // stopping gives NetworkSA's place back
  assert.equal(await until(async () => (await fetch(`http://127.0.0.1:${box.httpPort}/api/status`).then((r) => r.json())).app, (a) => a === ''), '');
});

test('a stop at or below the start gets 1 MHz, not a 1 Hz sweep', async (t) => {
  t.after(() => { box.state.box = { ...HOME }; });
  await configure({ startHz: 600e6, stopHz: 500e6, pointCount: 101 });
  assert.deepEqual([box.state.box.start, box.state.box.stop], [600e6, 601e6]);
});

test('a quick stop and start leaves one connection, and stopping gives NetworkSA back', async () => {
  const mine = () => box.state.apps.filter((a) => a.kind === 'app' && !a.socket.destroyed).length;
  await request('POST', `${DEVICE}/sweep/start`);
  await request('POST', `${DEVICE}/sweep/stop`);
  await request('POST', `${DEVICE}/sweep/start`);
  await until(async () => (await request('GET', `${DEVICE}/trace`)).body, (tr) => tr?.pointCount === 1024);
  await new Promise((r) => setTimeout(r, 2_500));         // past any retry of the first loop
  assert.equal(mine(), 1);
  await request('POST', `${DEVICE}/sweep/stop`);
  assert.equal(await until(async () => mine(), (n) => n === 0), 0);
});

test('nothing on USB is said before Live, and cleared when an analyzer is plugged in', async (t) => {
  t.after(() => { box.state.analyzer = 'tinySA Ultra'; });
  box.state.analyzer = 'Nothing on USB';
  await configure({});
  assert.deepEqual(await warnings(), ['no-analyzer']);
  box.state.analyzer = 'tinySA Ultra';
  await configure({});
  assert.deepEqual(await warnings(), []);
});
