const VALID_TYPES = new Set(['folder', 'image', 'video', 'audio', 'text', 'timer', 'slider', 'alert', 'donationalerts', 'iframe', 'embed', 'chat']);
const UPLOAD_URL = /^\/uploads\/[a-f0-9-]{36}\.(?:png|jpe?g|gif|webp|mp4|webm|ogv|ogg|mp3|wav|aac|m4a)$/i;
const UUID = /^[a-f0-9-]{36}$/i;

class SourceInputError extends Error {}

function fail(message) { throw new SourceInputError(message); }
function finite(value, { min, max, fallback, integer = true }) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) fail('Некорректное числовое значение');
  const result = integer ? Math.round(number) : number;
  if (result < min || result > max) fail(`Значение должно быть от ${min} до ${max}`);
  return result;
}
function shortText(value, label, { required = false, max = 100 } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(`${label} обязателен`);
    return undefined;
  }
  const text = String(value).trim();
  if (required && !text) fail(`${label} обязателен`);
  if (text.length > max) fail(`${label}: не более ${max} символов`);
  return text;
}
function codeText(value, label, { max = 20000 } = {}) {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  if (text.length > max) fail(`${label}: не более ${max} символов`);
  return text;
}
function uploadUrl(value, label, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(`${label} обязателен`);
    return value === undefined ? undefined : null;
  }
  if (!UPLOAD_URL.test(String(value))) fail(`${label} должен быть загруженным файлом`);
  return String(value);
}
function externalUrl(value, label, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(`${label} обязателен`);
    return value === undefined ? undefined : null;
  }
  try {
    const parsed = new URL(String(value));
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.href.length > 2048) throw new Error();
    return parsed.href;
  } catch {
    fail(`${label} должен быть корректным HTTP(S) URL`);
  }
}
function color(value, label) {
  if (value === undefined) return undefined;
  const cleaned = String(value).trim();
  if (/^#[0-9a-f]{3,8}$/i.test(cleaned) || /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(cleaned)) return cleaned;
  fail(`${label} должен быть цветом в формате #RRGGBB или rgba()`);
}
function parent(value, sources, sourceId) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (!UUID.test(String(value))) fail('Некорректный идентификатор папки');
  const target = sources.find(item => item.id === value);
  if (!target || target.type !== 'folder') fail('Указанная папка не найдена');
  let current = target;
  while (current) {
    if (current.id === sourceId) fail('Нельзя поместить папку внутрь самой себя');
    current = current.parentId ? sources.find(item => item.id === current.parentId) : null;
  }
  return target.id;
}

function common(input, sources, sourceId, initial = false) {
  const patch = {};
  const name = shortText(input.name, 'Название', { max: 100 });
  if (name !== undefined) patch.name = name;
  if (input.visible !== undefined) {
    if (typeof input.visible !== 'boolean') fail('Видимость должна быть true или false');
    patch.visible = input.visible;
  }
  if (input.locked !== undefined) {
    if (typeof input.locked !== 'boolean') fail('Блокировка должна быть true или false');
    patch.locked = input.locked;
  }
  const parentId = parent(input.parentId, sources, sourceId);
  if (parentId !== undefined) patch.parentId = parentId;
  for (const [key, min, max, fallback] of [
    ['x', -10000, 10000, 100], ['y', -10000, 10000, 100],
    ['w', 20, 10000, 400], ['h', 20, 10000, 300], ['rot', -360, 360, 0]
  ]) {
    const value = finite(input[key], { min, max, fallback: initial ? fallback : undefined });
    if (value !== undefined) patch[key] = value;
  }
  return patch;
}

