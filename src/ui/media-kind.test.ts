import assert from "node:assert/strict";
import { test } from "node:test";
import { mediaFileName, playableMedia, soloPlayback, videoBox } from "./media-kind";

test("listed types play, as video or audio", () => {
  for (const type of ["video/mp4", "video/webm", "video/quicktime", "video/x-m4v"]) {
    assert.equal(playableMedia(type, "a")?.kind, "video", type);
  }
  for (const type of [
    "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/wav",
    "audio/x-wav", "audio/ogg", "audio/webm", "audio/flac",
  ]) {
    const media = playableMedia(type, "a");
    assert.equal(media?.kind, "audio", type);
    assert.equal(media?.type, type);
  }
});

test("the type is normalised, so the sender's string is never passed on", () => {
  assert.equal(playableMedia(' Video/MP4 ; codecs="avc1"', "")?.type, "video/mp4");
});

test("anything else is a file, whatever it is called", () => {
  for (const type of ["video/x-matroska", "application/pdf", "text/html", "constructor", "__proto__"]) {
    assert.equal(playableMedia(type, "film.mp4"), null, type);
  }
});

test("with no type, the name's extension answers, from the same list", () => {
  assert.equal(playableMedia("application/octet-stream", "Clip.MOV")?.type, "video/quicktime");
  assert.equal(playableMedia("", "song.mp3")?.type, "audio/mpeg");
  assert.equal(playableMedia("", "film.mkv"), null);
  assert.equal(playableMedia("", "mp4"), null);
  assert.equal(playableMedia("", "x.constructor"), null);
});

test("a name the OS would run stays a chip, which carries the warning", () => {
  assert.equal(playableMedia("video/mp4", "holiday.mp4.exe"), null);
});

test("a download is named even when the sender named nothing", () => {
  const media = playableMedia("audio/mp4", "");
  assert.ok(media);
  assert.equal(mediaFileName(undefined, media), "audio.m4a");
  assert.equal(mediaFileName("memo.m4a", media), "memo.m4a");
});

test("a video's box follows its dimensions, within bounds", () => {
  assert.equal(videoBox(1920, 1080).aspectRatio, String(1920 / 1080));
  assert.equal(
    videoBox(1080, 1920).width,
    `max(12rem, min(1080px, calc(20rem * ${1080 / 1920})))`,
  );
  assert.equal(videoBox(10_000, 10).aspectRatio, "2.5");
  assert.equal(videoBox(10, 10_000).aspectRatio, "0.5");
});

test("no usable dimensions is a 16:9 box", () => {
  for (const [width, height] of [
    [undefined, undefined], [0, 100], [100, -1], [Number.NaN, 5], [Infinity, 5],
  ] as const) {
    assert.deepEqual(videoBox(width, height), {
      aspectRatio: String(16 / 9),
      width: "20rem",
      maxWidth: "100%",
    });
  }
});

test("starting one player pauses the one before, and only that", () => {
  const paused: string[] = [];
  const player = (id: string) => ({ pause: () => void paused.push(id) });
  const [a, b] = [player("a"), player("b")];
  const solo = soloPlayback();
  solo.claim(a);
  solo.claim(a);
  assert.deepEqual(paused, []);
  solo.claim(b);
  assert.deepEqual(paused, ["a"]);
  solo.release(b);
  solo.claim(a);
  assert.deepEqual(paused, ["a"]);
});
