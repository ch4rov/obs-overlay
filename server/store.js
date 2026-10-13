// Tiny synchronous JSON-file store. Profiles are isolated scenes: only the
// active profile is rendered by the public overlay.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createSource, patchSource, hydrateImportedSources } = require('./sources');
const { DEFAULTS } = require('./config');
const runtime = require('./runtime');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DEFAULT_PROFILE_ID = 'default';

class ProfileInputError extends Error {}
class SettingsInputError extends Error {}

function load() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) return { sources: [], broadcasterToken: null };
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch (error) {
    console.error('db.json corrupt, starting fresh:', error.message);
    return { sources: [], broadcasterToken: null };
  }
}

function profileName(value) {
  const name = String(value || '').trim();
  if (!name || name.length > 100) throw new ProfileInputError('Название профиля должно быть от 1 до 100 символов');
  return name;
}

function broadcasterLogin(value) {
  const login = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{4,25}$/.test(login)) throw new SettingsInputError('Логин Twitch должен содержать 4–25 символов: латинские буквы, цифры или _');
  return login;
}

function twitchValue(value, label, { required = false } = {}) {
  if (value === undefined) return undefined;
  const text = String(value || '').trim();
  if (required && !text) throw new SettingsInputError(`${label} обязателен`);
  if (text.length > 512) throw new SettingsInputError(`${label} слишком длинный`);
  return text;
}

function obsWebsocketUrl(value) {
  if (value === undefined) return undefined;
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.length > 512) throw new SettingsInputError('Адрес OBS WebSocket слишком длинный');
  let parsed;
  try { parsed = new URL(text); } catch { throw new SettingsInputError('Укажи корректный адрес OBS WebSocket'); }
  if (!['ws:', 'wss:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new SettingsInputError('Адрес OBS WebSocket должен быть в виде ws://IP:4455 или wss://хост:порт');
  }
  return parsed.toString();
}

function obsPreviewSource(value) {
  if (value === undefined) return undefined;
  const text = String(value || '').trim();
  if (text.length > 256) throw new SettingsInputError('Название сцены OBS слишком длинное');
  if (/[\u0000-\u001F]/.test(text)) throw new SettingsInputError('Название сцены OBS содержит недопустимые символы');
  return text;
}

function obsPassword(value) {
  if (value === undefined) return undefined;
  const text = String(value || '');
  if (text.length > 512) throw new SettingsInputError('Пароль OBS WebSocket слишком длинный');
  return text;
}

function passwordRecord(password) {
  const value = String(password || '');
  if (!value) return '';
  if (value.length < 12 || value.length > 512) throw new SettingsInputError('Временный пароль должен содержать от 12 до 512 символов');
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(value, salt, 64);
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

function matchesPassword(value, record) {
  try {
    const [kind, salt, digest] = String(record || '').split('$');
    if (kind !== 'scrypt' || !salt || !digest) return false;
    const supplied = crypto.scryptSync(String(value || ''), Buffer.from(salt, 'base64url'), 64);
    const stored = Buffer.from(digest, 'base64url');
    return stored.length === supplied.length && crypto.timingSafeEqual(stored, supplied);
  } catch { return false; }
}

function defaultSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    setupCompleted: input.setupCompleted === true,
    broadcasterLogin: typeof input.broadcasterLogin === 'string' ? input.broadcasterLogin.toLowerCase() : '',
    twitchClientId: typeof input.twitchClientId === 'string' ? input.twitchClientId : '',
    twitchClientSecret: typeof input.twitchClientSecret === 'string' ? input.twitchClientSecret : '',
    donationAlertsClientId: typeof input.donationAlertsClientId === 'string' ? input.donationAlertsClientId : '',
    donationAlertsClientSecret: typeof input.donationAlertsClientSecret === 'string' ? input.donationAlertsClientSecret : '',
    temporaryPassword: typeof input.temporaryPassword === 'string' ? input.temporaryPassword : '',
    obsWebsocketUrl: typeof input.obsWebsocketUrl === 'string' ? input.obsWebsocketUrl : '',
    obsPreviewSource: typeof input.obsPreviewSource === 'string' ? input.obsPreviewSource : '',
    obsWebsocketPassword: typeof input.obsWebsocketPassword === 'string' ? input.obsWebsocketPassword : ''
  };
}

