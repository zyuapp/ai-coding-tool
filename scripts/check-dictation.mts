/**
 * Dictates in the running app: downloads the speech model, has Windows read a sentence into a sound file
 * and the model write it down, and holds the microphone where the computer has one. A computer without
 * one has to say so.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ElectronApplication } from "playwright-core";

const SENTENCE = "The quick brown fox jumps over the lazy dog.";
const DOWNLOAD_MS = 5 * 60_000;
/** Loaded only on a PC that has them already, which a computer that builds the app does and its users' may not. */
const RUNTIME = ["msvcp140.dll", "msvcp140_1.dll", "msvcp140_atomic_wait.dll", "vcruntime140.dll", "vcruntime140_1.dll"];

const READ_ALOUD = `
param($File, $Sentence)
Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, Sixteen, Mono
$voice.SetOutputToWaveFile($File, $format)
$voice.Speak($Sentence)
$voice.Dispose()
`;

function speech(folder: string) {
  const script = path.join(folder, "speak.ps1");
  const file = path.join(folder, "speech.wav");
  writeFileSync(script, READ_ALOUD);
  execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, file, SENTENCE], { stdio: "inherit" });
  return readFileSync(file).toString("base64");
}

export async function checkDictation(app: ElectronApplication, folder: string) {
  const resources = await app.evaluate(() => process.resourcesPath);
  for (const library of RUNTIME) assert.ok(existsSync(path.join(resources, "native", library)), `The package leaves out ${library}.`);

  /** The app's own dictation, asked of the running app itself. */
  const heard = await app.evaluate(async ({ app: running }, { audio, downloadMs }) => {
    const load = (process as unknown as { mainModule: NodeJS.Module }).mainModule.require.bind(process.mainModule);
    const host = (load(`${running.getAppPath()}/dist/main/main/desktop-dictation.js`) as typeof import("../src/main/desktop-dictation.ts")).desktopDictation();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The speech model took too long to download.")), downloadMs);
      host.onDictationModel(({ model, message }) => {
        if (model === "ready") resolve();
        if (model === "failed" || model === "unsupported") reject(new Error(message));
        if (model !== "missing" && model !== "downloading") clearTimeout(timer);
      });
      void host.downloadDictationModel();
    });
    const written = await host.transcribeAudio(audio);
    const held = await host.startDictation("check").then(() => new Promise((resolve) => setTimeout(resolve, 1_000))).then(() => host.stopDictation("check")).then(() => "recorded", (error: Error) => error.message);
    return { written, held };
  }, { audio: speech(folder), downloadMs: DOWNLOAD_MS });
  console.log("dictation:", JSON.stringify(heard));
  assert.match(heard.written, /quick brown fox/i);
  assert.match(heard.held, /^recorded$|No microphone is connected/);
}
