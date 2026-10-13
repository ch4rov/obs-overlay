const crypto = require('crypto');
const twitch = require('./twitch');
const store = require('./store');
let modCache = { ids: new Set(), fetchedAt: 0 };
const MOD_CACHE_TTL_MS = 60 * 1000;
const SESSION_VALIDATION_TTL_MS = 60 * 1000;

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
      scopes: Array.isArray(fresh.scope) ? fresh.scope : (tok.scopes || []),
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
async function isModerator(user, { forceRefresh = false } = {}) {
  if (store.isOwnerLogin(user.login)) return true; // owner always in

  const bToken = await getValidBroadcasterToken();
  if (!bToken) {
    const err = new Error('broadcaster_not_connected');
    err.code = 'broadcaster_not_connected';
    throw err;
  }

  // A normal request may share the one-minute moderator-list cache. The
  // initial load of the panel deliberately bypasses it, so a browser reload
  // never revives a moderator who has just been removed on Twitch.
  if (forceRefresh || Date.now() - modCache.fetchedAt >= MOD_CACHE_TTL_MS) {
    const tok = store.getBroadcasterToken();
    const mods = await twitch.getModerators(tok.broadcaster_id, bToken);
    modCache = { ids: new Set(mods.map(m => m.user_id)), fetchedAt: Date.now() };
  }
  return modCache.ids.has(user.id);
}

function isApiRequest(req) {
  return req.originalUrl.startsWith('/api/');
}

function denyUnauthenticated(req, res) {
  // API consumers must receive a machine-readable error. Redirecting a
  // fetch() call to /login (and then /setup) otherwise makes the browser save
  // an HTML page as a seemingly valid JSON profile export.
  if (isApiRequest(req)) {
    return res.status(401).json({ error: 'authentication_required' });
  }
  return res.redirect('/login');
}

function revokeModeratorSession(req, res) {
  const reply = () => {
    if (isApiRequest(req)) return res.status(403).json({ error: 'access_revoked' });
    return res.redirect('/login?reason=access_revoked');
  };
  if (!req.session) return reply();
  return req.session.destroy(() => reply());
}

function denyModerator(req, res) {
  if (isApiRequest(req)) return res.status(403).json({ error: 'moderator_only' });
  return res.status(403).send('Доступ запрещён: ваш Twitch-аккаунт не модератор этого канала.');
}

async function validateModeratorSession(req, res, next, { forceRefresh = false } = {}) {
  const user = req.session?.user;
  if (!user) return denyUnauthenticated(req, res);
  if (req.session.isMod === false) return denyModerator(req, res);

  // The temporary password is expressly a local/test access path. It has no
  // Twitch identity to check and remains governed by its configured password.
  if (user.id === 'password-admin') return next();

  const lastCheck = Number(req.session.moderationCheckedAt) || 0;
  if (!forceRefresh && Date.now() - lastCheck < SESSION_VALIDATION_TTL_MS) return next();

  try {
    const stillModerator = await isModerator(user, { forceRefresh });
    if (!stillModerator) return revokeModeratorSession(req, res);

    req.session.isMod = true;
    req.session.moderationCheckedAt = Date.now();
    return req.session.save(error => error ? next(error) : next());
  } catch (error) {
    // Fail closed for actions while Twitch cannot confirm the right. The
    // session stays intact, allowing a transient Twitch outage to recover;
    // neither the API nor the editor will grant control during that interval.
    console.error(`[auth] moderator revalidation failed for ${user.login || user.id}:`, error.message);
    if (isApiRequest(req)) return res.status(503).json({ error: 'moderation_check_unavailable' });
    return res.status(503).send('Не удалось подтвердить права модератора. Попробуйте ещё раз через минуту.');
  }
}

function requireModerator(req, res, next) {
  return validateModeratorSession(req, res, next);
}

function requireFreshModerator(req, res, next) {
  return validateModeratorSession(req, res, next, { forceRefresh: true });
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

module.exports = { isModerator, getValidBroadcasterToken, requireModerator, requireFreshModerator, requireOwner, isOwner, newState, getBroadcasterLogin: () => store.getBroadcasterLogin() };