function safeTime(value) {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? Math.round(time) : Date.now();
}

function normalizeState(raw) {
  const initial = raw && typeof raw === 'object' ? raw : {};
  const now = Date.now();
  let changed = false;
  let profiles;

  if (Array.isArray(initial.profiles)) {
    profiles = initial.profiles
      .filter(profile => profile && typeof profile === 'object' && Array.isArray(profile.sources))
      .map(profile => ({
        id: typeof profile.id === 'string' && profile.id ? profile.id : crypto.randomUUID(),
        name: typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim().slice(0, 100) : 'Без названия',
        sources: profile.sources,
        createdAt: safeTime(profile.createdAt),
        updatedAt: safeTime(profile.updatedAt)
      }));
    if (profiles.length !== initial.profiles.length) changed = true;
  } else {
    // Migration of the former single-scene database. No layer is copied,
    // removed or re-ordered: it becomes the standard profile verbatim.
    profiles = [{ id: DEFAULT_PROFILE_ID, name: 'Стандартный', sources: Array.isArray(initial.sources) ? initial.sources : [], createdAt: now, updatedAt: now }];
    changed = true;
  }

  let standard = profiles.find(profile => profile.id === DEFAULT_PROFILE_ID);
  if (!standard) {
    standard = { id: DEFAULT_PROFILE_ID, name: 'Стандартный', sources: [], createdAt: now, updatedAt: now };
    profiles.unshift(standard);
    changed = true;
  }
  if (standard.name !== 'Стандартный') { standard.name = 'Стандартный'; changed = true; }

  const activeProfileId = profiles.some(profile => profile.id === initial.activeProfileId) ? initial.activeProfileId : DEFAULT_PROFILE_ID;
  if (activeProfileId !== initial.activeProfileId) changed = true;
  return {
    state: {
      profiles,
      activeProfileId,
      broadcasterToken: initial.broadcasterToken || null,
      // Unlike the Twitch token, this value is encrypted as a whole because
      // it belongs to a third-party donation account and must never be sent
      // to moderators, Browser Source, exports or the public API.
      donationAlertsToken: typeof initial.donationAlertsToken === 'string' ? initial.donationAlertsToken : '',
      settings: defaultSettings(initial.settings)
    },
    changed
  };
}

const initial = normalizeState(load());
let state = initial.state;

function save() { fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2)); }
if (initial.changed) save();

function activeProfile() {
  return state.profiles.find(profile => profile.id === state.activeProfileId) || state.profiles.find(profile => profile.id === DEFAULT_PROFILE_ID);
}
function profileById(id) { return state.profiles.find(profile => profile.id === id) || null; }
function sources() { return activeProfile().sources; }
function touch(profile = activeProfile()) { profile.updatedAt = Date.now(); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }

function liveSettings() {
  const stored = state.settings;
  return {
    broadcasterLogin: stored.broadcasterLogin || DEFAULTS.twitchBroadcasterLogin,
    twitchClientId: process.env.TWITCH_CLIENT_ID || stored.twitchClientId,
    twitchClientSecret: process.env.TWITCH_CLIENT_SECRET || runtime.decrypt(stored.twitchClientSecret),
    donationAlertsClientId: stored.donationAlertsClientId,
    donationAlertsClientSecret: runtime.decrypt(stored.donationAlertsClientSecret),
    temporaryPasswordConfigured: Boolean(process.env.ADMIN_PASSWORD || stored.temporaryPassword),
    credentialsFromEnvironment: Boolean(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET),
    passwordFromEnvironment: Boolean(process.env.ADMIN_PASSWORD),
    obsWebsocketUrl: process.env.OBS_WEBSOCKET_URL || stored.obsWebsocketUrl || DEFAULTS.obsWebsocketUrl,
    obsPreviewSource: process.env.OBS_PREVIEW_SOURCE || stored.obsPreviewSource || DEFAULTS.obsPreviewSource,
    obsWebsocketPassword: process.env.OBS_WEBSOCKET_PASSWORD || runtime.decrypt(stored.obsWebsocketPassword),
    obsUrlFromEnvironment: Boolean(process.env.OBS_WEBSOCKET_URL),
    obsSourceFromEnvironment: Boolean(process.env.OBS_PREVIEW_SOURCE),
    obsPasswordFromEnvironment: Boolean(process.env.OBS_WEBSOCKET_PASSWORD)
  };
}

