import assert from "node:assert/strict";
import { test } from "vitest";
import { wavSamples } from "../../src/main/dictation-audio.ts";
import { speechWav } from "../../src/main/speech-wav.ts";

/** A 32-byte block and what ffmpeg reads from them. */
const PACKED = Buffer.from("UklGRlQAAABXQVZFZm10IBQAAAARAAEAgD4AABYjAAAgAAQAAgA5AGZhY3QEAAAAOAAAAGRhdGEgAAAAAAAAAHd3d3cHvayqCDJUQyMCkMvMy6qJEDQ1NBKBqf0=", "base64");
const SAMPLES = [0, 11, 41, 104, 240, 533, 1164, 2521, 5431, 11667, 12558, 3643, -4662, -14370, -20896, -26828, -32221, -32768, -31877, -27825, -22669, -16642, -7727, 578, 10286, 19422, 25354, 30747, 31727, 32618, 30187, 25031, 19004, 11710, 2885, -5420, -15128, -21654, -27586, -30821, -31801, -30910, -28479, -21849, -15609, -6694, 1611, 11319, 20455, 26387, 29622, 32563, 31672, 29241, 25558, 18192, 3484];

test("a packed recording is written out as the samples it holds, and one that would come to too much is refused", () => {
  const read = wavSamples(speechWav(PACKED, 1_000)!);
  assert.equal(read.sampleRate, 16_000);
  assert.deepEqual([...read.samples].map((sample) => Math.round(sample * 32_768)), SAMPLES);
  assert.equal(speechWav(PACKED, SAMPLES.length * 2 - 1), null);
});
