const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Dependencies are installed in the production Docker image. This focused
// state test does not open a websocket, so keep it runnable from a clean
// source checkout too.
const originalLoad = Module._load;
Module._load = function loadWithWebSocketStub(request, parent, isMain) {
  if (request === 'ws') return class WebSocketStub {};
  return originalLoad.call(this, request, parent, isMain);
};
const ObsPreview = require('../server/obs-preview');
Module._load = originalLoad;

test('does not expose a cached OBS frame while both OBS and Twitch are offline', () => {
  const preview = new ObsPreview({ url: 'ws://127.0.0.1:4455', source: 'Program' });
  preview.connected = true;
  preview.latest = 'data:image/jpeg;base64,cached';
  preview.updatedAt = Date.now();

  assert.equal(preview.state().previewAllowed, false);
  assert.equal(preview.state().imageData, null);

  preview.streamActive = true;
  assert.equal(preview.state().previewAllowed, true);
  assert.equal(preview.state().imageData, 'data:image/jpeg;base64,cached');

  preview.streamActive = false;
  preview.connected = false;
  preview.setTwitchLive(true);
  assert.equal(preview.state().previewAllowed, true);

  preview.setTwitchLive(false);
  assert.equal(preview.state().previewAllowed, false);
  assert.equal(preview.state().imageData, null);
});
