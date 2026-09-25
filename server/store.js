// Tiny synchronous JSON-file store. Traffic here is "a handful of
// moderators clicking buttons", so a single file with a save-on-write is
// plenty - no real DB needed.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

function load() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    return { sources: [], broadcasterToken: null };
  }
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    console.error('db.json corrupt, starting fresh:', e.message);
    return { sources: [], broadcasterToken: null };
  }
}

let state = load();

function save() {
  fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2));
}

module.exports = {
  // sources
  listSources: () => state.sources,
  addSource(partial) {
    const s = { id: crypto.randomUUID(), visible: true, x: 100, y: 100, w: 400, h: 300, rot: 0, z: Date.now() % 1000000, createdAt: Date.now(), ...partial };
    state.sources.push(s);
    save();
    return s;
  },
  updateSource(id, patch) {
    const s = state.sources.find(x => x.id === id);
    if (!s) return null;
    Object.assign(s, patch);
    save();
    return s;
  },
  deleteSource(id) {
    const before = state.sources.length;
    state.sources = state.sources.filter(x => x.id !== id);
    save();
    return state.sources.length !== before;
  },
  pruneExpiredAlerts() {
    const now = Date.now();
    const before = state.sources.length;
    state.sources = state.sources.filter(s => !(s.type === 'alert' && s.until && now > s.until));
    if (state.sources.length !== before) save();
  },

  // broadcaster token (used to call Get Moderators as the channel owner)
  getBroadcasterToken: () => state.broadcasterToken,
  setBroadcasterToken(tok) {
    state.broadcasterToken = tok;
    save();
  }
};
