// DonationAlerts OAuth/API client.  It deliberately lives on the server:
// Browser Source and moderator browsers only ever receive the resulting
// donation event, never the provider access or Centrifugo connection tokens.
const { config } = require('./config');
const store = require('./store');

const AUTH_URL = 'https://www.donationalerts.com/oauth/authorize';
const TOKEN_URL = 'https://www.donationalerts.com/oauth/token';
const API_URL = 'https://www.donationalerts.com/api/v1';
const SCOPES = 'oauth-user-show oauth-donation-subscribe';

function credentials() {
  const value = store.getDonationAlertsCredentials();
  if (!value.clientId || !value.clientSecret) {
    throw new Error('Сначала укажи Client ID и Client Secret DonationAlerts в настройках владельца.');
  }
  return value;
}

function authorizeUrl(state) {
  const { clientId } = credentials();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: config.donationAlertsCallbackUrl,
    response_type: 'code',
    scope: SCOPES,
    state
  });
  return `${AUTH_URL}?${params.toString()}`;
}

async function requestToken(params) {
  const response = await fetch(TOKEN_URL, { method: 'POST', body: new URLSearchParams(params) });
  if (!response.ok) throw new Error(`DonationAlerts OAuth: ${response.status}`);
  return response.json();
}

async function exchangeCode(code) {
  const { clientId, clientSecret } = credentials();
  return requestToken({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: config.donationAlertsCallbackUrl
  });
}

async function refreshToken(refreshToken) {
  const { clientId, clientSecret } = credentials();
  return requestToken({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
    redirect_uri: config.donationAlertsCallbackUrl
  });
}

async function getValidAccessToken() {
  const stored = store.getDonationAlertsToken();
  if (!stored?.access_token) return null;
  if (!stored.expiresAt || Date.now() < Number(stored.expiresAt) - 60_000) return stored.access_token;
  if (!stored.refresh_token) return null;
  try {
    const fresh = await refreshToken(stored.refresh_token);
    const updated = {
      ...stored,
      access_token: fresh.access_token,
      refresh_token: fresh.refresh_token || stored.refresh_token,
      expiresAt: Date.now() + Math.max(60, Number(fresh.expires_in) || 3600) * 1000
    };
    store.setDonationAlertsToken(updated);
    return updated.access_token;
  } catch (error) {
    console.error('[donationalerts] token refresh failed:', error.message);
    return null;
  }
}

async function api(path, accessToken, options = {}) {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(options.headers || {})
    }
  });
  if (!response.ok) throw new Error(`DonationAlerts API ${path}: ${response.status}`);
  return response.json();
}

async function getCurrentUser(accessToken) {
  const response = await api('/user/oauth', accessToken);
  const user = response?.data || response;
  if (!user?.id || !user.socket_connection_token) throw new Error('DonationAlerts не вернул данные пользователя или socket token.');
  return user;
}

async function subscribeToChannels(accessToken, channels, client) {
  const response = await api('/centrifuge/subscribe', accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channels, client })
  });
  return response?.data?.channels || response?.channels || [];
}

module.exports = {
  authorizeUrl,
  exchangeCode,
  getCurrentUser,
  getValidAccessToken,
  subscribeToChannels
};
