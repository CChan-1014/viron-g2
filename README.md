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
| Wall at one side, nearer than 1.5 m | none if the sound plays; 1 if no sound can play | soft tick in the ear of that side | 1.2 s |

| Vehicle on a collision course | 2, strong | two tones that go up, in the ear of that side | 0.25 s |
| Note that is not urgent | 1, soft | two soft tones | one time |

An alert for a thing that is only there is a nuisance: the computer on the
desk, a person who walks past, the shelf at the side. While the wearer walks,
the eyes and the mind are busy, so only a hazard that needs an action now must
get through. **Alert for** (in **Settings**) selects the rule:

| Alert for | A pulse comes when |
|-----------|--------------------|
| Critical hazards (default) | The wearer walks, the hazard comes nearer, and the contact is 2 seconds away or less. A stop hazard or a near drop also gets a pulse. |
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

### Test cue

The first step of a test session: **Test cue** on the plugin page, or
**Test cue: left ear, right ear, glasses** in the settings of Viron Sense.
The phone plays a tone in the left ear and then in the right ear, each with
one vibration. At the same time the glasses show `◀ TEST`, then `TEST ▶`,
then `done`. The bottom line says if the system is live and if the headband
is on the head: `Phone live | Muse on head`.

### Read a sign


A long press on a temple of the glasses, or **Read sign** in Viron Sense,
starts it. The phone reads the text in the camera image for 1 second (Apple
Vision, on the phone). It takes the large text near the middle of the image.
The text shows at the bottom edge of the glasses, and the phone says it in
AirPods if **Sound** is on. No image and no text goes to a server. While it
reads, the glasses show `◉ CAMERA: reading`.

The cue also says where the sign is in the view of the camera. A sign at a
side gets an arrow on the glasses (`▶ Entrance`), a soft tick in the ear of
that side, and the words: "Entrance, on your right". A sign in the middle
gets no arrow, and the word "ahead".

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

## What is tested, and what is not

Tested on this Mac:

- The plugin in the Even Hub simulator 0.9.5 with SDK 0.0.16: page creation,
  text updates, tap, double-tap, hot reload.
- The display policy and the frame layout (10 unit tests) and the full path mock sensor, relay,
  plugin (`npm run e2e`).
- The Muse bridge with a made-up headband (`npm test`: 40 tests in all), and
  in the plugin page in a browser: the level follows the made-up signal, and
  the made-up signals of the wearer start, cancel and stop the silent SOS and
  start the sign reader.
- The phone app with the silent capture compiles with Xcode 27.2 for the
  iPhone, with no errors and no warnings.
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
- After the wearer steps down or up, a stale alert can stay for about 1.5 s.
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
- The silent trigger of scenario 04 is built, but its limits are not tested
  on a real head. Not built: a silent alert to another person, and a change
  from sound to vibration when the place is loud.
- In frames mode, hazard text hides the silent SOS line.
- The vibration of the phone has no side. With no sound, a hazard at the
  left and a hazard at the right feel the same.
- The side of a sign is its place in the camera image. The reader does not
  read an arrow that is printed on the sign.
- A person who comes from the side is found only when 1.5 m away or nearer.
  The camera looks ahead (about 50 degrees), and only vehicles get the
  collision check.
- The relay has no login and no encryption. Use it only on a network you trust.
- This is a research prototype. It is not a safety device. Do the first tests
  indoors, and outdoors only with a second person.

## Without the Mac (later)

For a walk without the laptop, package the plugin (`npm run pack`) and run the
relay (`npm run relay`) on a small computer, or move the relay into the phone
app. Set the relay address at build time (`VITE_FEED_URL=ws://host:8787/feed`)
and add its origin to `permissions` in `plugin/app.json`.

## The "invironment" path: Muse headband

A Muse headband gives the state of the wearer to the same feed as the phone.

```
Muse --Bluetooth--> MuseLog (phone) --OSC, Wi-Fi--> Muse bridge (Mac) --> relay --> glasses plugin
```

MuseLog is not changed. The bridge (`plugin/muse/bridge.ts`) reads the OSC
stream that MuseLog already sends, and sends one `muse` message to the feed
2 times a second.

1. Start the dev server (`npm run dev`), then the bridge: `npm run muse`. The
   bridge prints the address of this computer.
2. Phone and Mac on the same Wi-Fi. In MuseLog: connect the headband, open
   OSC Streaming Settings, set Target IP to that address, port 5000,
   "Full-rate raw EEG" on, then Start Streaming.
3. Keep MuseLog open and in front, with the phone screen on.
4. The line "Muse" on the plugin page shows the state. In live mode, the
   bottom line of the glasses shows it too ("Muse 62%").

The `muse` message:

