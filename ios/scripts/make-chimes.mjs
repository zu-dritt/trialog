#!/usr/bin/env node
// The two paging chimes (lib/paging.ts, apnsForLevel), made from plain sine tones so the app ships
// no third-party audio (card rm_64834d23d06f4952):
//   alarm.caf  «urgent»: something is down. Three rising two-tone beeps, about 2 s, hard to miss.
//   knock.caf  «needs you»: a decision or a wait. Two soft low knocks, under a second.
// Writes 16-bit mono WAV files and, on a Mac, turns them into the .caf files the app bundles
// (afconvert, 16-bit PCM, 44.1 kHz). The app folder is synced into the Xcode project, so the files
// ship as they are. Run on a Mac from the repository root: node ios/scripts/make-chimes.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 44100;

/** A tone: frequency (Hz), start and length (s), loudness 0–1, attack and decay (s). */
function tone(samples, { hz, at, length, gain, attack = 0.005, decay = length, harmonics = [[1, 1]] }) {
  const start = Math.round(at * RATE);
  const n = Math.round(length * RATE);
  for (let i = 0; i < n && start + i < samples.length; i += 1) {
    const t = i / RATE;
    const rise = Math.min(1, t / attack);
    // A 10 ms fade at the end, so a tone cut short while still loud doesn't click.
    const fall = Math.exp(-t / (decay / 4)) * Math.min(1, (n - i) / (0.01 * RATE));
    let v = 0;
    for (const [mult, weight] of harmonics) v += weight * Math.sin(2 * Math.PI * hz * mult * t);
    samples[start + i] += gain * rise * fall * v;
  }
}

function wav(samples) {
  const peak = Math.max(1e-9, ...samples.map(Math.abs));
  const scale = 0.85 / peak;
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s * scale)) * 32767), i * 2));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

export function alarm() {
  const s = new Float64Array(Math.round(2.1 * RATE));
  // Three pairs, each a step higher: 880→1175 Hz, then 988→1319, then 1047→1397.
  const pairs = [[880, 1175], [988, 1319], [1047, 1397]];
  pairs.forEach(([lo, hi], k) => {
    const at = k * 0.68;
    const bright = [[1, 1], [2, 0.25], [3, 0.12]];
    tone(s, { hz: lo, at, length: 0.26, gain: 0.9, attack: 0.004, decay: 0.5, harmonics: bright });
    tone(s, { hz: hi, at: at + 0.28, length: 0.3, gain: 0.9, attack: 0.004, decay: 0.55, harmonics: bright });
  });
  return Array.from(s);
}

export function knock() {
  const s = new Float64Array(Math.round(0.75 * RATE));
  // A knock: a low thump (150 Hz with a little 320 Hz body) that dies fast, twice.
  for (const at of [0, 0.22]) {
    tone(s, { hz: 150, at, length: 0.2, gain: 1, attack: 0.002, decay: 0.12, harmonics: [[1, 1], [2.13, 0.45], [3.4, 0.15]] });
  }
  return Array.from(s);
}

export { wav };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../Trialog');
  const work = mkdtempSync(path.join(tmpdir(), 'chimes-'));
  try {
    for (const [name, samples] of [['alarm', alarm()], ['knock', knock()]]) {
      const source = path.join(work, `${name}.wav`);
      writeFileSync(source, wav(samples));
      execFileSync('afconvert', ['-f', 'caff', '-d', 'LEI16@44100', '-c', '1', source, path.join(app, `${name}.caf`)]);
      console.log(`wrote ${path.join(app, `${name}.caf`)}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
