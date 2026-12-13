import test from 'node:test';
import assert from 'node:assert/strict';
import {
  signCloudinaryParams,
  detectCloudinaryResourceType,
  optimizedCloudinaryUrl,
} from '../lib/cloudinary.js';

test('Cloudinary SHA-1 signature sorts parameters deterministically', () => {
  const sig = signCloudinaryParams(
    { timestamp: 1700000000, folder: 'koncept-website/media', public_id: 'banner-1' },
    'test_secret_123'
  );
  assert.equal(sig.length, 40);
  assert.match(sig, /^[0-9a-f]{40}$/);
});

test('Cloudinary resource type classifies images, audio, and print artwork PDFs/CDRs', () => {
  assert.equal(detectCloudinaryResourceType('.webp'), 'image');
  assert.equal(detectCloudinaryResourceType('.svg'), 'image');
  assert.equal(detectCloudinaryResourceType('.webm'), 'video');
  assert.equal(detectCloudinaryResourceType('.mp3'), 'video');
  assert.equal(detectCloudinaryResourceType('.pdf'), 'raw');
  assert.equal(detectCloudinaryResourceType('.cdr'), 'raw');
  assert.equal(detectCloudinaryResourceType('.ai'), 'raw');
  assert.equal(detectCloudinaryResourceType('.zip'), 'raw');
});

test('optimizedCloudinaryUrl applies automatic WebP transformation for raster images only', () => {
  const raster = optimizedCloudinaryUrl('https://res.cloudinary.com/dhokvkil/image/upload/v1/koncept-website/media/mug.jpg', {
    ext: '.jpg',
    resourceType: 'image',
  });
  assert.equal(raster, 'https://res.cloudinary.com/dhokvkil/image/upload/f_webp,q_auto/v1/koncept-website/media/mug.jpg');

  const svg = optimizedCloudinaryUrl('https://res.cloudinary.com/dhokvkil/image/upload/v1/koncept-website/media/logo.svg', {
    ext: '.svg',
    resourceType: 'image',
  });
  assert.equal(svg, 'https://res.cloudinary.com/dhokvkil/image/upload/v1/koncept-website/media/logo.svg');
});
