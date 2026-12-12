import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { convertFileToWebp, isRasterImageExt } from '../lib/imageWebp.js';
import { detectCrawler } from '../lib/infra/crawlLog.js';

test('convertFileToWebp converts PNG uploads to .webp and removes source file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-webp-'));
  try {
    const srcPng = path.join(tmpDir, 'sample-banner.png');
    await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 109, g: 31, b: 51 } },
    }).png().toFile(srcPng);

    assert.equal(fs.existsSync(srcPng), true);
    assert.equal(isRasterImageExt('.png'), true);
    assert.equal(isRasterImageExt('.pdf'), false);

    const out = await convertFileToWebp(srcPng);
    assert.equal(out.converted, true);
    assert.equal(path.extname(out.filename), '.webp');
    assert.equal(fs.existsSync(out.filePath), true);
    assert.equal(fs.existsSync(srcPng), false);

    const meta = await sharp(out.filePath).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 120);
    assert.equal(meta.height, 80);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('detectCrawler classifies search and AI crawlers accurately', () => {
  assert.equal(detectCrawler('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'Googlebot');
  assert.equal(detectCrawler('Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.0; +https://openai.com/gptbot)'), 'GPTBot');
  assert.equal(detectCrawler('PerplexityBot/1.0'), 'PerplexityBot');
  assert.equal(detectCrawler('Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36'), null);
});
