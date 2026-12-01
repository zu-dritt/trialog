// The paging chimes (card rm_64834d23d06f4952): every sound the hub asks for is in the app, as a
// Core Audio file iOS can play for a notification (under 30 seconds), made by ios/scripts/make-chimes.mjs.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PAGE_LEVELS, apnsForLevel } from '../lib/paging';

const app = path.resolve(__dirname, '../ios/Trialog');

/** Reads a CAF file's format and length from its chunks (Apple's Core Audio Format). */
function caf(file: string): { formatId: string; rate: number; channels: number; bits: number; seconds: number } {
  const b = readFileSync(file);
  assert.equal(b.toString('latin1', 0, 4), 'caff', `${file} is a CAF file`);
  let at = 8;
  let desc: { formatId: string; rate: number; channels: number; bits: number; bytesPerPacket: number } | null = null;
  let dataBytes = 0;
  while (at + 12 <= b.length) {
    const type = b.toString('latin1', at, at + 4);
    const size = Number(b.readBigInt64BE(at + 4));
    const body = at + 12;
    if (type === 'desc') {
      desc = { rate: b.readDoubleBE(body), formatId: b.toString('latin1', body + 8, body + 12), bytesPerPacket: b.readUInt32BE(body + 16), channels: b.readUInt32BE(body + 24), bits: b.readUInt32BE(body + 28) };
    }
    // The data chunk starts with a 4-byte edit count; its size may be -1 («to the end of the file»).
    if (type === 'data') dataBytes = (size < 0 ? b.length - body : size) - 4;
    if (size < 0) break;
    at = body + size;
  }
  assert.ok(desc, 'has a desc chunk');
  return { formatId: desc.formatId, rate: desc.rate, channels: desc.channels, bits: desc.bits, seconds: dataBytes / desc.bytesPerPacket / desc.rate };
}

test('every chime the hub asks for is in the app, short enough for a notification', () => {
  const sounds = [...new Set(PAGE_LEVELS.map((l) => apnsForLevel(l).sound).filter((s): s is string => !!s && s !== 'default'))];
  assert.deepEqual(sounds.sort(), ['alarm.caf', 'knock.caf']);
  for (const sound of sounds) {
    const file = path.join(app, sound);
    assert.ok(existsSync(file), `${sound} is in ios/Trialog (synced into the Xcode project)`);
    const info = caf(file);
    assert.equal(info.formatId, 'lpcm', `${sound}: linear PCM, which notification sounds may use`);
    assert.deepEqual([info.rate, info.channels, info.bits], [44100, 1, 16], sound);
    assert.ok(info.seconds > 0.3 && info.seconds < 30, `${sound}: ${info.seconds} s; iOS plays the default chime for anything 30 s or longer`);
  }
  assert.ok(Math.abs(caf(path.join(app, 'alarm.caf')).seconds - 2.1) < 0.01, 'the alarm is about two seconds');
  assert.ok(caf(path.join(app, 'knock.caf')).seconds < 1, 'the knock is under a second');
});
