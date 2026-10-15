const test = require('node:test');
const assert = require('node:assert/strict');
const { createSource, patchSource, SourceInputError } = require('../server/sources');

const folderId = '11111111-1111-4111-8111-111111111111';
const childFolderId = '22222222-2222-4222-8222-222222222222';
const upload = '/uploads/33333333-3333-4333-8333-333333333333.png';

test('creates a safe uploaded image source', () => {
  const source = createSource({ type: 'image', name: 'Логотип', url: upload, w: 450 }, []);
  assert.equal(source.type, 'image');
  assert.equal(source.url, upload);
  assert.equal(source.w, 450);
  assert.equal(source.visible, true);
});

test('rejects arbitrary URLs for uploaded media', () => {
  assert.throws(
    () => createSource({ type: 'image', url: 'https://untrusted.example/logo.png' }, []),
    SourceInputError
  );
});

test('creates Twitch chat and restricts chat platforms', () => {
  const chat = createSource({ type: 'chat', platform: 'twitch', channel: 'example_channel' }, []);
  assert.equal(chat.platform, 'twitch');
  assert.equal(chat.channel, 'example_channel');
  assert.throws(
    () => createSource({ type: 'chat', platform: 'unknown', channel: 'channel' }, []),
    SourceInputError
  );
});

test('creates a timer and validates an image slider', () => {
  const timer = createSource({ type: 'timer', text: 'До старта', timerMode: 'countdown', duration: 90, startedAt: Date.now() }, []);
  assert.equal(timer.timerMode, 'countdown');
  assert.equal(timer.duration, 90);
  const slider = createSource({ type: 'slider', interval: 4, items: [upload, '/uploads/44444444-4444-4444-8444-444444444444.png'] }, []);
  assert.equal(slider.items.length, 2);
  assert.throws(() => createSource({ type: 'slider', items: [upload] }, []), SourceInputError);
});

test('supports timer end behavior and safe timer controls', () => {
  const timer = createSource({
    type: 'timer', text: 'Раунд', timerMode: 'countdown', duration: 90,
    hideOnFinish: true, timerStep: 15
  }, []);
  assert.equal(timer.hideOnFinish, true);
  assert.equal(timer.timerStep, 15);
  assert.throws(() => patchSource(timer, { hideOnFinish: 'yes' }, [timer]), SourceInputError);
  assert.throws(() => patchSource(timer, { timerStep: 0 }, [timer]), SourceInputError);
});

test('creates an overlay audio layer with constrained playback controls', () => {
  const audio = createSource({ type: 'audio', url: '/uploads/33333333-3333-4333-8333-333333333333.mp3', volume: 65, loop: false }, []);
  assert.equal(audio.type, 'audio');
  assert.equal(audio.volume, 65);
  assert.equal(audio.loop, false);
  assert.throws(() => patchSource(audio, { volume: 101 }, [audio]), SourceInputError);
});

test('keeps native chat appearance and TTS settings server-validated', () => {
  const chat = createSource({
    type: 'chat', platform: 'twitch', channel: 'example_channel', chatRenderer: 'native',
    chatCss: '.message{color:white}', ttsEnabled: true, ttsCommand: '!tts', ttsAudience: 'moderators_vips'
  }, []);
  assert.equal(chat.chatRenderer, 'native');
  assert.equal(chat.ttsEnabled, true);
  assert.throws(() => patchSource(chat, { ttsCommand: 'tts' }, [chat]), SourceInputError);
});

test('does not allow a folder cycle', () => {
  const folders = [
    { id: folderId, type: 'folder', parentId: null },
    { id: childFolderId, type: 'folder', parentId: folderId }
  ];
  assert.throws(
    () => patchSource(folders[0], { parentId: childFolderId }, folders),
    SourceInputError
  );
});

test('allows moving layers and folders into a folder while preserving cycle protection', () => {
  const folders = [
    { id: folderId, type: 'folder', parentId: null },
    { id: childFolderId, type: 'folder', parentId: null }
  ];
  const layer = { id: '55555555-5555-4555-8555-555555555555', type: 'text', parentId: null };
  assert.equal(patchSource(layer, { parentId: folderId }, [...folders, layer]).parentId, folderId);
  assert.equal(patchSource(folders[1], { parentId: folderId }, folders).parentId, folderId);
});

test('stores sandboxed iframe editor settings and layer lock', () => {
  const source = createSource({
    type: 'iframe', url: 'https://example.test/widget', locked: true,
    iframeHtml: '<div id="widget"></div>', iframeCss: '#widget{color:red}',
    iframeJs: 'document.body.dataset.ready="1"', iframeFields: '[]', iframeData: '{"score":42}'
  }, []);
  assert.equal(source.locked, true);
  assert.equal(source.iframeData, '{"score":42}');
  assert.equal(patchSource(source, { locked: false, iframeCss: 'body{margin:0}' }, [source]).locked, false);
  assert.throws(() => patchSource(source, { iframeData: '{bad json}' }, [source]), SourceInputError);
});

test('creates a DonationAlerts API template without accepting remote media', () => {
  const source = createSource({
    type: 'donationalerts',
    name: 'Донаты',
    templateTitle: '{username} отправил {amount} {currency}',
    templateMessage: '{message}',
    templateImageUrl: upload,
    templateSoundUrl: '/uploads/33333333-3333-4333-8333-333333333333.mp3',
    templateDuration: 10,
    templateVolume: 70
  }, []);
  assert.equal(source.type, 'donationalerts');
  assert.equal(source.templateDuration, 10);
  assert.equal(source.templateVolume, 70);
  assert.equal(source.templateBg, 'transparent');
  assert.throws(() => patchSource(source, { templateSoundUrl: 'https://example.test/sound.mp3' }, [source]), SourceInputError);
});
