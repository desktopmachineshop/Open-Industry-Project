# Vision Camera

The Vision Camera ([examples/parts/vision-camera](../examples/parts/vision-camera/)) reads QR labels on boxes and finds
where the boxes are. It looks at the picture that the simulation draws from the camera's place, and it sets PLC tags.
It takes no pictures from a real camera. A vision program outside the app can take the same pictures from the desktop app
over [RTSP](live-link.md#rtsp) or [HTTP](live-link.md#cameras), or as a
[GigE Vision camera](native-services.md#network-cameras).

## Seeing what the camera sees

![Boxes with QR labels on a belt under a Vision Camera, and the camera's picture in a window](vision-camera.webp)

While a camera in the scene sets a tag, or is selected, a window in the viewport shows its live picture. Green outlines
are the labels it read and amber ones are the boxes it found. The window also lists the labels in view, how many boxes
there are and how many labels were read in this run. With several cameras, choose one at the top of the window.

The scene shows the same in place: a blue outline on the belt is the area the camera sees, and each box it found has an
amber outline and its label. The outline is moved on from the picture by the measured belt speed and the picture's age,
as a program would do. **View > Show Camera Views** turns the window and the outlines off and on.

The settings under **Sensor** act before the picture is read. A label in a picture that is too dark or too bright is not
read. Mirroring turns the picture round, and X and Y with it. Distances do not depend on the light.

## Labels

A box with a `code` attribute has that value printed on top as a QR label. The Spawner gives one to each box: set
**Vary attribute** to `code` and list the values. The label covers 60% of the box's shorter side, up to 200 mm. For a
serial number on every box turn on the Spawner's **Unique ID**, and for another code, face, place or size choose a
**Code** under **Printed code** ([cargo-bodies.md](cargo-bodies.md#printed-codes)). The camera reads QR Codes only. The
[Barcode Scanner](../examples/parts/barcode-scanner/) reads the same attribute without a picture.

A label is read when one module (one square of the code) covers about three pixels or more. The camera window says when
a label is too small, and its tooltip gives the size. For a larger module, lower the camera, narrow the field of view, raise the
picture size or shorten the code.

| Setting | Type | Value |
|---|---|---|
| Read tag | BOOL | True for 0.1 s for each label that comes into view, then false for at least 0.1 s |
| Label tag | STRING | The last label read. It changes on the scan where the read pulse rises |
| Code tag | DINT | The same label as a number when it is digits, else 0 |
| Read count tag | DINT | Labels that have come into view in this run |

Labels that come into view in the same picture are read with the leading box first. The camera goes by the way it last
saw a label move, and takes the left of the picture as the front until it has seen one move.

A label is followed from picture to picture and counts once while it stays in view. Two boxes with the same code count
twice, because they are in different places. This needs boxes to move less than half their spacing between two pictures,
which only a very slow computer or a very fast belt breaks. A label that cannot be read for 2 s counts again when it is
next read.

## Boxes

For boxes the camera also measures distances, as a depth camera does, with 1 mm of noise per metre. Set **Conveyor
height** to the height of the belt under the camera. A region of the picture that is at least 30 mm above the belt is a
box when its top is a level rectangle with sides of 80 mm or more and all of it is in the picture.

| Setting | Type | Value |
|---|---|---|
| Box in view tag | BOOL | The last picture shows a whole box |
| Box count tag | DINT | How many it shows |
| Box label tag | STRING | The label on the reported box, empty when none was read |
| Box X tag, Box Y tag | REAL | The middle of the box's top (m) |
| Box angle tag | REAL | From X to the long side, counterclockwise in the picture, above -90 and up to 90 degrees |
| Box length, width and height tags | REAL | The long side, the short side and the height above the belt (m) |
| Picture count tag | DINT | Pictures read in this run |
| Picture age tag | REAL | Simulated seconds since the last picture was taken |

The box tags describe the box nearest the middle of the picture. X and Y start at the point straight below the lens.
X runs to the right of the picture and Y to its top. For a camera part that is not turned, the picture's right is the
scene's -X and its top is +Z. A tilted camera uses the same point below the lens.

A box moves between the picture and the scan that reads its tags. Add the distance it has moved:

```iecst
(* The belt moves toward the left of the picture at BeltSpeed, in m/s. *)
BoxNow := BoxX - BeltSpeed * PictureAge;
```

Boxes that touch and have the same height count as one box. So does a box with something of the same height against it.
A box on an incline is not found, because its top is not level.

## When pictures are taken

A camera takes pictures while the simulation runs and at least one of its tags is named. The frame rate counts
simulated seconds. **Wait for trigger** is for a [network camera](native-services.md#network-cameras) only and does not
hold these pictures back. A camera has one picture in progress at a time, so a slow computer or a fast-forwarded run takes
fewer. The picture count tag shows how many were read. The camera window takes pictures while the simulation is
stopped too, but these do not set tags.

The app reads pictures while the simulation goes on, so the time from picture to tag depends on the computer. Two live
runs can therefore differ by a few scans. Each result is recorded as an input of the run, so a replay of one run
repeats it exactly and needs no picture. In a project test, give the results with `cameraResult` actions
([project-tests.md](project-tests.md)).

A scene with a JavaScript part runs in compatibility mode, where the camera reads nothing. Its tags
stay off, zero or empty, and the boxes made in the run have no printed label. The camera window says so.

## Where it is in the code

| Step | Place |
|---|---|
| The label on a box | [cargo.ts](../src/render/scene/cargo.ts), [codeLabel.ts](../src/render/scene/codeLabel.ts), [codePages.ts](../src/render/wgpu/codePages.ts) |
| The camera window and the outlines in the scene | [CameraViews.tsx](../src/editor/components/CameraViews.tsx) |
| Taking the pictures | [feeds.ts](../src/render/scene/feeds.ts), [visionSession.ts](../src/editor/vision/visionSession.ts) |
| Reading them, in a worker | [vision.worker.ts](../src/editor/vision/vision.worker.ts), [findBoxes.ts](../src/core/vision/findBoxes.ts) |
| One read a label | [readTracker.ts](../src/core/vision/readTracker.ts) |
| The input to the run | `cameraResult` in [protocol.ts](../src/sim/protocol.ts), [cameraResult.ts](../src/core/vision/cameraResult.ts) |
| Setting the tags | [panel.rs](../engine/world/src/devices/panel.rs) |

`node e2e/verify-vision-camera.mjs` runs a belt of labelled boxes under a camera and compares the tags with the boxes
themselves.
