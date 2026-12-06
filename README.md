# Viron P0: iPhone LiDAR and camera to Even G2

A first working version of the Viron "environment" path. The iPhone measures
what is in front of the wearer. The Even G2 glasses show a short text when
something needs attention, and nothing when the way is clear.

```
iPhone 16 Pro                    Mac                         iPhone (Even app)        Even G2
Viron Sense app   --Wi-Fi-->   feed relay    --Wi-Fi-->    Viron P0 plugin   --BLE-->  display
LiDAR + camera                 (in the Vite                (Even Hub SDK,
ARKit, Vision                  dev server)                 WebView)
```

## Why there are two apps

The Even Hub SDK does not give a plugin the LiDAR scanner. For the camera it
gives one still photo per call (`captureImageFromCamera`), not a video stream.
So a small iPhone app (`ios/`) reads the LiDAR scanner and the camera with
ARKit, and sends the result to the plugin (`plugin/`) through a WebSocket relay.

The relay runs inside the plugin dev server on the Mac. The plugin page and the
feed then have the same address, so no extra network permission is necessary
during development.

## What it does

The phone sends 10 frames a second. Each frame has these distances, in metres:

| Field   | Meaning |
|---------|---------|
| `ahead` | Nearest obstacle in the walking corridor (0.8 m wide) |
| `left`, `right` | Nearest obstacle ahead and to one side |
| `drop`  | The ground goes down: kerb down, stairs down |
| `step`  | A low rise: kerb up, step up |
| `people` | People that the camera found, with distance and side |
| `objects` | Things that the camera found: name, LiDAR distance, frame |

The glasses show:

| Display | When |
|---------|------|
| nothing | The way is clear (quiet mode) |
| `● AHEAD 2.0 m` or `● PERSON 2.0 m` | Obstacle or person nearer than 2.5 m |
| `■ STOP 0.8 m` | Obstacle nearer than 1.0 m |
| `▼ DROP 2.5 m` | Drop nearer than 3.0 m |
| `▲ STEP UP 1.6 m` | Step nearer than 2.5 m |
| `◀ 1.2 m` or `1.2 m ▶` | Obstacle on one side nearer than 1.5 m |
| `More room on the left` | The way is blocked and one side has more room |
| `NO SENSOR` | No frame from the phone for 1.5 seconds |

If there are two hazards at the same time, the more urgent one shows (`STOP`
and a drop nearer than 1.5 m first), and of two equal ones the nearer one. So a
far drop never hides an obstacle right in front.

Tap a temple to go to the next mode, or select the mode in Viron Sense
(**Glasses show**: Hazards, Distances, Picture). Double-tap to exit.

| Mode | The glasses show |
|------|------------------|
| Quiet | Hazards only. Nothing when the way is clear. |
| Live | All distances all the time, and the thing in view: `Chair 1.4 m`. |
| Frames | A frame around each thing in view, with its name and distance. No picture, so it is fast. Hazard text shows too. |
| Picture | A picture from the phone, with a frame and a label around each thing in view. Hazard text shows below the picture. |

### Frames mode: track the things in the room

Frames mode is the fast way to see the things in view on the glasses. A
picture is a large Bluetooth transfer (about 1 a second on the glasses). A
frame is 4 numbers and a short text.

1. The camera finds things about 3 times a second (see below).
2. The tracker in the phone (`ObjectTracker.swift`) changes each thing into a
   point in the room. The LiDAR depth gives the distance, and ARKit gives the
   place and the direction of the camera.
3. For every camera frame, 10 times a second, the tracker calculates where
   each point is in the image now. So a frame stays on its thing while the
   phone moves, with no wait for the next camera search.
4. The plugin draws each frame as a text container with a border. A container
   cannot move, so the plugin builds the page again when a frame moved more
   than 10 pixels, at most 8 times a second. A new distance alone is a text
   update, with no page build.

The canvas shows the middle band of the camera image at full width. A frame
shows where a thing is in the camera image. It is not lined up with the real
thing that the wearer sees through the lens: for that, the camera must be on
the head and the display must be calibrated to the camera.

### Picture mode and things in view

The phone sends a picture 2 times a second while the plugin is in picture
mode. In Viron Sense, select **Camera** (camera image) or **Depth** (LiDAR
image: near things are bright). The picture is 288 x 144 pixels with 16 levels
of green, which is the largest image that one G2 image container can show.

The phone finds things about 3 times a second, in two steps:

1. A detector model, YOLOv3 (`ios/VironSense/Models/YOLOv3FP16.mlmodel`, 118
   MB, from Apple's Core ML model page), finds the things that it knows. It
   knows 80 kinds: person, chair, sofa, table, bed, TV, laptop, phone,
   keyboard, bottle, cup, book, backpack, car, bicycle, dog, cat and more.
2. The Vision framework of iOS finds up to 2 more parts of the image that
   stand out, and gives each one a name from about 1300 names. If no name is
   sure, the name is `Object`.

The phone follows 8 things at most. The glasses show 6 frames at most (a page
has room for 8 text containers), and the phone preview shows all of them.
Viron Sense shows `YOLOv3` beside the frame rate when the model is in use, and
`Vision` if the model file is not in the app.

The distance is not from the camera: it is the LiDAR depth in the middle of
the frame, updated 10 times a second. Between two searches, the tracker moves
each frame with the camera.

The frames show in two places: on the camera preview in Viron Sense, and in
the picture on the glasses. The line below the picture names the thing that
the phone points at.

The limits are at the top of `plugin/src/policy.ts`. The depth settings are at
the top of `ios/VironSense/DepthAnalyzer.swift`.

### Hazard alerts from the phone: vibration and sound

The G2 glasses have no vibration and no sound output in the Even Hub SDK. So
the phone gives these alerts. They do not use the feed: they work with no
glasses and no computer.

The alerts work like a parking sensor. The nearer the hazard, the faster and
the stronger the pulses. The limits are the same as on the glasses
(`ios/VironSense/HazardAlert.swift`).

| Hazard | Vibration | Sound | Time between pulses |
|--------|-----------|-------|---------------------|
| Obstacle ahead, 2.5 m to 1.0 m | 1 | one tone | 0.9 s to 0.3 s |
| Stop, nearer than 1.0 m | 1, long and strong | high tone | 0.2 s |
| Drop | 2 | tone that goes down | 0.9 s to 0.25 s |
| Step up | 1 | tone that goes up | 1.0 s to 0.4 s |
| Wall at one side, nearer than 1.5 m | none | soft tick in the ear of that side | 1.2 s |

| Vehicle on a collision course | 2, strong | two tones that go up, in the ear of that side | 0.25 s |
| Note that is not urgent | 1, soft | two soft tones | one time |

An alert for a thing that is only there is a nuisance: the computer on the
desk, a person who walks past, the shelf at the side. While the wearer walks,
the eyes and the mind are busy, so only a hazard that needs an action now must
get through. **Alert for** (in **Settings**) selects the rule:

| Alert for | A pulse comes when |
|-----------|--------------------|
| Critical hazards (default) | The wearer walks, the hazard comes nearer, and the contact is 2 seconds away or less. A stop hazard or a near drop that comes nearer gets a pulse at any speed, and one that shows suddenly gets one at once. A stop hazard that does not come nearer (a person who walks 0.8 m ahead at the same speed, a platform edge beside the path) gets no pulse. |
| Each approach | The wearer walks and the hazard comes nearer. |
| All hazards | A hazard is in range. For tests. |

The two conditions:

1. The wearer walks: the phone moved 0.4 m or more in the last 2 seconds
   (from the ARKit position). A person who sits, leans or turns stays below
   that.
2. The hazard comes nearer, 0.2 m a second or faster. So there is no pulse
   for a person who walks ahead at the same speed, or for shelves at the side.

When the wearer stops, the pulses stop in about 0.5 s. A stop hazard or a near
drop that shows suddenly while the wearer walks gets its pulse immediately.
When an alert is quiet, the orange line on the camera image says why:
`AHEAD 1.5 m (quiet: not critical)`.

**Eyes or body, not the two.** In quiet mode the glasses show no hazard text
while the phone can give the hazard by vibration or sound (the phone sends
`eyes: false` in each frame). With vibration and sound set to off, the
glasses show the hazard text again, with the same filter. Live, frames and
picture mode show all hazard text: they are for tests.

### Vehicle on a collision course

The camera follows each car, bus, truck, motorbike, bicycle and train that it
finds. A vehicle that will hit shows two signs together: its frame in the
image grows, and its direction stays the same. From the growth rate the phone
calculates the time to contact. At 2.5 seconds or less, the alert comes:
strong pulses, the sound in the ear of that side, and a red frame on the
phone. This alert does not wait for the filter.

The camera sees only about 50 degrees ahead. It does not see a vehicle that
comes from the side or from behind.

### Notes that wait for a pause

A note that is not urgent (a train delay, a message) must not come while the
wearer walks. The phone holds each note. When the wearer has stopped for about
2.5 seconds and no hazard alert is active, the phone releases one note: a soft
pulse, and the text at the bottom edge of the glasses for 8 seconds. More
notes follow 6 seconds apart. A note that waits longer than 10 minutes is
dropped.

To send a note, with the dev server running:

```bash
cd plugin
npm run note -- "Line 1 delayed 4 mins"
```

The mock sensor page has a **Send note** button and a **Wearer walks** button
for the same test without the phone.

### Read a sign

A long press on a temple of the glasses, or **Read sign** in Viron Sense,
starts it. The phone reads the text in the camera image for 1 second (Apple
Vision, on the phone). It takes the large text near the middle of the image.
The text shows at the bottom edge of the glasses, and the phone says it in
AirPods if **Sound** is on. No image and no text goes to a server. While it
reads, the glasses show `◉ CAMERA: reading`.

### Test log

Viron Sense writes each event to `viron-log.csv` in its Documents folder: each
alert (with distance, time to contact, closing speed and delay), each hazard
that stayed quiet, each note and each sign. A second person marks what was
true with **Real hazard** and **False alarm**. The line below the buttons
shows the counts: alerts, median delay, hits (a hazard mark within 3 seconds
of an alert) and false alarms. **Settings**, **Test log**: share the file or
clear it.

In Viron Sense, **Settings** has **Vibration** and **Sound**. **Test** plays
one sample alert, a different one for each tap.

The sound never comes out of a loudspeaker (`ios/VironSense/AlertOutput.swift`):

1. Sound is off until you set it to on.
2. The sound plays only if each audio output is AirPods or wired headphones.
   A Bluetooth output with a name that does not contain "AirPods" can be a
   loudspeaker, so it gets no sound.
3. When the output changes (AirPods removed), the sound stops immediately.
4. Keep the phone in silent mode. Then iOS itself keeps this sound away from
   the loudspeaker.

The line in **Settings** shows where the sound goes, or why there is none.
The voice that says a sign uses the same four rules.

## Part 1: plugin on the Mac (works now)

```bash
cd plugin
npm install
npm run dev
```

Then, in a second terminal:

```bash
npm run sim
```

The Even Hub simulator opens and shows `WAITING for sensor`. Open
`http://localhost:5173/mock.html` in a browser. This page is a mock sensor:
move the sliders, or select **Play walk**, and look at the simulator.

Tests:

```bash
npm test                 # display policy, no hardware (10 tests)
npm run e2e              # mock sensor -> relay -> plugin; needs dev server and simulator
```

## Part 2: plugin on the real glasses

1. Phone and Mac must be on the same Wi-Fi network.
2. In the Even Realities app, enable developer mode (Even Hub docs:
   "Enable Developer Mode"). The **Scan QR** button then shows.
3. On the Mac, with `npm run dev` running:

   ```bash
   npm run qr
   ```

4. Scan the QR code with **Scan QR**. The glasses show `WAITING for sensor`.
5. To test without the phone sensor, open the mock sensor page on the Mac and
   select **Play walk**.

If the phone cannot connect: the macOS firewall or the Wi-Fi router can block
port 5173. Some networks (for example university networks) do not let devices
talk to each other. A phone hotspot with the Mac connected to it works.

## Part 3: sensing app on the iPhone (needs Xcode)

1. Install Xcode from the Mac App Store. Open it one time and install the iOS
   platform when it asks. In Xcode, Settings, Accounts: add your Apple ID.
2. Open `ios/VironSense.xcodeproj`.
3. Select the **VironSense** target, then **Signing & Capabilities**. Select
   your team (a free Apple ID works). Change the bundle identifier from
   `com.example.vironsense` to a name of your own.
4. Connect the iPhone with a cable. On the iPhone, enable Developer Mode
   (Settings, Privacy & Security, Developer Mode).
5. Select the iPhone as the run destination and press **Run**. With a free
   Apple ID, you must also trust the developer on the iPhone (Settings,
   General, VPN & Device Management).

Then, each time:

1. Mac: `npm run dev`, then `npm run qr`. Note the address that it prints for
   the phone app, for example `192.168.1.20:5173`.
2. iPhone: open the Even Realities app and scan the QR code. Wait for
   `WAITING for sensor` on the glasses.
3. iPhone: switch to Viron Sense. Type the address, then select **Start**.
   Allow the camera and the local network.
4. Hold or mount the phone upright on the chest, back camera to the front,
   tilted 15 to 20 degrees down. The floor must be in view.
5. Leave Viron Sense open and in front. ARKit stops when the app is in the
   background. The Even app continues in the background.

## Meta Quest 3: the headset as sensor and display

`plugin/quest.html` is a WebXR page for the Meta Quest 3 (and 3S). The
headset reads its own depth sensor, and:

- shows the hazard in front of the eyes, over the passthrough view: the same
  text as on the glasses (`policy.ts`), on a panel that stays in view, white,
  amber or red for the level;
- gives a sound in the ear of that side, and a vibration of the controller in
  that hand, with the same pulses and the same filter as the iPhone app;
- sends the same `sense` frames to the relay (`src: "quest3-depth"`), so Even
  G2 glasses can show them too. **Send to glasses** turns this off.

The code:

| File | Does |
|------|------|
| `plugin/src/sense/depth.ts` | The depth analyzer of `DepthAnalyzer.swift`, in TypeScript, for world points |
| `plugin/src/sense/alerts.ts` | The alert rules of `HazardAlert.swift`, in TypeScript (no vehicle alert) |
| `plugin/src/quest/xr-depth.ts` | WebXR depth (CPU or GPU) to world points |
| `plugin/src/quest/hud-gl.ts` | The panel in the headset |
| `plugin/src/quest/main.ts` | The page: session, sensor frames, sound, vibration, feed |

To run it:

1. On the Quest, enable developer mode (Meta Horizon app, Devices, Developer
   mode) and connect the Quest to the Mac with a USB-C cable.
2. On the Mac: `npm run dev` in `plugin/`, then
   `adb reverse tcp:5173 tcp:5173`. WebXR needs a secure page, and
   `localhost` counts as one; a LAN address such as `192.168.1.20` does not.
3. In the Quest browser, open `http://localhost:5173/quest.html` and select
   **Enter AR**. Allow the space and depth permissions.
4. Trigger or pinch: Quiet (hazards only) or Live (all distances).

The `local-floor` space of WebXR gives the floor height from the start, so
there is no floor search at the beginning. The analyzer still searches again
after a step.

Tests: `npm test` runs the depth analyzer on synthetic headset scenes (floor,
box, kerb down, kerb up, wall, two heights and two pitches) and the alert
rules (desk, walk to a wall, a far drop that must not hide a STOP, no burst
of pulses, walk detection). `npx tsc --noEmit` checks the page code.

Not tested: nothing of the page has run on a Quest yet. Not known: which
depth format the Quest browser gives (the page asks for all of them), and
which vertical direction its depth texture has (the page finds it by itself
in the first frames: see `xr-depth.ts`). The panel distance and size are
estimates. The Quest has no object detector here, so there are no people,
no frames, no pictures and no sign reading.

## What is tested, and what is not

Tested on this Mac:

- The plugin in the Even Hub simulator 0.9.5 with SDK 0.0.16: page creation,
  text updates, tap, double-tap, hot reload.
- The display policy and the frame layout (10 unit tests) and the full path mock sensor, relay,
  plugin (`npm run e2e`).
- The depth logic on 9 synthetic scenes (`sh ios/Tests/run.sh`): flat floor,
  box, pole, kerb down, kerb up, low object, two mount heights, portrait and
  landscape, and a walk over a kerb.
- The Swift WebSocket client against the relay, into the plugin.
- The iPhone app compiles for iOS with Xcode 27.2, with no errors and no
  warnings (built from the command line, without code signing).
- Picture mode in the simulator: the picture, the frames and the labels show.
- Frames mode in the simulator: 6 frames with labels, one of them moving,
  and hazard text at the same time.
- The tracker on a synthetic scene: the camera moves 0.35 m and turns 9
  degrees, the box moves 35 % of the image, and the frame stays on it (1 %
  error).
- Things in view, on the Mac with the real YOLOv3 model and the real Vision
  framework, and a test image with 4 things: 4 found, 0.03 s for one search
  (`VIRON_MODEL=path/to/YOLOv3FP16.mlmodelc sh ios/Tests/run.sh objects photo.png out.png`;
  make the `.mlmodelc` folder with `xcrun coremlcompiler compile`): frame position, name,
  and the distance from a synthetic depth image.

- The alert logic (`sh ios/Tests/run.sh`, parts 15 and 16): pulse rate for
  each hazard, the order of the hazards, no pulse for one bad frame, and the
  rule for the sound output (loudspeaker and Bluetooth loudspeaker: no sound).
  The filter, on synthetic distances with 3 cm of noise: no pulse at a desk,
  for a person who walks to a seated wearer, behind a person, or between
  shelves; pulses for a walk to a wall or a drop.

- The critical rule, the vehicle alert, the note queue, the log and the sign
  reader (`sh ios/Tests/run.sh`, parts 17 to 21). Time to contact from frame
  growth: 0.73 s for a true 0.8 s, 1.76 s for a true 1.8 s. No vehicle alert
  for a vehicle that goes across. Apple Vision read "Entrance on your right"
  from a drawn sign on the Mac in 0.64 s.
- In the plugin with a mock sensor: no hazard text with `eyes: false`, a note
  at the bottom edge for its time, and the `read` message from the button.

Tested on an iPhone 16 Pro: the app runs and sends real LiDAR frames. The
build with the alerts, the notes, the log and the sign reader is installed.

Not tested:

- The fixes of December 2026 to the iPhone app (`HazardAlert.swift`,
  `DepthAnalyzer.swift`, `ObjectTracker.swift`, `SenseModel.swift`,
  `FeedClient.swift`, `ARSensor.swift`) were written without a Mac and are
  not compiled yet. Build in Xcode and run `sh ios/Tests/run.sh` first. The
  same logic in TypeScript and Kotlin passes its tests.
- The vibration and the sound on the phone. The code compiles and is
  installed, but nobody has felt or heard it yet. Not known: how strong the
  vibration feels on the chest, and if the sound plays in AirPods while the
  phone is in silent mode.
- The alert filter with real data. The limits (0.4 m in 2 s, 0.2 m a second)
  are estimates. Real LiDAR distances can have more noise than the test, and
  the nearest thing ahead can change while the wearer turns. The limits are
  at the top of `ios/VironSense/HazardAlert.swift`.

- The vehicle alert with a real vehicle. The test used calculated frame
  sizes. A real detector frame changes size from one search to the next, and
  that can give a false alert or a late one.
- The sign reader on the phone: real signs, low light, motion blur. The 1
  second can be too short on the phone.
- The note release with a real walk, and the long press on real glasses.
- The delay in the log is the time from the camera frame to the pulse
  command. It does not include the time of the vibration motor or of
  Bluetooth audio.

- The tracker and frames mode with the real phone. The code compiles and the
  logic is tested on the Mac, but not with real ARKit data.
- Frames mode on real glasses. The page is built again for each move of a
  frame. If the real display flickers, make `REBUILD_GAP_MS` and `MOVE_PX` in
  `plugin/src/hud.ts` larger.
- How good the names are in a real room. The test image had icons, not photos.
- Real LiDAR data on a street. The thresholds come from geometry.
- That the Even app keeps the plugin running while Viron Sense is in front.
  The Even Hub docs say that it does on iOS.
- Timing on real glasses. The simulator does not model Bluetooth speed. One
  picture takes about 0.8 s on the glasses, so expect 1 picture a second, and
  hazard text can wait for one picture.

## Known limits

- The sensor looks only ahead, about 5 m, in a cone of about 50 degrees wide.
  It does not see a cyclist from behind or a car from the side.
- LiDAR is weak in bright sun, on glass, and on black or wet surfaces.
- A ramp can show as `STEP UP`.
- After the wearer steps down or up, the floor is searched again at once (the
  sensor moved by a step while the floor was out of view), so no stale drop or
  step stays. A step lower than 8 cm, or a ramp, can still give a stale alert
  for about 1.5 s.
- The detector knows only 80 kinds of things. A thing of another kind gets a
  frame only if it stands out in the image, and then the name can be wrong.
- The detector model makes the app 120 MB. Its licence is the YOLO (darknet)
  licence: see https://github.com/pjreddie/darknet.
- A thing that moves by itself (a person who walks) gets its new frame only
  with the next camera search, about 0.3 s later.
- No distance shows for a thing beyond 5 m.
- With **Critical hazards** or **Each approach**, a seated wearer gets no
  obstacle alert at all, also not for a thing that comes to them fast. Only
  the vehicle alert works then.
- With vibration on, quiet mode on the glasses shows no hazard text. If the
  phone is in a bag where the wearer cannot feel it, set **Vibration** to off.
- The sign reader takes one text block. It does not translate.
- ARKit keeps the camera on all the time for the depth data. "Camera for 1
  second" means that the text reader uses the image for 1 second.
- Not built: the covert trigger of scenario 04 (needs the Muse), and a change
  from sound to vibration when the place is loud.
- The relay has no login and no encryption. Use it only on a network you trust.
- This is a research prototype. It is not a safety device. Do the first tests
  indoors, and outdoors only with a second person.

## Without the Mac (later)

For a walk without the laptop, package the plugin (`npm run pack`) and run the
relay (`npm run relay`) on a small computer, or move the relay into the phone
app. Set the relay address at build time (`VITE_FEED_URL=ws://host:8787/feed`)
and add its origin to `permissions` in `plugin/app.json`.

## Next: the "invironment" path

The relay passes any JSON message to all clients. A Muse or MindMesh hub can
connect to `ws://<mac>:5173/feed?role=sensor` and send its own message type,
for example `{ "type": "state", "load": 0.7 }`. The plugin can then use it in
`policy.ts`, for example to show less when the wearer is overloaded.

## Android: Viron Sense on an ARCore phone

`android/` is an Android version of the sensing app. It does the same as the
iPhone app for depth and alerts, and sends the same `sense` frames to the same
relay (`src: "android-arcore"`), so the glasses plugin needs no change.

Most Android phones have no LiDAR scanner. The app uses the ARCore Depth API
(`DepthMode.AUTOMATIC`): depth from the motion of the camera, and from a
time-of-flight sensor if the phone has one. The phone must be on the ARCore
list of devices with depth support. If it is not, the app says so at Start.

| File | What it does |
|------|--------------|
| `DepthAnalyzer.kt` | Port of `DepthAnalyzer.swift`: same settings, bins, floor search. No Android code, so it runs in JVM tests. |
| `HazardAlert.kt` | Port of `HazardAlert.swift` (latch, trend, limits, modes, the order of the hazards), with `MotionTracker`, `NoteQueue` and the sound rule `SoundRoute`. No Android code. |
| `SenseFrame.kt` | The JSON of `plugin/src/types.ts`. No Android code. |
| `ArSensor.kt` | ARCore session, camera preview (GLSurfaceView), depth image to zones, 10 frames a second. |
| `AlertOutput.kt` | Vibration (`VibrationEffect` waveform) and stereo tones (`AudioTrack`). |
| `FeedClient.kt` | OkHttp WebSocket to `ws://<mac>:5173/feed?role=sensor`. Reconnects (0.5 s to 3 s), ping each 2 s, no backlog. |
| `MainActivity.kt` | Address, Start/Stop, preview, status, Vibration, Sound, Alert for, Test. |

Build and run (needs Android Studio, or a JDK 17+ and the Android SDK):

1. The Gradle wrapper jar is not in the repository. Open `android/` in
   Android Studio (it makes the wrapper), or run `gradle wrapper` in
   `android/` once with Gradle 8.11 or newer installed.
2. Connect the phone with USB debugging on, then `./gradlew installDebug`, or
   press **Run** in Android Studio.
3. Unit tests (no phone): `./gradlew test`. They are the synthetic scenes of
   `ios/Tests/main.swift` (flat floor, box, pole, kerb down, kerb up, low
   thing, portrait and landscape, two mount heights, walk over a kerb) and the
   alert filter (desk, walk to a wall, critical mode, a quiet hazard that must
   not hide a STOP, the sound rule, the JSON).
4. On the phone: type the address that `npm run qr` prints, select **Start**,
   allow the camera, and install Google Play Services for AR if it asks.
   Move the phone a little at the start: ARCore needs motion before it gives
   depth.

The sound rule is the same as on the iPhone, with Android device types:
sound only if each output is wired headphones, a USB headset, a BLE headset,
a hearing aid, or a Bluetooth device with a headphone name ("AirPods", "Buds",
"headphone", "headset", "earbud", "earphone"). Each tone is also pinned to that
device, and stops if Android moves it to another device. Android has no
silent-mode guard like iOS: the media stream plays in silent mode too.

Not in the Android version: people and things in view (no detector), the
vehicle alert (it needs the detector), pictures for the glasses, sign reading
(a `read` request shows "not available on Android yet"), the glasses mode
picker and the test log. Depth from motion is less exact than LiDAR, has
gaps on plain walls and in low light, and needs the phone to move.

Tested: the three files with no Android code, with JUnit on a plain JVM
(33 tests pass). The whole app compiles with kotlinc against the Android 35
platform, ARCore 1.46.0 and OkHttp 4.12.0. Not tested: a Gradle build, the
app on a phone, and any real depth data.