function getDonationAlertsToken() {
  try {
    const raw = runtime.decrypt(state.donationAlertsToken);
    const token = raw ? JSON.parse(raw) : null;
    return token && typeof token === 'object' ? token : null;
  } catch { return null; }
}

function publicSettings() {
  const live = liveSettings();
  return {
    setupCompleted: state.settings.setupCompleted || Boolean(live.twitchClientId && live.twitchClientSecret),
    broadcasterLogin: live.broadcasterLogin,
    twitchClientId: live.twitchClientId,
    twitchClientSecretConfigured: Boolean(live.twitchClientSecret),
    donationAlertsClientId: live.donationAlertsClientId,
    donationAlertsClientSecretConfigured: Boolean(live.donationAlertsClientSecret),
    donationAlertsConnected: Boolean(getDonationAlertsToken()),
    temporaryPasswordConfigured: live.temporaryPasswordConfigured,
    broadcasterConnected: Boolean(state.broadcasterToken),
    credentialsFromEnvironment: live.credentialsFromEnvironment,
    passwordFromEnvironment: live.passwordFromEnvironment,
    obsWebsocketUrl: live.obsWebsocketUrl,
    obsPreviewSource: live.obsPreviewSource,
    obsWebsocketPasswordConfigured: Boolean(live.obsWebsocketPassword),
    obsUrlFromEnvironment: live.obsUrlFromEnvironment,
    obsSourceFromEnvironment: live.obsSourceFromEnvironment,
    obsPasswordFromEnvironment: live.obsPasswordFromEnvironment
  };
}