function specific(type, input, initial = false) {
  const patch = {};
  if (type === 'image' || type === 'video' || type === 'audio') {
    const value = uploadUrl(input.url, 'Файл', { required: initial });
    if (value !== undefined) patch.url = value;
  }
  if (type === 'video' || type === 'audio') {
    if (input.loop !== undefined) {
      if (typeof input.loop !== 'boolean') fail('Повтор должен быть true или false');
      patch.loop = input.loop;
    } else if (initial) {
      patch.loop = true;
    }
    const volume = finite(input.volume, { min: 0, max: 100, fallback: initial ? 100 : undefined });
    if (volume !== undefined) patch.volume = volume;
  }
  if (type === 'iframe' || type === 'embed') {
    const value = externalUrl(input.url, 'URL', { required: initial });
    if (value !== undefined) patch.url = value;
    for (const [key, label, max] of [
      ['iframeHtml', 'HTML', 30000], ['iframeCss', 'CSS', 20000],
      ['iframeJs', 'JS', 20000], ['iframeFields', 'Fields', 12000], ['iframeData', 'Data', 12000]
    ]) {
      const value = codeText(input[key], label, { max });
      if (value !== undefined) patch[key] = value;
    }
    if (patch.iframeData) {
      try { JSON.parse(patch.iframeData); } catch { fail('Data должен быть корректным JSON'); }
    }
    if (patch.iframeFields) {
      try { JSON.parse(patch.iframeFields); } catch { fail('Fields должен быть корректным JSON'); }
    }
  }
  if (type === 'slider') {
    if (input.items !== undefined) {
      if (!Array.isArray(input.items) || input.items.length < 2 || input.items.length > 20) fail('Слайдер должен содержать от 2 до 20 изображений');
      patch.items = input.items.map(item => uploadUrl(item, 'Файл слайдера', { required: true }));
    } else if (initial) {
      fail('Добавь минимум два изображения для слайдера');
    }
    const interval = finite(input.interval, { min: 1, max: 3600, fallback: initial ? 8 : undefined });
    if (interval !== undefined) patch.interval = interval;
  }
  if (type === 'chat') {
    const platform = input.platform;
    if (platform !== undefined) {
      if (!['twitch', 'youtube'].includes(platform)) fail('Поддерживаются только Twitch и YouTube');
      patch.platform = platform;
    }
    const channel = shortText(input.channel, 'Канал/ID трансляции', { required: initial, max: 160 });
    if (channel !== undefined) patch.channel = channel;
    if (input.chatRenderer !== undefined) {
      if (!['native', 'embed'].includes(input.chatRenderer)) fail('Режим чата должен быть native или embed');
      patch.chatRenderer = input.chatRenderer;
    } else if (initial) {
      patch.chatRenderer = input.platform === 'youtube' ? 'embed' : 'native';
    }
    const chatCss = codeText(input.chatCss, 'CSS чата', { max: 12000 });
    if (chatCss !== undefined) patch.chatCss = chatCss;
    const maxMessages = finite(input.maxMessages, { min: 1, max: 50, fallback: initial ? 6 : undefined });
    if (maxMessages !== undefined) patch.maxMessages = maxMessages;
    if (input.ttsEnabled !== undefined) {
      if (typeof input.ttsEnabled !== 'boolean') fail('TTS должен быть true или false');
      patch.ttsEnabled = input.ttsEnabled;
    } else if (initial) {
      patch.ttsEnabled = false;
    }
    const ttsCommand = shortText(input.ttsCommand, 'Команда TTS', { max: 32 });
    if (ttsCommand !== undefined) {
      if (ttsCommand && !ttsCommand.startsWith('!')) fail('Команда TTS должна начинаться с !');
      patch.ttsCommand = ttsCommand;
    } else if (initial) {
      patch.ttsCommand = '!tts';
    }
    if (input.ttsAudience !== undefined) {
      if (!['moderators', 'moderators_vips', 'everyone'].includes(input.ttsAudience)) fail('Некорректная роль для TTS');
      patch.ttsAudience = input.ttsAudience;
    } else if (initial) {
      patch.ttsAudience = 'moderators_vips';
    }
    const ttsRate = finite(input.ttsRate, { min: 50, max: 200, fallback: initial ? 100 : undefined });
    if (ttsRate !== undefined) patch.ttsRate = ttsRate;
    const ttsVolume = finite(input.ttsVolume, { min: 0, max: 100, fallback: initial ? 100 : undefined });
    if (ttsVolume !== undefined) patch.ttsVolume = ttsVolume;
  }
  if (type === 'text' || type === 'timer' || type === 'alert') {
    const text = shortText(input.text, 'Текст', { required: initial, max: 1000 });
    if (text !== undefined) patch.text = text;
    const textColor = color(input.color, 'Цвет');
    if (textColor !== undefined) patch.color = textColor;
    const fontSize = finite(input.fontSize, { min: 6, max: 300, fallback: initial ? 36 : undefined });
    if (fontSize !== undefined) patch.fontSize = fontSize;
  }
  if (type === 'timer') {
    if (input.timerMode !== undefined) {
      if (!['countdown', 'countup'].includes(input.timerMode)) fail('Режим таймера должен быть countdown или countup');
      patch.timerMode = input.timerMode;
    }
    const duration = finite(input.duration, { min: 0, max: 7 * 24 * 60 * 60, fallback: initial ? 300 : undefined });
    if (duration !== undefined) patch.duration = duration;
    const startedAt = finite(input.startedAt, { min: 0, max: Date.now() + 60 * 1000, fallback: initial ? Date.now() : undefined });
    if (startedAt !== undefined) patch.startedAt = startedAt;
    if (input.hideOnFinish !== undefined) {
      if (typeof input.hideOnFinish !== 'boolean') fail('Скрытие по окончании должно быть true или false');
      patch.hideOnFinish = input.hideOnFinish;
    } else if (initial) {
      patch.hideOnFinish = false;
    }
    const timerStep = finite(input.timerStep, { min: 1, max: 3600, fallback: initial ? 30 : undefined });
    if (timerStep !== undefined) patch.timerStep = timerStep;
  }
  if (type === 'alert') {
    const imageUrl = uploadUrl(input.imageUrl, 'Картинка алерта');
    if (imageUrl !== undefined) patch.imageUrl = imageUrl;
    const bg = color(input.bg, 'Фон');
    if (bg !== undefined) patch.bg = bg;
    const until = finite(input.until, { min: 0, max: Date.now() + 24 * 60 * 60 * 1000, fallback: undefined });
    if (until !== undefined) patch.until = until;
  }
  if (type === 'donationalerts') {
    // Placeholders are expanded only in the public overlay with textContent:
    // a donor message can never become HTML in Browser Source.
    const templateTitle = shortText(input.templateTitle, 'Заголовок DonationAlerts', { required: initial, max: 500 });
    if (templateTitle !== undefined) patch.templateTitle = templateTitle;
    const templateMessage = shortText(input.templateMessage, 'Шаблон сообщения DonationAlerts', { max: 1000 });
    if (templateMessage !== undefined) patch.templateMessage = templateMessage;
    const imageUrl = uploadUrl(input.templateImageUrl, 'Картинка DonationAlerts');
    if (imageUrl !== undefined) patch.templateImageUrl = imageUrl;
    const soundUrl = uploadUrl(input.templateSoundUrl, 'Звук DonationAlerts');
    if (soundUrl !== undefined) patch.templateSoundUrl = soundUrl;
    const bg = color(input.templateBg, 'Фон DonationAlerts');
    if (bg !== undefined) patch.templateBg = bg;
    const textColor = color(input.templateColor, 'Цвет DonationAlerts');
    if (textColor !== undefined) patch.templateColor = textColor;
    const fontSize = finite(input.templateFontSize, { min: 8, max: 160, fallback: initial ? 34 : undefined });
    if (fontSize !== undefined) patch.templateFontSize = fontSize;
    const duration = finite(input.templateDuration, { min: 1, max: 120, fallback: initial ? 8 : undefined });
    if (duration !== undefined) patch.templateDuration = duration;
    const volume = finite(input.templateVolume, { min: 0, max: 100, fallback: initial ? 100 : undefined });
    if (volume !== undefined) patch.templateVolume = volume;
    if (initial) {
      if (patch.templateTitle === undefined) patch.templateTitle = '{username} отправил {amount} {currency}';
      if (patch.templateMessage === undefined) patch.templateMessage = '{message}';
      if (patch.templateBg === undefined) patch.templateBg = 'rgba(17, 20, 31, 0.82)';
      if (patch.templateColor === undefined) patch.templateColor = '#ffffff';
    }
  }
  return patch;
}

