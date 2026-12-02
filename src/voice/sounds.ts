// Call sounds, synthesised. No audio assets: a ring, a ringback, and the
// join/leave/mute blips are a few oscillators, which means no CSP change
// in the shells, no download, and one place to tune. Everything here is
// best effort -- an AudioContext the browser refuses to start (no user
// gesture yet) fails silently, and a ring that could not sound still shows
// its overlay.
//
// The set was chosen by ear on 2026-12-01 to replace the telephone-exchange
// tones (a flat 660+880 Hz ring, the 440+480 Hz PSTN ringback): every
// sound is now a struck note that decays rather than a tone switched on
// and off, which is most of what made the old set sound dated. The ring is
// "Bounce, fuller" (a five-note figure in G over two low notes), the
// ringback is the same key's G-then-D knock, and the blips keep their old
// pitches and timing with a soft attack and a decay.

let context: AudioContext | null = null;
let room: AudioNode | null = null;
/** The rate the most recent context was built at; the Call Details readout. */
let lastRate: number | null = null;
let activeLoops = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function ctx(): AudioContext | null {
  try {
    if (!context) {
      context = new AudioContext();
      lastRate = context.sampleRate;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (context.state === "suspended") void context.resume();
    return context;
  } catch {
    return null;
  }
}

/**
 * A small synthetic room for the ring and ringback: a convolver whose
 * impulse response is 1.4 s of decaying stereo noise, mixed in at 0.22.
 * Generated once, so it is still no asset. Null where the browser will not
 * build one; the notes then play dry.
 */
function reverb(audio: AudioContext): AudioNode | null {
  if (room) return room;
  try {
    const length = Math.floor(audio.sampleRate * 1.4);
    const impulse = audio.createBuffer(2, length, audio.sampleRate);
    for (let channel = 0; channel < 2; channel++) {
      const data = impulse.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 3.2);
      }
    }
    const convolver = audio.createConvolver();
    convolver.buffer = impulse;
    const wet = audio.createGain();
    wet.gain.value = 0.22;
    convolver.connect(wet).connect(audio.destination);
    room = convolver;
    return room;
  } catch {
    return null;
  }
}

/**
 * Close once the last scheduled sound has ended and no loop is running;
 * ctx() builds a fresh context for the next sound.
 *
 * Closed rather than suspended (2026-12-02). A context takes the hardware's
 * sample rate when it is built and keeps it, and opening the microphone can
 * move that rate (iOS changes its audio session for a call; a Bluetooth
 * headset drops to 16 or 24 kHz). A context kept from before the microphone
 * opened then plays through a rate conversion, and on an iPhone home-screen
 * app every sound crackled in a call, the blips included (the maintainer's
 * report, against a web app on Android). A context per burst of sounds is
 * always built at the rate of the moment. Believed, not yet read on the
 * phone: Call Details' "Sample rate" row is the reading. Closing also gives
 * the platform's audio unit back, which suspending did for the heat it
 * cost (the maintainer's first device report).
 */
function idleAfter(seconds: number): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeLoops === 0 && context) {
      const closing = context;
      // The room is a node of this context and dies with it.
      context = null;
      room = null;
      void closing.close().catch(() => {});
    }
  }, seconds * 1000 + 250);
}

/** The sample rate the call sounds last played at, or null before any. */
export function soundsSampleRate(): number | null {
  return lastRate;
}

/** Overtones as [frequency ratio, level]. */
type Partials = readonly (readonly [number, number])[];
/** Soft keys: the fundamental with a little octave and twelfth. */
const KEYS: Partials = [[1, 1], [2, 0.3], [3, 0.12]];
/** Marimba-like: the bar's inharmonic overtones, faint. */
const MARIMBA: Partials = [[1, 1], [3.99, 0.22], [10.1, 0.05]];
/** Nearly pure: a faint octave for warmth. */
const WARM: Partials = [[1, 1], [2, 0.12]];
const PURE: Partials = [[1, 1]];

type Strike = {
  gain: number;
  /** The fundamental's decay scale in seconds: it is silent 4x this after the attack. */
  decay: number;
  partials: Partials;
  attack?: number;
  /** Low-pass cutoff in Hz; 0 for none. */
  cutoff?: number;
  /** How much of this note goes to the room, 0 for dry. */
  wet?: number;
};

/**
 * One struck note: each partial rises in `attack` and decays
 * exponentially, the higher ones sooner, through an optional low-pass and
 * room. This envelope -- not the pitches -- is the difference from the old
 * flat on/off tones.
 */
function strike(audio: AudioContext, frequency: number, at: number, note: Strike): void {
  const attack = note.attack ?? 0.004;
  const bus = audio.createGain();
  let out: AudioNode = bus;
  if (note.cutoff) {
    const lowpass = audio.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = note.cutoff;
    lowpass.Q.value = 0.5;
    bus.connect(lowpass);
    out = lowpass;
  }
  out.connect(audio.destination);
  const wet = note.wet ?? 0;
  const space = wet > 0 ? reverb(audio) : null;
  if (space) {
    const send = audio.createGain();
    send.gain.value = wet;
    out.connect(send).connect(space);
  }
  note.partials.forEach(([ratio, level], i) => {
    const osc = audio.createOscillator();
    const amp = audio.createGain();
    osc.type = "sine";
    osc.frequency.value = frequency * ratio;
    const decay = note.decay / (1 + i * 1.6);
    const end = at + attack + decay * 4;
    amp.gain.setValueAtTime(0.0001, at);
    amp.gain.exponentialRampToValueAtTime(note.gain * level, at + attack);
    amp.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(amp).connect(bus);
    osc.start(at);
    osc.stop(end + 0.05);
  });
}

