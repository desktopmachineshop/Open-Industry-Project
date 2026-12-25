# Live link

Live link lets a local client read simulation values, display a PLC diagram or test a running program.
Both the built-in PLC and [controller modules](controller-module.md) expose the same interface.
Clients handle any translation to their own languages and diagrams.

Version 1 is experimental. Only the desktop editor hosts the service.
See [live-link-client.mjs](../scripts/live-link-client.mjs) for a complete example.

## Connecting

Enable **Settings > Connections > Live link** and confirm the prompt for this editor session.
The service starts disabled. `OIP_LIVE=0` prevents enabling it. The listener uses
`http://127.0.0.1:5190`. Settings reports a conflict if the port is in use.
Send a pairing token or the Settings token on every request except pairing and browser preflight.

```
Authorization: Bearer <token>
```

A missing or invalid token returns HTTP 401. The `Host` header must be `127.0.0.1:5190` or
`localhost:5190`. Other values return HTTP 403.

### Pairing

Send `POST /v1/pair` without a token, with a JSON body such as
`{ "name": "Line monitor", "wants": ["control"] }`. Use a name of 1 to 60 characters.
Omit `wants` for read-only access or list the [permissions](#changing-things) the client needs.

The prompt shows the client-supplied name, the browser origin when present and the requested permissions.
Approval returns `{ "token": "..." }`. Refusal returns HTTP 403. Keep this token private and use it for
the rest of the session. Each paired client has its own permissions.

Click a streaming client's name beside Play and Stop to open the client list. **Remove** revokes that
client's token and closes its streams. Turning off the link or ending the editor session closes all
streams and clears all tokens and permissions.

Approve only a connection you just requested. While the question is open, up to three more requests with the
same origin, name and permissions can wait for that answer. Others get HTTP 503. A refusal blocks further
pairing from that origin for the session until you choose Ask again in Settings. Local clients without an
`Origin` header share one origin for this check.

### The token in Settings

For a client without pairing support, copy **Connection** in Settings. It contains the address and
token separated by `#`, as in `http://127.0.0.1:5190#<token>`. Split the string at `#` and send the
token only in the `Authorization` header. Keep the copied connection out of logs and shared files.
**New token** disconnects clients using the old Settings token. Paired clients keep their own tokens.

JSON errors use `{ "error": "..." }`.

## Requests

### `GET /v1/hello`

What is running now.

```json
{
  "oip": 1,
  "app": "Open Industry Project",
  "version": "2026.12.20+ef32eec1",
  "allowed": { "write": false, "force": false, "control": false, "load": false },
  "program": { "kind": "text", "id": "<sha256>", "source": "<sha256>", "variables": 412 },
  "state": { "running": true, "paused": false, "speed": 1, "time": 12.3, "fault": null },
  "forced": ["Line.Start"]
}
```

`program` is null while the simulation is stopped, before the first values arrive, or when an external
PLC runs the default controller. With [named controllers](projects.md), the source covers the whole
text and the variable count includes the default and named controllers.

| Field | Meaning |
|---|---|
| `kind` | `text` for the app's own program text, `module` for a controller module |
| `id` | changes whenever the program does |
| `source` | SHA-256 of what the program was made from: the program's whole text as UTF-8 (from a project folder, its `plc/` files joined as [projects.md](projects.md) says), or the module manifest's `source.sha256`. Null when it is not known |
| `variables` | number of listed variables |

`forced` lists the currently forced names, including forces set by other clients and the editor.
Use the spelling returned by the app. The list is empty when there is no program.

**Check the source hash before displaying live values on a diagram.** If `source` is null or differs
from the diagram's source hash, report the mismatch and hide the values. Two programs can use the
same name for different signals.

### `GET /v1/variables`

`{ "program": "<id>", "variables": [{ "name": "Line.Eye", "type": "BOOL" }] }`. Names are spelled as the program
declares them, and a client uses that spelling.

The list omits elements of arrays longer than 512 and most function block internals. A top-level block
lists its outputs. Request other members such as `Line.Fill.PT` and `Line.Zones[3].Timer.Q` by name
in a stream. Lookup is case-insensitive and the response uses the requested spelling. The `missing`
event reports unavailable names. A controller module exposes only the variables in its manifest.

### `POST /v1/stream`

Send `{ "names": ["Line.Eye", "Line.Run"] }` with up to 20,000 names, or `{ "all": true }` for up to
20,000 listed variables. Use explicit names for long arrays. For example, a single stream can request
`Eye[0]` through `Eye[9999]` and `Lamp[0]` through `Lamp[9999]` together. The JSON body must fit in
1 MiB and each name in 1,000 UTF-8 bytes. The answer is an event stream (`text/event-stream`) that stays open.
Each event has a name and one line of JSON.

For long lists, set `OIP_LIVE_TOKEN` to the token and pass the sample client a JSON array of names.
These two commands generate and use one list for both arrays.

```sh
node -e "const names = ['Eye','Lamp'].flatMap(tag => Array.from({length:10000}, (_,i) => tag+'['+i+']')); require('node:fs').writeFileSync('watch.json', JSON.stringify(names))"
node scripts/live-link-client.mjs --names watch.json
```

| Event | Payload |
|---|---|
| `hello` | as `GET /v1/hello`. First, and again whenever the program changes. What was known of the last program is forgotten |
| `state` | the `state` object, whenever it changes other than by its time |
| `values` | `{ "time": 12.3, "scan": 1230, "values": { "Line.Eye": true } }`: the ones that changed, and every one of them the first time |
| `forced` | `{ "names": [...] }`: the names forced now, whenever that changes. It replaces what the last `forced` or `hello` said |
| `missing` | `{ "names": [...] }`: asked for, and not in this program |
| `error` | `{ "error": "..." }`. The stream ends |

The client receives up to ten updates per second of wall time. Short pulses between samples can be
missed. Use `time` for simulated seconds and `scan` for the default controller's scan count.
Events with the same `scan` refer to the same scan.

A value is `true` or `false`, a number, or text. A REAL that is not a number or not finite is the text `NaN`, `Infinity`
or `-Infinity`. A 64-bit integer past what a number holds exactly is its decimal digits.
A `TIME` is milliseconds. The ST engine reports `LTIME`, `LDATE`, `LTOD` and `LDT` as nanoseconds,
using decimal digits for values outside the safe integer range.

The editor samples again after handing the previous values to the desktop. Intermediate changes may be skipped.
Up to eight streams can watch a combined 40,000 distinct explicit names. Another stream exceeding either limit
gets HTTP 503. Each stream can queue eight updates with an 8 MiB total byte limit including the update being written.
If an update exceeds either budget the desktop closes that stream. Reconnect with fewer names for large text values.
An `all` stream also closes if a replacement program has over 20,000 listed variables.

Streams belong to the current desktop session. A page reload ends the session and revokes its tokens.

## Cameras

A [camera link](part-authoring-guide.md) such as the one on the Vision Camera part renders the
scene from its own pose on request. Images exclude editor overlays such as gizmos, sensor beams,
the grid and flow arrows. A vision client with write permission can return a result through
`POST /v1/write`. The [vision guide](https://www.openindustryproject.org/guides/vision/) builds a line that
returns it over OPC UA. Vision software that takes an RTSP address can use [RTSP](#rtsp) instead of these requests.

### `GET /v1/cameras`

`{ "cameras": [{ "id": "<part id>/<link>", "partId": "...", "link": "eye", "fovDeg": 60, "width": 640, "height": 480,
"fps": 15, "near": 0.05, "far": 50, "depth": false, "noise": 0, "sensor": { "exposureUs": 10000, "gainDb": 0, ... }, "fx": 415.7, "fy": 415.7, "cx": 319.5, "cy": 239.5 }] }`:
every camera of the parts in the scene, at their params now. The id stays the same across saves. It holds a `/`, so a
URL carries it encoded (`p1%2Feye`). `fx`, `fy`, `cx` and `cy` are the pinhole intrinsics in pixels with the centre of
the top-left pixel at `(0, 0)` and no lens distortion. `sensor` holds the exposure, gain, black level, gamma and mirroring,
which colour pictures have applied. Its `pixelFormat` and `trigger` are for the
[network camera](native-services.md#network-cameras) only.

### `GET /v1/cameras/<id>/frame`

One picture, taken now: `image/jpeg`, or `image/png` with `?format=png` (lossless, for a test that compares pixels).
`?quality=` sets the JPEG quality, above 0 and at most 1 (default 0.85). `X-OIP-Time` is the simulated seconds it
shows. 404 when there is no such camera.

### `GET /v1/cameras/<id>/feed`

Pictures for as long as the client keeps the request open, as `multipart/x-mixed-replace` (MJPEG with JPEG frames),
each part with its own `Content-Type`, `Content-Length` and `X-OIP-Time`. They come at the camera's `fps`, or slower
with `?fps=`, and never faster than 60 a second. `format` and `quality` are as for `frame`. A client that does not keep
up misses pictures. At most four feeds can be open at once. Before the first frame, a missing camera
returns HTTP 404 and an unavailable editor returns HTTP 503.

### RTSP

While the link is on, `rtsp://127.0.0.1:5191/<id>` streams a camera's colour pictures as Motion JPEG. The id is the one
`GET /v1/cameras` lists, and its `/` may stay as it is. The password is the Settings token or a paired client's token.
Any user name does:

```bash
ffplay "rtsp://oip:<token>@127.0.0.1:5191/<part id>/eye"
```

**Settings > Connections > Live link** has a button that copies this address for each camera. The address holds the
token, so keep it private.

- RTSP 1.0 with Basic authentication, and RTP over the same connection or over UDP. The payload is JPEG (RFC 2435).
- The stream has the camera's own size and rate, up to 2040 pixels a side and 60 pictures a second. A size that is not a
  multiple of 8 is padded at the right and the bottom, because RTP states JPEG sizes in steps of 8.
- The clock is real time. While the simulation is paused, the stream repeats what the camera sees.
- RTSP and MJPEG streams share the limit of four. A fifth gets status 453.
- Only programs on this computer can connect, as with the rest of the link. When another program uses port 5191, the
  link works without RTSP and Settings says so.
- A depth camera answers with status 415. Use `frame` or `feed` for depth.

[rtsp.rs](../apps/native/src/services/rtsp.rs) is the server.

### Depth cameras

A camera with `depth` enabled (such as the Vision Camera's "Depth camera" switch) outputs depth frames rather than
colour images. Both `frame` and `feed` return a 16-bit big-endian greyscale PNG regardless of the `format` query
parameter. Each pixel holds the distance along the camera view axis in whole millimetres (Z, not Euclidean ray length),
and `0` where nothing lies within `far` or past `65.535 m`. Translucent schematic cues and editor overlays are excluded.
When `noise` is above `0`, each measured distance is perturbed per frame by Gaussian noise with relative standard
deviation `noise` (`0.001` is 1 mm at 1 m).

With the intrinsics from `GET /v1/cameras`, a client can unproject each depth frame into 3D points in the camera frame:

```python
depth = cv2.imdecode(np.frombuffer(png_bytes, np.uint8), cv2.IMREAD_UNCHANGED)  # uint16, mm
v, u = np.nonzero(depth)
z = depth[v, u] / 1000.0
points = np.column_stack(((u - cam["cx"]) * z / cam["fx"], (v - cam["cy"]) * z / cam["fy"], z))  # metres
```

In a feed, each multipart part carries `Content-Type: image/png` and `Content-Length`, so depth clients frame parts by
multipart boundary and `Content-Length` rather than JPEG markers. Sensor-specific effects such as edge flying pixels,
multipath interference and minimum-range dead zones are left to the client.

The rate is wall-clock time. A picture shows the scene at its `X-OIP-Time`, so a program that needs a picture at known
simulated times pauses the simulation (`POST /v1/control`) or asks for single frames.

This Python example reads the first camera's JPEG feed with OpenCV. Set `OIP_LIVE_TOKEN` to the
session token and open a scene containing a camera before running it.

```python
import os
import cv2, numpy as np, requests

URL = "http://127.0.0.1:5190"
auth = {"Authorization": "Bearer " + os.environ["OIP_LIVE_TOKEN"]}
cameras = requests.get(f"{URL}/v1/cameras", headers=auth, timeout=10)
cameras.raise_for_status()
camera_id = requests.utils.quote(cameras.json()["cameras"][0]["id"], safe="")
with requests.get(f"{URL}/v1/cameras/{camera_id}/feed", headers=auth, stream=True) as feed:
    feed.raise_for_status()
    buf = b""
    for chunk in feed.iter_content(64 * 1024):
        buf += chunk
        while (start := buf.find(b"\xff\xd8")) >= 0:
            end = buf.find(b"\xff\xd9", start + 2)
            if end < 0:
                break
            img = cv2.imdecode(np.frombuffer(buf[start:end + 2], np.uint8), cv2.IMREAD_COLOR)
            buf = buf[end + 2:]
            # Process img here.
```

## Changing things

The token in Settings starts read-only. Each switch there enables a separate permission for every holder of that
token after confirmation. A paired program receives only the permissions approved when it paired. The `allowed`
field of `hello` lists the permissions for the token asking. A change without the required permission gets HTTP 403.

| Request | Permission | Body |
|---|---|---|
| `POST /v1/write` | `write` | `{ "program": "<id>", "values": { "Line.Start": true } }` |
| `POST /v1/force` | `force` | the same. Each value is held until it is released |
| `POST /v1/release` | `force` | `{ "program": "<id>", "names": ["Line.Start"] }`, or `"all": true` for every force, whoever set it |
| `POST /v1/control` | `control` | `{ "action": "run" }`: or `pause`, `resume`, `stop`, `reload`; or `{ "action": "speed", "speed": 4 }`; or `{ "action": "step" }` |
| `POST /v1/program` | `load` | `{ "wasm": "<base64>", "manifest": { ... }, "name": "line" }` |

For writes, forces and releases, pass the current program's `id` as `program`. A different or missing
running program returns HTTP 409. These requests accept up to 5,000 entries in a body of at most 1 MiB.

Writes and forces use the Watch panel's rules. Send a Boolean, a number or up to 1,024 UTF-8 bytes
of text for a `STRING`. For integers outside ±9,007,199,254,740,991, use a decimal string such as
`"18446744073709551615"` for a `ULINT`. The editor rejects JSON numbers outside that range for
integer variables because they may have lost precision.

Inspect `refused` even when `done` is true. Each entry names a rejected variable and gives its reason.
The other writes succeeded. For forces, `around` lists variables forced only before and after each
scan. Their values may change during the scan. See [controller module forces](controller-module.md#the-module).

A control action that cannot run returns HTTP 409. `run` starts the program in the project.
`speed` accepts 0.5, 1, 2, 4 or 8 times real time, even while stopped. A run connected to an external
PLC starts at real time.

`step` pauses a running simulation and runs it on by one physics step, or by `"steps": 3`, `"seconds": 0.5` or
`"until": 20` (a sim time), as the toolbar's Step does. Give at most one of them. A step covers at most 120 s of sim
time, and `until` only goes forward. The answer comes when the simulation has stopped again:
`{ "done": true, "time": 20, "steps": 1200 }`, with `"interrupted": true` when the simulation was resumed before the
steps ran out. Stopped, the answer is 409.

`/v1/program` puts a [controller module](controller-module.md) in the project, as PLC > Load Compiled Program does:
the module's bytes as base64, and its manifest. `name` is what the project calls it, and is `program` when it is left
out. It names no program, because it replaces whatever is there. It is one undo step, and the PLC panel says what was
loaded. A module that does not conform is answered 409 with the reason, and the project keeps what it had. The module
is at most 16 MB, and a body of this request at most 40 MB. A simulation that is running goes on with the program it
had until `reload`, and a stopped one starts it with `run`. A program text is kept beside the module and does not run
while it is there.

Writing program text is not in version 1.
