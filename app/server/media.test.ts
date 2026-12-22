import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { dropThumbnails, thumbnail } from './media.ts';

/** A 400×400 picture with a 100×300 dark garment in the middle of the given backdrop. */
const picture = (backdrop: string) =>
  sharp({ create: { width: 400, height: 400, channels: 3, background: backdrop } })
    .composite([{ input: { create: { width: 100, height: 300, channels: 3, background: '#223344' } }, left: 150, top: 50 }])
    .png();

test('a cut thumbnail loses a studio packshot’s empty margin, a photo stays whole, and both go with their source', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-media-'));
  try {
    fs.mkdirSync(path.join(dir, 'media', 'packshots'), { recursive: true });
    const size = async (file: string) => { const m = await sharp(file).metadata(); return [m.width, m.height]; };
    for (const [name, backdrop, expected] of [['studio', '#fdfdfb', [100, 300]], ['photo', '#8a7355', [400, 400]], ['blank', '#ffffff', null]] as const) {
      const rel = `media/packshots/${name}.png`;
      if (name === 'blank') await sharp({ create: { width: 400, height: 400, channels: 3, background: backdrop } }).png().toFile(path.join(dir, rel));
      else await picture(backdrop).toFile(path.join(dir, rel));
      const whole = await thumbnail(dir, dir, rel, rel, 480);
      const cut = await thumbnail(dir, dir, rel, rel, 480, true);
      assert.notEqual(cut, whole, 'the two sizes of one picture are cached apart');
      assert.deepEqual(await size(whole), [400, 400]);
      if (expected) assert.deepEqual(await size(cut), expected, name);
      else assert.ok((await size(cut))[0]! > 0, 'an empty picture still gives a thumbnail');
      dropThumbnails(dir, rel);
      assert.equal(fs.existsSync(whole) || fs.existsSync(cut), false, `${name}: no thumbnail is left behind`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the cut follows a picture larger than the copy it is measured on, turned the way it is shown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-media-'));
  try {
    fs.mkdirSync(path.join(dir, 'media', 'packshots'), { recursive: true });
    // Stored 1500×1200 and shown turned a quarter (EXIF 6): the 300×900 garment is shown 900 wide and 300 high.
    const rel = 'media/packshots/turned.jpg';
    await sharp({ create: { width: 1500, height: 1200, channels: 3, background: '#ffffff' } })
      .composite([{ input: { create: { width: 300, height: 900, channels: 3, background: '#223344' } }, left: 900, top: 150 }])
      .withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toFile(path.join(dir, rel));
    const { data, info } = await sharp(await thumbnail(dir, dir, rel, rel, 960, true)).raw().toBuffer({ resolveWithObject: true });
    assert.ok(Math.abs(info.width - 900) <= 12 && Math.abs(info.height - 300) <= 12, `${info.width}×${info.height}`);
    const middle = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
    assert.ok(data[middle]! < 80, 'the garment is what is kept');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
