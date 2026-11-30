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
4. Set the range and press **Live**.

Works with any NetworkSA firmware: the plugin uses NetworkSA's status page and its SCPI port (TCP 5025), the same
port rosterRF uses. One app at a time can sweep through NetworkSA.

## How it talks to NetworkSA

| | |
|---|---|
| Finding it | `GET http://<address>/api/status`: name, firmware, which analyzer is plugged in. Changes nothing on the box. |
| Range and points | SCPI `:FREQ:STAR`, `:FREQ:STOP`, `:SWE:POIN` (2 to 1024), read back with the `?` forms. |
| A sweep | `:INIT:IMM;*OPC?`, then `:TRAC:DATA? TRACE1`: comma-separated dBm. |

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
