require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');

const buildRouter = require('./routes');
const ObsPreview = require('./obs-preview');
const TwitchChatBridge = require('./twitch-chat');
const DonationAlertsBridge = require('./donationalerts-bridge');
const twitch = require('./twitch');
const auth = require('./auth');
const store = require('./store');
const { config } = require('./config');
const runtime = require('./runtime');

const PORT = config.port;
const ADMIN_HOST = config.adminHost;
const OVERLAY_HOST = config.overlayHost;
const cookieSecure = config.sessionCookieSecure;

if (!process.env.SESSION_SECRET) console.warn('[config] SESSION_SECRET не задан: используется сгенерированный секрет из data/runtime.json');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { path: '/socket.io/' });
const obsPreview = new ObsPreview(store.getObsSettings());
const twitchChat = new TwitchChatBridge(io);
const donationAlerts = new DonationAlertsBridge(io);

let twitchLiveRefreshInFlight = false;
async function refreshTwitchLiveState() {
  if (twitchLiveRefreshInFlight) return;
  twitchLiveRefreshInFlight = true;
  try {
    const broadcaster = store.getBroadcasterToken();
    const accessToken = broadcaster ? await auth.getValidBroadcasterToken() : null;
    const live = Boolean(accessToken && broadcaster?.broadcaster_id && await twitch.getStream(broadcaster.broadcaster_id, accessToken));
    obsPreview.setTwitchLive(live);
  } catch (error) {
    // Fail closed: when Twitch cannot verify the channel, do not expose a
    // possibly stale OBS frame as a live program preview.
    console.warn('[obs-preview] Twitch live-state check failed:', error.message);
    obsPreview.setTwitchLive(false);
  } finally {
    twitchLiveRefreshInFlight = false;
  }
}

app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  secret: runtime.sessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: { 
    httpOnly: true, 
    secure: cookieSecure,
    sameSite: 'lax', 
    maxAge: 30 * 24 * 3600 * 1000 
  }
}));

// which "site" is this request for: overlay (public, no auth) or admin (moderators)
app.use((req, res, next) => {
  const hostname = req.hostname.toLowerCase();
  // ?overlay=1 keeps a single local URL convenient during LAN development.
  // If both hosts intentionally point to the same LAN address, the explicit
  // query marker wins and the bare address remains the admin panel.
  req.isOverlayCtx = req.query.overlay !== undefined || (OVERLAY_HOST && hostname === OVERLAY_HOST && hostname !== ADMIN_HOST);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('X-Download-Options', 'noopen');
  res.setHeader('Origin-Agent-Cluster', '?1');
  // The control panel and the public overlay do not need cross-window access
  // to other origins. Do not enable COEP here: third-party Twitch, YouTube,
  // donation and custom iframe widgets intentionally remain supported.
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // The public overlay is intentionally embedded by the panel on the sibling
  // admin subdomain for the program monitor. The panel itself never is.
  res.setHeader('Cross-Origin-Resource-Policy', req.isOverlayCtx ? 'cross-origin' : 'same-origin');
  // Embedded YouTube/Twitch players need the parent origin to validate the
  // embed. This standard policy shares only scheme + host cross-origin, never
  // the full admin/overlay URL.
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.isOverlayCtx) {
    // Browser Source is top-level, so frame-ancestors does not affect OBS.
    // frame-src remains deliberately broad because the owner may add a
    // legitimate third-party widget. The source itself is server-validated.
    res.setHeader('Content-Security-Policy', `default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self' https://${ADMIN_HOST}; form-action 'none'; img-src 'self' data: blob: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-src http: https:; worker-src 'self' blob:`);
  } else {
    res.setHeader('X-Frame-Options', 'DENY');
    // Moderators can add iframe widgets, so the editor preview must be able
    // to render the same HTTPS/HTTP frames as the public overlay.
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: blob: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-src http: https:; worker-src 'self' blob:");
  }
  next();
});

// uploaded media - always public, both sites need to render it
app.use('/uploads', express.static(path.join(__dirname, '..', 'data', 'uploads'), { maxAge: '7d' }));

app.use(buildRouter(io, obsPreview, twitchChat, donationAlerts));

const overlayStatic = express.static(path.join(__dirname, '..', 'public', 'overlay'));
const adminStatic = express.static(path.join(__dirname, '..', 'public', 'admin'));

app.use((req, res, next) => {
  if (!req.isOverlayCtx) return next();
  overlayStatic(req, res, next);
});

app.use((req, res, next) => {
  if (req.isOverlayCtx) return next();
  // A persisted session can outlive a move to another host while the runtime
  // encryption key did not. Do not serve a half-working editor in that state:
  // the setup wizard is the only safe way to restore the Twitch credentials.
  if (store.isSetupRequired()) return res.redirect('/setup');
  if (!req.session.user) return res.redirect('/login');
  if (req.session.isMod === false) return res.status(403).send('Доступ запрещён: ваш Twitch-аккаунт не модератор этого канала.');
  adminStatic(req, res, next);
});

app.use((req, res) => res.status(404).send('Not found'));

io.on('connection', () => {}); // clients only listen for 'sources:changed'; no inbound events needed

server.listen(PORT, () => {
  obsPreview.start();
  refreshTwitchLiveState();
  setInterval(refreshTwitchLiveState, 30_000);
  twitchChat.start();
  donationAlerts.start();
  console.log(`obs-overlay listening on :${PORT} (admin=${ADMIN_HOST}, overlay=${OVERLAY_HOST})`);
});
