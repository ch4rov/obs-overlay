// Non-secret deployment settings live here so a production `.env` contains
// credentials only. Environment overrides are intentionally kept for the
// local/LAN compose override and one-off diagnostics; the deployed defaults
// below are the canonical public addresses.
const DEFAULTS = Object.freeze({
  port: 3000,
  adminHost: 'obs-overlay.ch4rov.pl',
  overlayHost: 'obs-overlay-exit.ch4rov.pl',
  overlayUrl: 'https://obs-overlay-exit.ch4rov.pl',
  twitchCallbackUrl: 'https://obs-overlay.ch4rov.pl/auth/twitch/callback',
  donationAlertsCallbackUrl: 'https://obs-overlay.ch4rov.pl/auth/donationalerts/callback',
  twitchBroadcasterLogin: 'ch4rov',
  // The owner token is used both for moderator revocation checks and the
  // optional native transparent Twitch chat. Reconnecting the owner grants
  // both scopes in a single, explicit Twitch consent screen.
  twitchModScope: 'moderation:read user:read:chat',
  sessionCookieSecure: true,
  obsWebsocketUrl: '',
  obsPreviewSource: '',
  obsPreviewWidth: 640,
  obsPreviewHeight: 360,
  obsPreviewIntervalMs: 1500
});

function optional(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function integer(name, fallback, min, max) {
  const value = Number(optional(name, fallback));
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
}

function boolean(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  return value === 'true';
}

const config = Object.freeze({
  port: integer('PORT', DEFAULTS.port, 1, 65535),
  adminHost: String(optional('ADMIN_HOST', DEFAULTS.adminHost)).toLowerCase(),
  overlayHost: String(optional('OVERLAY_HOST', DEFAULTS.overlayHost)).toLowerCase(),
  overlayUrl: optional('OVERLAY_PUBLIC_URL', DEFAULTS.overlayUrl),
  twitchCallbackUrl: optional('TWITCH_CALLBACK_URL', DEFAULTS.twitchCallbackUrl),
  // This is a fixed, non-secret deployment address. Register the same value
  // in the DonationAlerts developer application before connecting it.
  donationAlertsCallbackUrl: DEFAULTS.donationAlertsCallbackUrl,
  twitchBroadcasterLogin: String(optional('TWITCH_BROADCASTER_LOGIN', DEFAULTS.twitchBroadcasterLogin)).toLowerCase(),
  twitchModScope: optional('TWITCH_MOD_SCOPE', DEFAULTS.twitchModScope),
  sessionCookieSecure: boolean('SESSION_COOKIE_SECURE', DEFAULTS.sessionCookieSecure),
  obs: Object.freeze({
    url: optional('OBS_WEBSOCKET_URL', DEFAULTS.obsWebsocketUrl),
    password: process.env.OBS_WEBSOCKET_PASSWORD || '',
    source: optional('OBS_PREVIEW_SOURCE', DEFAULTS.obsPreviewSource),
    width: integer('OBS_PREVIEW_WIDTH', DEFAULTS.obsPreviewWidth, 160, 1280),
    height: integer('OBS_PREVIEW_HEIGHT', DEFAULTS.obsPreviewHeight, 90, 720),
    intervalMs: integer('OBS_PREVIEW_INTERVAL_MS', DEFAULTS.obsPreviewIntervalMs, 750, 10_000)
  })
});

module.exports = { DEFAULTS, config };
