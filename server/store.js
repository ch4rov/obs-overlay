// Tiny synchronous JSON-file store. Profiles are isolated scenes: only the
// active profile is rendered by the public overlay.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createSource, patchSource, hydrateImportedSources } = require('./sources');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DEFAULT_PROFILE_ID = 'default';

class ProfileInputError extends Error {}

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
  return { state: { profiles, activeProfileId, broadcasterToken: initial.broadcasterToken || null }, changed };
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

function profileSummary(profile) {
  return { id: profile.id, name: profile.name, sourceCount: profile.sources.length, createdAt: profile.createdAt, updatedAt: profile.updatedAt, isDefault: profile.id === DEFAULT_PROFILE_ID };
}

module.exports = {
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
