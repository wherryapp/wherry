# rust-sdks-mac-channels.patch

One commit on `wherryapp/rust-sdks`, on top of `06f0a5d` (the revision
`Cargo.toml` pins today), written 2026-12-15 for rows D-113 and D-114 in
`docs/regression/desktop.md`: on macOS, `webrtc-sys/src/adm_proxy.cpp` asks
libwebrtc's audio module for stereo playout and stereo recording whatever the
device's channel count. Branch `wherry/mac-channels`, commit `3c3140d`.
**Committed locally only** (`/Volumes/Scratch/rust-sdks`); it is not on
GitHub until the maintainer approves the push, and `Cargo.toml`'s `rev` and
`LIVEKIT_REV` move to it only after that. Like the others it is meant to go
upstream as its own pull request.

## What was wrong

Reported by the maintainer on v0.5.0, 2026-12-15, in a Mac-to-Mac call on
the native engine: the far end was heard **in the left speaker only**, and the
call sounded worse than expected. The Mac's output was a Focusrite Scarlett
6i6, which presents **6 output channels and 6 inputs**.

**libwebrtc turns stereo off for any device that is not exactly two
channels.** `AudioMixerManagerMac::StereoPlayoutIsAvailable` answers
`_noOutputChannels == 2` (and the recording twin `_noInputChannels == 2`), and
`adm_helpers::Init` passes that straight to `SetStereoPlayout`/
`SetStereoRecording` when the call's first PeerConnection is created. So on a
6-channel interface, an HDMI monitor with 8, or any multichannel device,
`AudioDeviceMac` plays a **mono** stream.

**CoreAudio puts that mono stream in channel 1 alone.** `AudioDeviceMac`
converts its format to the device's with `AudioConverterNew` and sets no
channel map. Measured on this Mac with the same formats (SInt16 interleaved
in, Float32 interleaved out, 48 kHz, no map; a scratch C program against
AudioToolbox):

| Conversion | Channels out |
|---|---|
| 1 → 2 | ch1 = ch2 = the signal (a stereo device is fine) |
| 1 → 6, 1 → 8 | **ch1 = the signal, every other channel 0** |
| 2 → 2 | L, R |
| 2 → 6 | ch1 = L, ch2 = R, the rest 0 |

And on capture, from a device with 2 or 6 inputs to one channel, **input 1
alone** reaches the call (input 2 reads 0); to two channels, input 1 → L and
input 2 → R.

So a call on a multichannel output device is heard from the first speaker
only, and only the first input of a multichannel interface is ever sent.
Neither is new in v0.5.0: the fork revision did not change between v0.4.1
and v0.5.0.

## The change

On macOS only (`WEBRTC_MAC` and not `WEBRTC_IOS`), the proxy:

- answers `StereoPlayoutIsAvailable` and `StereoRecordingIsAvailable` with
  true, so `adm_helpers::Init` asks for stereo;
- asks the platform module for stereo again immediately before
  `InitPlayout` and `InitRecording`, but only when that side is not already
  initialised (changing the channel count of a running stream is not safe).
  The second half is needed because `AudioDeviceMac` *lowers*
  `_playChannels`/`_recChannels` to 1 for a one-channel device and never
  raises them again, so a mono device chosen once would otherwise leave every
  later device mono.

Why it is safe: `AudioDeviceMac::InitPlayout` and `InitRecording` still fall
back to mono for a device with one channel; stereo playout to an N-channel
device puts left and right on channels 1 and 2 (the table above); and a
stereo capture is mixed down to the mono send by `AudioTransportImpl`
(`InitializeCaptureFrame` takes the minimum of the input and send channel
counts), which is what already happened for every **two**-input device. So
for a headset, built-in speakers or a two-channel USB device nothing changes;
a multichannel interface now plays on both speakers and sends inputs 1 and 2
mixed (a microphone in 1 and an instrument in 2 are both heard).

## Read on the Mac, 2026-12-15

A debug shell (`scripts/regress/shell-dev.sh`, `WHERRY_WEBRTC_LOG=1`) in a
local call against a browser-pane peer sending a 440 Hz tone, output and
input both the platform default, the Scarlett 6i6:

- **Before** (the pinned `06f0a5d`): `SetStereoPlayout(0)`,
  `SetPlayoutChannels(1)`, `SetStereoRecording(0)`,
  `Stereo recording unavailable on this device`, `SetRecordingChannels(1)`.
- **After** (`3c3140d`): `SetStereoPlayout(1)`, `Ouput stream format …
  mChannelsPerFrame = 6`, `SetPlayoutChannels(2)`, `StartPlayout`;
  `SetStereoRecording(1)`, `Input stream format … mChannelsPerFrame = 6`,
  `SetRecordingChannels(2)`, `StartRecording`. Playout ran clean,
  `[PLAY: 10000msec, 48kHz] callbacks: 1000 … rate diff: 0%, level: 6634`
  (the peer's tone). The peer received the shell's audio with `+0
  concealed`, sealed, 0 frames failed.

**Verified:** the channel decision before and after, and the conversion each
decision leads to (the table). **Not measured:** sound out of the Scarlett's
second output read at the device (no loopback on this interface), and a real
signal through input 2 reaching the peer; both are row D-113/D-114's hand
checks.