function setSettings(input, { initial = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SettingsInputError('Некорректные настройки');
  const current = state.settings;
  const next = { ...current };
  if (input.broadcasterLogin !== undefined) next.broadcasterLogin = broadcasterLogin(input.broadcasterLogin);
  if (input.twitchClientId !== undefined) next.twitchClientId = twitchValue(input.twitchClientId, 'Client ID', { required: initial });
  if (input.twitchClientSecret !== undefined) {
    const secret = twitchValue(input.twitchClientSecret, 'Client Secret', { required: initial });
    next.twitchClientSecret = secret ? runtime.encrypt(secret) : '';
  }
  if (input.donationAlertsClientId !== undefined) next.donationAlertsClientId = twitchValue(input.donationAlertsClientId, 'DonationAlerts Client ID');
  if (input.donationAlertsClientSecret !== undefined) {
    const secret = twitchValue(input.donationAlertsClientSecret, 'DonationAlerts Client Secret');
    next.donationAlertsClientSecret = secret ? runtime.encrypt(secret) : '';
  }
  if (input.temporaryPassword !== undefined) next.temporaryPassword = passwordRecord(input.temporaryPassword);
  if (input.obsWebsocketUrl !== undefined) next.obsWebsocketUrl = obsWebsocketUrl(input.obsWebsocketUrl);
  if (input.obsPreviewSource !== undefined) next.obsPreviewSource = obsPreviewSource(input.obsPreviewSource);
  if (input.obsWebsocketPassword !== undefined) {
    const password = obsPassword(input.obsWebsocketPassword);
    next.obsWebsocketPassword = password ? runtime.encrypt(password) : '';
  }
  if (initial) {
    const credentials = {
      id: next.twitchClientId || process.env.TWITCH_CLIENT_ID,
      secret: runtime.decrypt(next.twitchClientSecret) || process.env.TWITCH_CLIENT_SECRET
    };
    if (!next.broadcasterLogin) throw new SettingsInputError('Укажи логин владельца Twitch-канала');
    if (!credentials.id || !credentials.secret) throw new SettingsInputError('Укажи Twitch Client ID и Client Secret');
    next.setupCompleted = true;
  }
  if (current.setupCompleted) {
    const credentials = {
      id: process.env.TWITCH_CLIENT_ID || next.twitchClientId,
      secret: process.env.TWITCH_CLIENT_SECRET || runtime.decrypt(next.twitchClientSecret)
    };
    if (!credentials.id || !credentials.secret) throw new SettingsInputError('Нельзя сохранить настройки без Twitch Client ID и Client Secret');
  }
  const clientChanged = next.twitchClientId !== current.twitchClientId || next.twitchClientSecret !== current.twitchClientSecret || next.broadcasterLogin !== current.broadcasterLogin;
  const donationAlertsChanged = next.donationAlertsClientId !== current.donationAlertsClientId || next.donationAlertsClientSecret !== current.donationAlertsClientSecret;
  state.settings = next;
  if (clientChanged) state.broadcasterToken = null;
  if (donationAlertsChanged) state.donationAlertsToken = '';
  save();
  return publicSettings();
}

function profileSummary(profile) {
  return { id: profile.id, name: profile.name, sourceCount: profile.sources.length, createdAt: profile.createdAt, updatedAt: profile.updatedAt, isDefault: profile.id === DEFAULT_PROFILE_ID };
}

module.exports = {
  // A restored db without runtime.json cannot decrypt the stored Client
  // Secret. Treat it as an incomplete setup so the owner can repair the
  // integration instead of being locked out behind a completed flag.
  isSetupRequired: () => {
    const live = liveSettings();
    return !live.twitchClientId || !live.twitchClientSecret;
  },
  publicSettings,
  setup: (input) => setSettings(input, { initial: true }),
  updateSettings: (input) => setSettings(input),
  getTwitchCredentials: () => {
    const live = liveSettings();
    return { clientId: live.twitchClientId, clientSecret: live.twitchClientSecret };
  },
  getDonationAlertsCredentials: () => {
    const live = liveSettings();
    return { clientId: live.donationAlertsClientId, clientSecret: live.donationAlertsClientSecret };
  },
  getDonationAlertsToken,
  setDonationAlertsToken(token) {
    if (!token || typeof token !== 'object' || !token.access_token) throw new SettingsInputError('Некорректный токен DonationAlerts');
    state.donationAlertsToken = runtime.encrypt(JSON.stringify(token));
    save();
  },
  clearDonationAlertsToken() { state.donationAlertsToken = ''; save(); },
  getObsSettings: () => {
    const live = liveSettings();
    return { url: live.obsWebsocketUrl, password: live.obsWebsocketPassword, source: live.obsPreviewSource, width: DEFAULTS.obsPreviewWidth, height: DEFAULTS.obsPreviewHeight, intervalMs: DEFAULTS.obsPreviewIntervalMs };
  },
  getBroadcasterLogin: () => liveSettings().broadcasterLogin,
  isOwnerLogin: (login) => String(login || '').toLowerCase() === liveSettings().broadcasterLogin,
  verifyTemporaryPassword(value) {
    const environment = process.env.ADMIN_PASSWORD;
    if (environment) {
      const submitted = crypto.createHash('sha256').update(String(value || '')).digest();
      const configured = crypto.createHash('sha256').update(environment).digest();
      return crypto.timingSafeEqual(submitted, configured);
    }
    return matchesPassword(value, state.settings.temporaryPassword);
  },
  listProfiles: () => ({ activeProfileId: state.activeProfileId, profiles: state.profiles.map(profileSummary) }),
  createProfile(name) {
    const profile = { id: crypto.randomUUID(), name: profileName(name), sources: [], createdAt: Date.now(), updatedAt: Date.now() };
    state.profiles.push(profile);
    state.activeProfileId = profile.id;
    save();
    return profileSummary(profile);
  },
  activateProfile(id) {
    const profile = profileById(id);
    if (!profile) return null;
    state.activeProfileId = profile.id;
    save();
    return profileSummary(profile);
  },
  deleteProfile(id) {
    if (id === DEFAULT_PROFILE_ID) throw new ProfileInputError('Стандартный профиль нельзя удалить');
    const profile = profileById(id);
    if (!profile) return null;
    state.profiles = state.profiles.filter(item => item.id !== id);
    if (state.activeProfileId === id) state.activeProfileId = DEFAULT_PROFILE_ID;
    save();
    return state.activeProfileId;
  },
  exportProfile(id) {
    const profile = profileById(id);
    if (!profile) return null;
    return clone({ format: 'obs-overlay-profile', version: 1, profile: { name: profile.name, sources: profile.sources } });
  },
  importProfile(payload) {
    const incoming = payload?.profile || payload;
    if (!incoming || typeof incoming !== 'object') throw new ProfileInputError('Файл профиля повреждён');
    if (payload?.format && payload.format !== 'obs-overlay-profile') throw new ProfileInputError('Неизвестный формат профиля');
    const profile = {
      id: crypto.randomUUID(),
      name: profileName(incoming.name || 'Импортированный профиль'),
      sources: hydrateImportedSources(incoming.sources),
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    state.profiles.push(profile);
    state.activeProfileId = profile.id;
    save();
    return profileSummary(profile);
  },

  // Sources in the active profile
  listSources: () => sources(),
  getSource: (id) => sources().find(source => source.id === id) || null,
  addSource(partial) {
    const list = sources();
    const clean = createSource(partial, list);
    const parentId = clean.parentId || null;
    const siblings = list.filter(source => (source.parentId || null) === parentId);
    const nextZ = siblings.reduce((max, source) => Math.max(max, Number(source.z) || 0), 0) + 1;
    const source = { id: crypto.randomUUID(), z: nextZ, createdAt: Date.now(), ...clean };
    list.push(source);
    touch(); save();
    return source;
  },
  updateSource(id, patch) {
    const list = sources();
    const source = list.find(item => item.id === id);
    if (!source) return null;
    Object.assign(source, patchSource(source, patch, list));
    touch(); save();
    return source;
  },
  reorderSources(parentId, ids) {
    const list = sources();
    const siblings = list.filter(source => (source.parentId || null) === (parentId || null));
    if (!Array.isArray(ids) || ids.length !== siblings.length || new Set(ids).size !== siblings.length) return false;
    if (ids.some(id => !siblings.some(source => source.id === id))) return false;
    ids.forEach((id, index) => { list.find(source => source.id === id).z = ids.length - index; });
    touch(); save();
    return true;
  },
  deleteSource(id) {
    const list = sources();
    const target = list.find(source => source.id === id);
    if (!target) return false;
    const idsToDelete = new Set([id]);
    if (target.type === 'folder') {
      let foundNewChild = true;
      while (foundNewChild) {
        foundNewChild = false;
        list.forEach(source => {
          if (idsToDelete.has(source.parentId) && !idsToDelete.has(source.id)) { idsToDelete.add(source.id); foundNewChild = true; }
        });
      }
    }
    activeProfile().sources = list.filter(source => !idsToDelete.has(source.id));
    touch(); save();
    return true;
  },
  pruneExpiredAlerts() {
    const profile = activeProfile();
    const before = profile.sources.length;
    profile.sources = profile.sources.filter(source => !(source.type === 'alert' && source.until && Date.now() > source.until));
    if (profile.sources.length !== before) { touch(profile); save(); }
  },

  getBroadcasterToken: () => state.broadcasterToken,
  setBroadcasterToken(token) { state.broadcasterToken = token; save(); },
  ProfileInputError
};