/** Equal-tempered pitches used below, A4 = 440 Hz. */
const G3 = 196.0;
const D4 = 293.66;
const G4 = 392.0;
const D5 = 587.33;
const C5 = 523.25;
const E5 = 659.26;
const G5 = 783.99;
const B5 = 987.77;
const D6 = 1174.66;

type Loop = { stop: () => void };

/**
 * A repeating pattern until stopped. `period` is the cycle length; `tail`
 * is how long a cycle's last note and its room keep sounding after the
 * cycle starts, which is how long to wait before suspending.
 */
function loop(
  pattern: (audio: AudioContext, at: number) => void,
  period: number,
  tail: number,
): Loop | null {
  const audio = ctx();
  if (!audio) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  activeLoops += 1;
  const cycle = (): void => {
    if (stopped) return;
    pattern(audio, audio.currentTime);
    timer = setTimeout(cycle, period * 1000);
  };
  cycle();
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      activeLoops -= 1;
      if (timer) clearTimeout(timer);
      idleAfter(tail);
    },
  };
}

/**
 * The caller's side: two quiet low notes a fifth apart (G, then D), every
 * 3 s -- the ring's key, so both ends of a call sound like one family.
 * Ends 2.6 s after the cycle starts, plus the room.
 */
export function startRingback(): Loop | null {
  return loop((audio, at) => {
    const note: Strike = { gain: 0.09, decay: 0.4, partials: MARIMBA, wet: 1 };
    strike(audio, G4, at, note);
    strike(audio, D5, at + 0.22, { ...note, decay: 0.6 });
  }, 3, 4);
}

/**
 * The callee's side: a syncopated five-note figure on soft keys (G D B G D)
 * over a low G and D on beats one and three, every 2.2 s. The high notes
 * are about 5 dB under the low ones' peak and lose their top above 3 kHz,
 * so the figure blends into the bass instead of pinging over it (the
 * balance was set by ear: the audition's "mellow" mix, highs -3 dB).
 * Ends 3.4 s after the cycle starts, plus the room.
 */
export function startRing(): Loop | null {
  return loop((audio, at) => {
    const top: Strike = { gain: 0.0637, decay: 0.32, partials: KEYS, cutoff: 3000, wet: 1 };
    strike(audio, G5, at, top);
    strike(audio, D6, at + 0.12, top);
    strike(audio, B5, at + 0.36, top);
    strike(audio, G5, at + 0.48, top);
    strike(audio, D6, at + 0.6, { ...top, decay: 0.7 });
    const low: Strike = { gain: 0.08, decay: 0.3, partials: WARM, attack: 0.01, cutoff: 900, wet: 0.5 };
    strike(audio, G3, at, low);
    strike(audio, D4, at + 0.36, low);
  }, 2.2, 4.8);
}

export function blip(kind: BlipKind): void {
  playBlip(kind);
  idleAfter(BLIP_SECONDS);
}

/**
 * `video` is the only one of these that announces somebody *else's* doing
 * rather than confirming your own, so it is the only one that has to be
 * pleasant rather than merely short: a rising fifth, two soft notes.
 * Deliberately unlike `join`, which it would otherwise be confused with --
 * somebody arriving and somebody turning a camera on are different events
 * and a listener should not have to guess.
 */
export type BlipKind = "join" | "leave" | "mute" | "unmute" | "video";

/** The longest blip (video's second note) has decayed 1.3 s after it starts. */
const BLIP_SECONDS = 1.3;

/**
 * A blip note: a pure tone with a 15 ms attack and an exponential decay,
 * dry. `seconds` is the old flat tone's length, kept so the timing and
 * relative weight of each blip are unchanged.
 */
function round(audio: AudioContext, frequency: number, at: number, seconds: number, gain: number): void {
  strike(audio, frequency, at, {
    gain: gain * 1.15,
    decay: seconds * 1.4,
    partials: PURE,
    attack: 0.015,
  });
}

function playBlip(kind: BlipKind): void {
  const audio = ctx();
  if (!audio) return;
  const at = audio.currentTime;
  switch (kind) {
    case "join":
      round(audio, C5, at, 0.09, 0.1);
      round(audio, G5, at + 0.09, 0.12, 0.1);
      return;
    case "leave":
      round(audio, G5, at, 0.09, 0.1);
      round(audio, C5, at + 0.09, 0.12, 0.1);
      return;
    case "mute":
      round(audio, G4, at, 0.08, 0.08);
      return;
    case "unmute":
      round(audio, D5, at, 0.08, 0.08);
      return;
    case "video":
      round(audio, E5, at, 0.14, 0.075);
      round(audio, B5, at + 0.14, 0.2, 0.065);
      return;
  }
}
