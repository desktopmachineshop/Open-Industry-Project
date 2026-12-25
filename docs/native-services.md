# Native services and packaging

Open **Settings > Connections** in the [native editor](native-desktop.md)
to enable local services. Agent connections and Live link both start disabled.
The system confirmation dialog defaults to Cancel. Linux needs `zenity` or `kdialog` to show it.
Without either, every request is refused. Closing or reloading
the editor ends the grants, with two exceptions: an agent switching
projects, and [network cameras](#network-cameras), which stay on until the
person turns them off. The benchmark page has no service API.

## Editor connections

* **Agent connections** enables [MCP](agent-tools.md) on
  `http://127.0.0.1:5189/mcp`. Any local program can read, edit and operate the
  project while enabled. Enable it only on a trusted workstation. The server
  rejects browser origins, validates the Host header and only dispatches listed
  tools. It uses the editor's own tool definitions, session, calls and undo paths,
  including `import_model`, `import_robot`, `list_projects`, `open_project`,
  `new_project`, `capture_view` and `capture_at_time`. The MCP listener stays
  active across an editor reload requested by `open_project` or `new_project`.
  The page leaves itself a note before that reload and reconnects when it finds it.
  Set `OIP_MCP=0` to prevent enabling MCP.
* **Live link** serves the [v1 protocol](live-link.md) on
  `http://127.0.0.1:5190`. Use the token from Settings or request a session
  token with a JSON POST to `/v1/pair`. Check the requesting page, reported name
  and requested permissions in the system dialog before accepting. Up to
  three additional requests with the same origin, name and permissions can
  share a pending decision. Other pairing requests receive HTTP 503 and
  can retry. Each paired program has its own permissions. Operations that
  need a permission omitted from `wants` receive HTTP 403.
  The Settings token starts read-only, with
  independent grants for writes, forces, run control and module loading. Changing
  that token disconnects its streams. Removing a paired program revokes its token.
  Turning the link off clears all grants and tokens. The service exposes
  program state, variables, change requests, a value stream and
  [camera images and feeds](live-link.md#cameras). Camera video also leaves as
  [RTSP](live-link.md#rtsp) on `127.0.0.1:5191`, with a token as the password.
  Set `OIP_LIVE=0` to prevent enabling the link.
* **External PLC** settings in Controller Properties use Rust TCP sockets for
  the Modbus TCP client and server, S7 and SLMP clients. The desktop
  [polling service](../apps/native/src/services/plc/poll.rs) runs all three clients.
  The Modbus server uses the Rust WebAssembly module for frame processing and
  the register image. MQTT uses a separate outgoing connection. Each endpoint
  needs approval in a system dialog, including loopback addresses. The approval covers
  reconnects to that address and port until the page closes or reloads.
  After Cancel, the client waits until the next Play or the publisher's next
  start before retrying. Verify the address and port on an isolated test network.
  Binding a listener to a network interface allows incoming connections on that
  interface.
* **PLC links by tag name** use the same settings and approvals. [OPC UA](#links-by-tag-name) and
  EtherNet/IP work on Windows, Linux and macOS. ADS needs TwinCAT's router, so it works on Windows only.
  Elsewhere the link says so when it starts.
* **OPC UA server** publishes a simulated controller's variables to a SCADA or HMI. Starting it asks for
  approval. It listens on this computer only, unless the network setting is on.
* **Network cameras** puts cameras of the scene on the network of a chosen adapter, as
  [GigE Vision devices](#network-cameras). Starting them asks for approval once for a network. The protocol has no password.

### Desktop polling

The editor sends the point map and initial sensor values at startup. Each
client binds the map once. Further writes carry only the changed sensors. The
polling thread takes a snapshot before socket I/O so an update during a split
write takes effect in the next cycle. The target period is 20 ms with one
request in flight and a 500 ms reply deadline. Only a complete cycle publishes
read values. Status messages carry counters and age every 200 ms without
repeating an unchanged image.

A separate watchdog switches the simulated outputs to false or zero on
disconnect or after one second without a complete cycle. It restores the
retained values after a successful poll, even when the PLC returns the same
values again. This affects only the simulation. The physical PLC and its
registers are unaffected.

When the simulator serves Modbus TCP, the [Rust register image](../engine/modbus)
counts effective writes independently of request counters. Repeating a write
still receives a reply and refreshes the watchdog. The editor reuses the
previous output table while the values and watchdog are unchanged.
[The link benchmark](../scripts/bench-plc-links.mjs) exercises both the server
and Watch in memory.

The Modbus TCP client writes the configured holding register span in blocks
of up to 123 words using FC16 and reads input registers in blocks of up to
125 words using FC4. Reserve the entire holding register span for this link,
including gaps. Unsupplied words start at zero and subsequent cycles retain
the last supplied values. A late reply is matched by transaction number.

The [S7 client](../engine/s7) negotiates the PDU size and groups points into
bounded jobs. A bit write leaves the other bits in that byte alone. The client
checks the job reference before accepting an answer. The
[SLMP client](../engine/slmp) writes only supplied points and splits a write
at a gap. It can combine reads across small gaps. An unanswered SLMP request
closes the stream because a 3E reply has no transaction number.

S7 and SLMP retry a refused job after one second. All three clients retry a
lost connection after one second using the same approved endpoint. Closing
or replacing a link retires its session and discards any further updates.

### Links by tag name

The [client services](../apps/native/src/services/clients.rs) make the calls of each protocol. The editor
decides which tags travel, drives the 20 ms cycle and runs the watchdog. It switches the simulated outputs to
false, zero or empty text after one second without a complete cycle. A lost link is opened again every second,
without another prompt. An open link keeps the page running while the window is minimized.

* **OPC UA** ([client](../apps/native/src/services/clients/opcua.rs)) uses the
  [async-opcua](https://github.com/FreeOpcUa/async-opcua) library with security policy None and an anonymous
  session. It keeps no certificates. A PLC that only accepts secured connections is refused with a message.
* **EtherNet/IP** ([client](../apps/native/src/services/clients/eip.rs)) loads
  [libplctag](https://github.com/libplctag/libplctag) from the folder of the program. `npm run native:build`
  [downloads](../scripts/lib/nativePlctag.mjs) a pinned release and checks its SHA-256. `OIP_LIBPLCTAG` names
  another copy.
* **ADS** ([client](../apps/native/src/services/clients/ads.rs)) loads `TcAdsDll.dll` from the TwinCAT
  installation of the computer. `OIP_TCADSDLL_PATH` names another copy. The app does not include the library.
* **OPC UA server** ([server](../apps/native/src/services/clients/opcua_server.rs)) is unsecured and anonymous
  too. While the program is stopped, reads return `BadOutOfService` and writes `BadInvalidState`. The status
  line lists a client once it has browsed, read or written.

### Network cameras

**Settings > Connections > Network cameras** makes cameras of the scene (parts with a
[camera link](part-authoring-guide.md), such as the Vision Camera) GigE Vision devices for vision software.
[engine/gige](../engine/gige) holds the device: discovery and control on UDP port 3956, the register map with its
GenICam description, and the image stream. It is written for interoperability from public information, and is
neither certified nor tested by the A3, which owns the GigE Vision standard.

Only the person turns the cameras off. The switch and the choices beside it are kept on this computer, and so is the
approval, for one adapter on one network (`network-cameras.json` in the app's data folder). Turning the cameras off
removes it. While they are on:

* They are for every project. The cameras of the open scene join, leave and change as it is edited. A camera can be
  left out, which is remembered for its project. A scene without cameras has nothing on the network.
* The [service](../apps/native/src/services/cameras.rs) belongs to the app and not to the page. A client that is
  connected stays connected while the page is loaded again or opens a project with the same cameras, and gets its next
  picture when the scene can be drawn. Without a page for 120 seconds the devices go, and the next page puts them back.
* When the adapter is away, has another address or another program holds the port, Settings says so, and the cameras
  come back by themselves. On another network they wait: that one needs an approval of its own.
* After a restart of the app they go on without a question.

The service asks the [editor](../src/editor/links/gigeCamera.ts) for a picture when one is due, and nothing is drawn
while no client acquires. The pixels go from the renderer to the device without passing through the page. Up to three
pictures of a camera are under way at a time, so a slow step does not hold up the next picture. The device applies the
exposure, gain, black level, gamma, mirroring and region, then packs the pixels.
The Vision Camera's settings are where a client starts. While one controls the camera, its own values count, and a
change in the Inspector waits until it lets go. Settings marks that camera.

| | |
| --- | --- |
| Pixel formats | Mono8, Mono10, Mono12, Mono16, BayerRG8, RGB8 and BGR8. Depth cameras: Mono16 or Coord3D_C16, in millimetres |
| Size | 16 to 4096 pixels a side in the Inspector, at most 4096 x 3072. A client can choose a region |
| Frame rate | 0.1 to 60 a second in real time. The exposure time and the speed of the computer limit it |
| Exposure, gain | 10 to 1000000 µs, 0 to 48 dB. 10000 µs at 0 dB is as bright as the 3D view |
| Trigger | `Software`, or `Line1`, which a PLC tag drives |
| Clients | one at a time controls a device and receives its pictures. A client may ask for a lost packet again |
| Cameras | up to 512 on one address, which is what the protocol has registers for. The speed of the computer is the real limit |

The scene is drawn with 8 bits a channel, so the 10, 12 and 16-bit formats have no more detail than that. A long
exposure does not blur movement, and gain adds no noise. There is no lens distortion or depth of field.

**Trigger** on the Vision Camera names a BOOL tag, as from a PLC output that is wired to the camera. Each rising edge
takes a picture of the scene as it is then. The simulated controllers report the tag scan by scan, so an output that is
on for a single scan is enough. A tag of a PLC outside is read once a step of the simulation, and has to stay on for
longer than that. With **Wait for trigger** on, a client finds `TriggerMode` on and `TriggerSource` at `Line1`, or at
`Software` when there is no tag. It can change both. Triggers that come faster than pictures can be sent are lost.

GigE Vision knows a camera by its address and has one fixed port, so several cameras share the network in one of two
ways, under **Addresses**:

* **One address for all cameras**: one device with a stream channel for each. `SourceSelector` or
  `GevStreamChannelSelector` chooses the camera that the other features are about, and camera *n* sends on channel
  *n*. This needs no special rights. Some vision software opens only the first channel.
* **An address for each camera**: a device for each. The first has the address of the adapter. The others take
  further addresses that the adapter has already, and [lend it](../engine/gige/src/addresses.rs) the rest, which only
  an administrator may do. The system asks when the person turns the cameras on. For a camera that is added later, and
  after a restart, a notice says that it has no address yet, and **Add addresses** in Settings asks again. The other
  cameras stay on the network meanwhile, and each keeps its address while others come and go. The lent addresses go
  when the cameras are turned off or the app ends, also after a crash. The app uses addresses that nothing answers at, or
  those from **First extra address** on. A device that is switched off does not answer, so ask who runs the network
  which addresses are reserved. On Linux this needs `pkexec` and `ip`.

With one camera the two are the same. With one address, a client that is connected keeps the streams that it found
when cameras are added or removed. It has to connect again to see the new ones, which Settings says.

Each camera's line in Settings shows the frame rate that leaves and the target, which is the requested rate or what
the exposure leaves room for. A camera that stays below 90 % of it for 5 seconds is marked there, and a notice says
so once. A triggered camera has no target. **Vision software** tells when a program last searched for cameras on this
network, and from which address. When it stays empty, the search does not reach this computer: look at the firewall, the
adapter and the network of the other computer.

Software that uses the system's own sockets can also run on the same computer. Choose the adapter with the
computer's LAN address, not loopback, which no client searches.

Industrial vision software often takes a network adapter over with a driver of its own, so run it on another
computer, or connect two adapters of one computer with a cable. The firewall must let UDP 3956 in.
Without the simulator, a moving pattern checks the network, here with three cameras. Leave `separate` out for one
address:

```sh
cargo run --release --manifest-path engine/gige/Cargo.toml --example test_pattern -- <address of the adapter> 3 separate
```

### Service sessions

The [native host](../apps/native/src/services/mod.rs) validates the editor origin
and launch capability before serving requests. One private event stream carries
tool requests, Live link requests and what arrives on the sockets. It opens on first use.
The page posts the values that Live link subscribers follow back to the host.
The renderer has its own data path. A closed stream or a full event queue retires
the session and its sockets. Queued socket writes expire with that session.
Connection prompts appear one at a time. Closing a queued link cancels its
prompt. Slow Live link subscribers have bounded queues and
must reconnect if they fall behind.

## Installers

`npm run native:installer -- --version YYYY.M.N` wraps the release that `npm run native:build` staged. It
writes to `apps/native/target/installers/` and neither publishes nor installs anything.

| | Files | Installs to |
| --- | --- | --- |
| Windows | `Open-Industry-Project-Setup-<version>.exe`, its block map and `latest.yml` | `%LOCALAPPDATA%\Programs\open-industry-project`, without administrator rights |
| Linux | `.AppImage`, `.deb` and `latest-linux.yml` | `/opt/Open Industry Project` for the `.deb` |

electron-builder makes the packages from the finished folder. It is a build tool with
[dependencies of its own](../apps/native/packaging/package.json), and no Electron goes into them. Install it with
`npm --prefix apps/native/packaging ci --ignore-scripts`. macOS has only the app bundle from CI.

**Copies of the Electron app update to this app.** They read `latest.yml` and accept an installer that Automation
Standard LLC signed. [builder.cjs](../apps/native/packaging/builder.cjs) therefore keeps that app's id, names and
feed, so the installer removes the Electron app and puts this one in the same folder. The first start then
[brings over its projects](native-desktop.md#projects-from-the-electron-app).

**For all users of a computer**, an administrator runs `Setup.exe /S /allusers`. It installs under Program Files, and
that copy does not update itself.

**On Ubuntu 24.04 and later**, use the `.deb`. It installs the AppArmor profile that Chromium's sandbox needs. An
AppImage cannot carry one, and the app refuses to start without the sandbox.

### Release

Run the [Desktop workflow](../.github/workflows/desktop.yml) by hand on `main` with `upload`. It builds and tests all
platforms, signs the Windows files with the key in DigiCert KeyLocker, and installs and starts the packages. The Windows
installer also runs over the released version. Then [native-release.mjs](../scripts/native-release.mjs) publishes both
platforms together. A macOS job that ran and did not pass stops the release. One that GitHub had no Mac for does not.
The version is `YYYY.M.N`, where `N` counts the month's releases. Without `upload` the
workflow does the same and stops before publishing, but it still uses signatures.

## MSIX package

Run `npm run native:build` and then `npm run native:package` on Windows x64
with the Windows SDK installed. MakeAppx validates the manifest and writes an
unsigned development MSIX under `apps/native/target/packages/`. The package
includes `oip-native.exe`, `oip-headless.exe`, libplctag with its license,
[Chromium](native-desktop.md#chromium) with its licences, `.oip` and
`.oippart` file associations, and the exact web file list from the staged build.
Projects using legacy `behavior.js` parts run in Chromium's built-in Web
Workers. The target PC needs a DirectX 12 driver.

For an installable build, use a trusted code-signing certificate with its private
key in the current user's Personal certificate store. Pass its exact subject as
`--publisher` and its certificate thumbprint as `--thumbprint`. SignTool signs
with SHA-256 and verifies the signature. Each release needs a higher four-number
version (defaulting to `YYYY.M.D.<run_number>`) and the same package identity and publisher.

```powershell
npm run native:package -- --publisher "$env:OIP_PUBLISHER" --thumbprint "$env:OIP_THUMBPRINT" --update-url "https://example.invalid/oip/"
```

Omit `--update-url` for a standalone signed package. Supplying an HTTPS
directory also generates `oip-native.appinstaller` after signature verification.
The command never publishes or installs anything. To offer updates, host the
versioned signed MSIX and descriptor in that directory, publishing the descriptor
last. Users opt in by installing through the descriptor. Windows App Installer
checks for a newer package on launch, subject to device policy. Keep prior
versioned files available during rollout.

## Tests

```powershell
node --test apps/native/services.test.mjs
node scripts/lib/nativePlctag.mjs
cargo test --release --manifest-path apps/native/Cargo.toml -p oip-native services::
cargo test --release --manifest-path engine/gige/Cargo.toml
```

The tests use simulated editor events and ephemeral loopback sockets. They
also check that an incomplete stage cannot be packaged and failed signing
preserves the prior package and update descriptor. They do not start a vendor
runtime or require a certificate. EtherNet/IP runs against libplctag's own simulator,
`ab_server`, which the script above downloads. ADS runs against a stand-in for the library.

One more test checks the OPC UA client and server against
[asyncua](https://github.com/FreeOpcUa/opcua-asyncio), a separate Python implementation.
Install it with `pip install asyncua`, name that Python in `OIP_PYTHON` and run
`cargo test --manifest-path apps/native/Cargo.toml -p oip-native independent_stack -- --ignored`.
