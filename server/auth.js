const crypto = require('crypto');
const twitch = require('./twitch');
const store = require('./store');
let modCache = { ids: new Set(), fetchedAt: 0 };
const MOD_CACHE_TTL_MS = 60 * 1000; // re-check Twitch at most once a minute

// Makes sure we have a valid (non-expired) broadcaster access token,
// refreshing it if needed. Returns null if the broadcaster has never
// connected their account yet.
async function getValidBroadcasterToken() {
  const tok = store.getBroadcasterToken();
  if (!tok) return null;
  if (Date.now() < tok.expiresAt - 30_000) return tok.access_token;
  try {
    const fresh = await twitch.refreshToken(tok.refresh_token);
    const updated = {
      access_token: fresh.access_token,
      refresh_token: fresh.refresh_token || tok.refresh_token,
      broadcaster_id: tok.broadcaster_id,
      expiresAt: Date.now() + fresh.expires_in * 1000
    };
    store.setBroadcasterToken(updated);
    return updated.access_token;
  } catch (e) {
    console.error('failed to refresh broadcaster token:', e.message);
    return null;
  }
}

// true/false, or throws if the broadcaster hasn't connected their account
// (the admin panel should surface that as a distinct state, see routes.js).
async function isModerator(user) {
  if (store.isOwnerLogin(user.login)) return true; // owner always in

  const bToken = await getValidBroadcasterToken();
  if (!bToken) {
    const err = new Error('broadcaster_not_connected');
    err.code = 'broadcaster_not_connected';
    throw err;
  }

  if (Date.now() - modCache.fetchedAt > MOD_CACHE_TTL_MS) {
    const tok = store.getBroadcasterToken();
    const mods = await twitch.getModerators(tok.broadcaster_id, bToken);
    modCache = { ids: new Set(mods.map(m => m.user_id)), fetchedAt: Date.now() };
  }
  return modCache.ids.has(user.id);
}

function requireModerator(req, res, next) {
  if (req.session && req.session.user && req.session.isMod) return next();
  if (req.session && req.session.user && req.session.isMod === false) {
    if (req.originalUrl.startsWith('/api/')) {
      return res.status(403).json({ error: 'moderator_only' });
    }
    return res.status(403).send('Доступ запрещён: ваш Twitch-аккаунт не модератор этого канала.');
  }
  // API consumers must receive a machine-readable error. Redirecting a
  // fetch() call to /login (and then /setup) otherwise makes the browser save
  // an HTML page as a seemingly valid JSON profile export.
  if (req.originalUrl.startsWith('/api/')) {
    return res.status(401).json({ error: 'authentication_required' });
  }
  res.redirect('/login');
}

function newState() {
  return crypto.randomBytes(16).toString('hex');
}

function isOwner(req) {
  return Boolean(req?.session?.user && store.isOwnerLogin(req.session.user.login));
}

function requireOwner(req, res, next) {
  if (isOwner(req)) return next();
  res.status(403).json({ error: 'owner_only' });
}

module.exports = { isModerator, getValidBroadcasterToken, requireModerator, requireOwner, isOwner, newState, getBroadcasterLogin: () => store.getBroadcasterLogin() };
