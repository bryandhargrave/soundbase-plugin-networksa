# NetworkSA for SoundBase

Live scan in SoundBase Desktop from a [NetworkSA](https://tinytools.muffstuff.net/networksa): the PoE box that puts
a tinySA or RF Explorer on the show network. Install the plugin, give it NetworkSA's address, and NetworkSA shows up
in SoundBase's live-scan picker beside the built-in analyzers. Its sweeps draw on the plot, feed the waterfall and
steer the coordination.

## Use it

1. In SoundBase Desktop, open **Plugins** (the icon beside Upgrade) and install **NetworkSA**.
2. In the plugin's **Settings**, enter NetworkSA's address (in the header of NetworkSA's own page, e.g.
   `10.10.11.10`). More than one: separate them with commas. Save.
3. In a project, open the live-scan settings (the gear beside **Live**) and pick **NetworkSA &lt;name&gt; (address)**.
4. Set the range, points (or step) and RBW, and press **Live**.

NetworkSA serves rosterRF and one other app at a time, and runs one sweep for both. Changing the range, points or
RBW in SoundBase changes it on NetworkSA itself, so its page and rosterRF get the change; a change made on NetworkSA's
page is followed here. Opening a project sends its settings to NetworkSA. If another app (another SoundBase, say) has
NetworkSA, SoundBase says which and waits, and makes your change once that app closes. SoundBase holds NetworkSA
only while **Live** runs. If NetworkSA restarts, SoundBase carries on when it's back. If NetworkSA has a password,
enter it in the plugin's **Settings**, or SoundBase can only watch.

Made for NetworkSA firmware from December 2026 on (one shared sweep, rosterRF plus one app). It uses NetworkSA's
status page, its settings, and its SCPI port (TCP 5025), the same port rosterRF uses.

## How it talks to NetworkSA

| | |
|---|---|
| Finding it | `GET http://<address>/api/status`: name, firmware, which analyzer is plugged in, and NetworkSA's sweep. Changes nothing on the box. |
| Changing it | `POST http://<address>/api/sweep?view=0&start=…&stop=…&points=…&rbw=…`, as its page does (with its password, if it has one, and `X-App`: refused while another app has NetworkSA). Points 20 to 40,001; RBW the nearest NetworkSA has. |
| Following it | The status page before each sweep; a change there relabels the traces from then on. Its `app` names the app NetworkSA serves besides rosterRF. |
| A sweep | SCPI `:FREQ:STAR`, `:FREQ:STOP`, `:SWE:POIN` set to NetworkSA's own sweep, then `:INIT:IMM;*OPC?` (answered when its next whole sweep is done) and `:TRAC:DATA? TRACE1`: comma-separated dBm. |

Levels are the analyzer's own readings, passed on unchanged.

## Develop

Node 20 or newer.

```sh
npm install
npm run doctor && npm test && npm run smoke
```

`npm test` runs the plugin under SoundBase's real plugin shell against a fake NetworkSA
(`driver/fake-networksa.js`), so nothing needs to be plugged in. To run it in SoundBase Desktop from this checkout,
start SoundBase with `SB_PLUGIN_DIRS` set to this folder's parent.

Built on the [SoundBase plugin template](https://github.com/soundbase-lab/soundbase-plugin-template). The plugin SDK
is Show Code's, under the Business Source License 1.1 (see LICENSE); its grant covers building and distributing
SoundBase plugins.