| key | meaning |
|---|---|
| `state` | `ok`, `settling` (the first 30 seconds), or `no_claim` |
| `reason` | why there is no claim, for example `poor contact: TP9, AF7` |
| `contact` | contact for TP9, AF7, AF8, TP10: 1 good, 2 medium, 4 bad |
| `index` | band-power ratio of the EEG, (beta + gamma) / (alpha + theta) |
| `level` | the index in the range of the last 5 minutes, 0 to 1 |
| `acc` | accelerometer of the headband, in g |

Rules, the same as in MuseLog:

- The level is an estimate of arousal. It is not emotion, stress, focus or
  thought. Muscle activity of the jaw, the forehead and the neck also raises
  it.
- No number without contact: at least 3 of the 4 electrodes must have contact
  1 or 2, and at least 2 must have contact 1. If not, the state is `no_claim`.
  A window without a claim does not change the session range.
- The bridge calculates the band powers from the raw EEG (2-second windows),
  for each electrode, and uses the median.

Test without a headband: `npm run muse:fake` sends a made-up headband to the
bridge (`--contact 4,4,2,1` for bad contact, `--rate 64` for full rate off).
`npm test` includes the bridge logic on a simulated clock, and the full path
made-up headband, OSC, bridge, relay, feed client.

Not tested: a real headband with this bridge, and the real G2. With
"Full-rate raw EEG" off, MuseLog sends each 4th sample with no filter, so
noise from 34 to 49 Hz adds to the beta band: keep it on. The glasses do not
use the level for a decision yet.

### Signals of the wearer

The bridge also finds 4 deliberate signals (`plugin/muse/gestures.ts`) and
sends each one as a `gesture` message. These are muscle and movement signals.
They are not thought.

| signal | what the wearer does | sensor |
|---|---|---|
| `clench2` | 2 short jaw clenches | ear electrodes TP9 and TP10 |
| `blink2` | 2 fast blinks, one after the other | ear electrodes TP9 and TP10 |
| `nod` | head down and back up | accelerometer |
| `shake` | head left, right, left | accelerometer |

The default is no operation. A signal counts only with its full pattern and
with quiet before and after it: one clench, 3 clenches, a long clench, speech,
one blink, a look to a side, a head that stays down, and steps give nothing.
An electrode with bad contact switches its detector off. The bridge prints
each signal that it finds, so `npm run muse` is also the way to practise.

Silent SOS (scenario 04 of the specification), in `plugin/src/intent.ts`:

1. 2 jaw clenches. The glasses ask: `SOS?  nod or clench = yes`.
2. In 6 seconds: a nod, or 2 more jaw clenches, is yes. A shake of the head,
   or no answer, is no, and nothing occurs.
3. Yes: the phone gives one vibration and no sound, writes `sos` to the log,
   and saves one camera picture a second to a folder `sos-<time>` in its
   Documents folder (Files app: On My iPhone > Viron Sense). Nothing leaves
   the phone. The glasses show `● SOS on`, and then a small `●` at the bottom
   while the capture is on.
4. The same signals stop the capture. The capture also stops with **Stop**,
   and after 900 pictures (15 minutes).

One signal alone never starts a capture. If the phone does not answer in 2.5
seconds, the glasses say so.

Touch, for when the headband has no good signal: a swipe on a temple asks,
and a tap is yes. In the phone app: **Silent SOS**. On the plugin page:
**Ask**, then **Switch**.

Sign reading: 2 blinks start the 1-second sign reader, only while the phone
says that the wearer stands still.

Test without a headband: in the terminal of `npm run muse:fake`, the keys
`c`, `b`, `n` and `s` make the 4 signals.

Tune the signals to a wearer:

```bash
npm run muse:record      # 3 minutes with prompts; stop npm run muse first
npm run muse:replay      # hits and false alarms of the detectors on that file
```

The recording goes to `plugin/muse/recordings/`. It is personal data and is
not in Git.

Tested on a real head, one wearer, one recording of 195 seconds
(2026-12-09), after the limits were set from that same recording:

| signal | found | false alarms |
|---|---|---|
| `clench2` | 5 of 5 | 0 in the parts with speech, movement and head turns |
| `blink2` | 4 of 5 | 0 |
| `nod`, `shake` | 0 of 5 | MuseLog sent no accelerometer data, so these cannot work |

The limits and the test use the same recording, so the true rates are lower.
A second recording, and a second wearer, are necessary. What the recording
showed is at the top of `plugin/muse/gestures.ts`. The first limits, from
typical values, found 1 of 20 signals.

Known limits:

- Until the accelerometer data comes, yes is 2 more jaw clenches, and no is
  to wait 6 seconds.
- Chewing is a jaw clench. 2 bites with quiet around them open the question.
  The question starts nothing by itself.
- 2 natural blinks less than 0.5 second apart start the sign reader.
- The 2 blinks must be fast: less than 0.5 second apart.
- The swipe on a real G2, and the capture on the phone (pictures,
  vibration), are not tested. The capture is pictures only: no sound
  recording, and no message to another person.
