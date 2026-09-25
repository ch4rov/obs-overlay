require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');

const buildRouter = require('./routes');

const PORT = process.env.PORT || 3000;
const ADMIN_HOST = process.env.ADMIN_HOST;
const OVERLAY_HOST = process.env.OVERLAY_HOST;

for (const v of ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'TWITCH_CALLBACK_URL', 'TWITCH_BROADCASTER_LOGIN', 'ADMIN_HOST', 'OVERLAY_HOST', 'SESSION_SECRET']) {
  if (!process.env[v]) console.warn(`[config] переменная окружения ${v} не задана — смотри .env.example`);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { path: '/socket.io/' });

app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { 
    httpOnly: true, 
    secure: false, 
    sameSite: 'lax', 
    maxAge: 30 * 24 * 3600 * 1000 
  }
}));

// which "site" is this request for: overlay (public, no auth) or admin (moderators)
app.use((req, res, next) => {
  req.isOverlayCtx = req.hostname === OVERLAY_HOST || req.query.overlay !== undefined;
  next();
});

// uploaded media - always public, both sites need to render it
app.use('/uploads', express.static(path.join(__dirname, '..', 'data', 'uploads'), { maxAge: '7d' }));

app.use(buildRouter(io));

const overlayStatic = express.static(path.join(__dirname, '..', 'public', 'overlay'));
const adminStatic = express.static(path.join(__dirname, '..', 'public', 'admin'));

app.use((req, res, next) => {
  if (!req.isOverlayCtx) return next();
  overlayStatic(req, res, next);
});

app.use((req, res, next) => {
  if (req.isOverlayCtx) return next();
  if (!req.session.user) return res.redirect('/login');
  if (req.session.isMod === false) return res.status(403).send('Доступ запрещён: ваш Twitch-аккаунт не модератор этого канала.');
  adminStatic(req, res, next);
});

app.use((req, res) => res.status(404).send('Not found'));

io.on('connection', () => {}); // clients only listen for 'sources:changed'; no inbound events needed

server.listen(PORT, () => console.log(`obs-overlay listening on :${PORT} (admin=${ADMIN_HOST}, overlay=${OVERLAY_HOST})`));
