# rust-sdks-mac-one-or-two-devices.patch

One commit on `wherryapp/rust-sdks`, on top of `3c3140d`, written 2026-12-22
for rows D-129 and D-130. Branch `wherry/mac-one-or-two-devices`, commit
`44cbc2a2`. **Not pushed**, so `Cargo.toml` and `LIVEKIT_REV` still name
`3c3140d`. Goes upstream as its own pull request, like the others.

## What was wrong

The maintainer's Mac check of v0.5.3: voice from the Mac "rapidly in and out",
slower, falling further behind, unusable. His log has the moment: a microphone
switch that took exactly two seconds.

libwebrtc's `AudioDeviceMac` drives a microphone and a speaker that are the
same device with one IOProc and two devices with one each. That is one flag for
both sides (`_twoDevices`), and either side's init rewrites it against whatever
device the other side opened *last*, however long ago. The side already running
is never told. Two consequences, both read on the Mac:

- **Silence.** Recording starts first (it always does: we publish at connect
  and playout waits for the first remote track), compares the microphone with a
  stale speaker and calls it two devices. Playout then opens the microphone's
  own device, the flag flips to one, and `StartPlayout`, seeing one device
  already recording, starts nothing.
- **Two microphones at once.** With the flag flipped, `StopRecording` takes the
  one-device branch, waits two seconds for an IOProc that is not there, and
  leaves the microphone's running. The next one starts beside it and both write
  to one buffer: `[REC] rate: 95990, rate diff: 100%`. The far end gets blocks
  of two devices in turn at half speed, later and later.

It needs the microphone and speaker on one device (an audio interface, a
headset) and a stale speaker: a default that changed since launch, or a chosen
speaker different from the last one. It is as old as the native engine; the
"lagging" report of 2026-12-15 is believed to be the same fault.

## The change

`AdmProxy::MacInit`, macOS only: refresh the idle side's device before the
first init, and when an init would change the answer, stop the running side
under the old answer and start it again under the new one. It also remembers a
chosen device by id rather than index (an index moves when anything is plugged
in), and keeps `*IsAvailable`, `InitSpeaker` and `InitMicrophone` from
rewriting the flag under a running side.

## Read on the Mac, 2026-12-22

Speech played into a loopback device, recorded at a Chrome peer, its envelope
matched against the original (1.00 is identical):

| | Before | After |
|---|---|---|
| Same device for both, nothing switched | sent 0.99; **nothing played** | both directions |
| Then the microphone switched away | 95,990 samples/s, match 0.3 to 0.7 | 48,000/s, 0.98 |
| Seven switches of both, two mutes | not run | 0.97 |
| A second call after a switch | not run | 0.98 |

**Not read:** a device unplugged mid-call, and a call by ear on the
maintainer's own interface.