function createSource(input, sources) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Тело запроса должно быть объектом');
  if (!VALID_TYPES.has(input.type)) fail('Неизвестный тип слоя');
  const type = input.type;
  const defaults = { type, visible: true, locked: false, parentId: null, name: type, ...common(input, sources, null, true) };
  return { ...defaults, ...specific(type, input, true) };
}

function patchSource(source, input, sources) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Тело запроса должно быть объектом');
  const patch = { ...common(input, sources, source.id, false), ...specific(source.type, input, false) };
  return patch;
}

// Imports are rebuilt through the same validation as the editor API. Layer
// IDs are regenerated so an imported profile cannot collide with layers in
// another profile, while parent/folder relations are preserved.
function hydrateImportedSources(input) {
  if (!Array.isArray(input) || input.length > 500) fail('Профиль должен содержать от 0 до 500 слоёв');
  const idMap = new Map();
  for (const source of input) {
    if (!source || typeof source !== 'object' || Array.isArray(source) || !source.id) fail('Некорректный слой в профиле');
    const oldId = String(source.id);
    if (idMap.has(oldId)) fail('В профиле повторяется идентификатор слоя');
    idMap.set(oldId, crypto.randomUUID());
  }

  const pending = input.map(source => ({ ...source }));
  const result = [];
  while (pending.length) {
    let progressed = false;
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const raw = pending[index];
      const oldParentId = raw.parentId ? String(raw.parentId) : null;
      if (oldParentId && !idMap.has(oldParentId)) fail('В профиле указан неизвестный родительский слой');
      if (oldParentId && !result.some(source => source.id === idMap.get(oldParentId))) continue;

      const clean = createSource({ ...raw, parentId: oldParentId ? idMap.get(oldParentId) : null }, result);
      const z = Number(raw.z);
      const createdAt = Number(raw.createdAt);
      result.push({
        id: idMap.get(String(raw.id)),
        z: Number.isFinite(z) ? Math.round(z) : result.length + 1,
        createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.round(createdAt) : Date.now(),
        ...clean
      });
      pending.splice(index, 1);
      progressed = true;
    }
    if (!progressed) fail('В профиле обнаружена циклическая вложенность папок');
  }
  return result;
}

module.exports = { createSource, patchSource, hydrateImportedSources, SourceInputError };
