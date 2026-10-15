// Thin wrapper around the bits of Twitch's OAuth + Helix API this app needs.
// Docs: https://dev.twitch.tv/docs/authentication/ and
//       https://dev.twitch.tv/docs/api/reference/#get-moderators
const { config } = require('./config');
const store = require('./store');

const CALLBACK_URL = config.twitchCallbackUrl;
const MOD_SCOPE = config.twitchModScope;

function credentials() {
  const value = store.getTwitchCredentials();
  if (!value.clientId || !value.clientSecret) throw new Error('Twitch ещё не настроен. Заверши мастер первого запуска.');
  return value;
}

function authorizeUrl(state, { broadcaster = false } = {}) {
  const { clientId } = credentials();
  const scope = broadcaster ? MOD_SCOPE : ''; // moderator/viewer logins only need identity
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: CALLBACK_URL,
    response_type: 'code',
    scope,
    state,
    force_verify: 'true'
  });
  return `https://id.twitch.tv/oauth2/authorize?${params.toString()}`;
}

async function exchangeCode(code) {
  const { clientId, clientSecret } = credentials();
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: CALLBACK_URL
  });
  const res = await fetch('https://id.twitch.tv/oauth2/token', { method: 'POST', body: params });
  if (!res.ok) throw new Error(`twitch token exchange failed: ${res.status} ${await res.text()}`);
  return res.json(); // { access_token, refresh_token, expires_in, scope, token_type }
}

async function refreshToken(refresh_token) {
  const { clientId, clientSecret } = credentials();
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token
  });
  const res = await fetch('https://id.twitch.tv/oauth2/token', { method: 'POST', body: params });
  if (!res.ok) throw new Error(`twitch token refresh failed: ${res.status} ${await res.text()}`);
  return res.json();
}

async function getMe(access_token) {
  const { clientId } = credentials();
  const res = await fetch('https://api.twitch.tv/helix/users', {
    headers: { Authorization: `Bearer ${access_token}`, 'Client-Id': clientId }
  });
  if (!res.ok) throw new Error(`twitch get user failed: ${res.status} ${await res.text()}`);
  const { data } = await res.json();
  return data[0]; // { id, login, display_name, profile_image_url, ... }
}

async function getUserByLogin(login, appToken) {
  const { clientId } = credentials();
  const res = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, {
    headers: { Authorization: `Bearer ${appToken}`, 'Client-Id': clientId }
  });
  if (!res.ok) throw new Error(`twitch get user by login failed: ${res.status} ${await res.text()}`);
  const { data } = await res.json();
  return data[0];
}

// A broadcaster user token is sufficient for the public stream lookup. The
// result intentionally contains no private channel data; callers only need
// to know whether Twitch currently marks the configured channel as live.
async function getStream(userId, accessToken) {
  const { clientId } = credentials();
  const res = await fetch(`https://api.twitch.tv/helix/streams?user_id=${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${accessToken}`, 'Client-Id': clientId }
  });
  if (!res.ok) throw new Error(`twitch get stream failed: ${res.status}`);
  const { data } = await res.json();
  return Array.isArray(data) ? data[0] || null : null;
}

async function getAppToken() {
  const { clientId, clientSecret } = credentials();
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'client_credentials'
  });
  const res = await fetch('https://id.twitch.tv/oauth2/token', { method: 'POST', body: params });
  if (!res.ok) throw new Error(`twitch app token failed: ${res.status} ${await res.text()}`);
  const json = await res.json();
  return json.access_token;
}

// Requires an access token belonging to the broadcaster with the
// moderation-read scope. Returns the full moderator list (paginated).
async function getModerators(broadcaster_id, broadcaster_access_token) {
  const { clientId } = credentials();
  let all = [];
  let cursor = null;
  do {
    const params = new URLSearchParams({ broadcaster_id, first: '100' });
    if (cursor) params.set('after', cursor);
    const res = await fetch(`https://api.twitch.tv/helix/moderation/moderators?${params}`, {
      headers: { Authorization: `Bearer ${broadcaster_access_token}`, 'Client-Id': clientId }
    });
    if (!res.ok) throw new Error(`twitch get moderators failed: ${res.status} ${await res.text()}`);
    const json = await res.json();
    all = all.concat(json.data);
    cursor = json.pagination && json.pagination.cursor;
  } while (cursor);
  return all; // [{ user_id, user_login, user_name }, ...]
}

async function createEventSubSubscription(accessToken, type, version, condition, sessionId) {
  const { clientId } = credentials();
  const res = await fetch('https://api.twitch.tv/helix/eventsub/subscriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Client-Id': clientId,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      type,
      version,
      condition,
      transport: { method: 'websocket', session_id: sessionId }
    })
  });
  if (!res.ok) throw new Error(`twitch create EventSub subscription failed: ${res.status} ${await res.text()}`);
  return res.json();
}

module.exports = { authorizeUrl, exchangeCode, refreshToken, getMe, getUserByLogin, getStream, getAppToken, getModerators, createEventSubSubscription };
