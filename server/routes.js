const express = require('express');
const path = require('path');
const multer = require('multer');
const crypto = require('crypto');
const twitch = require('./twitch');
const store = require('./store');
const auth = require('./auth');

const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, '..', 'data', 'uploads'),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, crypto.randomUUID() + ext);
    }
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /^image\/(png|jpeg|gif|webp)$|^video\/(mp4|webm)$/.test(file.mimetype);
    cb(ok ? null : new Error('unsupported_type'), ok);
  }
});

function buildRouter(io) {
  const router = express.Router();

  // ---------- auth ----------
  router.get('/login', (req, res) => {
    res.send(loginPageHtml());
  });

  router.get('/auth/twitch/login', (req, res) => {
    const state = auth.newState();
    req.session.oauthState = state;
    req.session.oauthRole = 'viewer';
    res.redirect(twitch.authorizeUrl(state, { broadcaster: false }));
  });

  // One-time flow: the channel owner runs this once so the app can read
  // the moderator list on everyone else's behalf.
  router.get('/auth/twitch/connect-broadcaster', (req, res) => {
    const state = auth.newState();
    req.session.oauthState = state;
    req.session.oauthRole = 'broadcaster';
    res.redirect(twitch.authorizeUrl(state, { broadcaster: true }));
  });

  router.get('/auth/twitch/callback', async (req, res) => {
    const { code, state } = req.query;
    if (!code || !state || state !== req.session.oauthState) {
      return res.status(400).send('Неверный state/код авторизации, попробуйте войти заново.');
    }
    const role = req.session.oauthRole;
    delete req.session.oauthState;
    delete req.session.oauthRole;
    try {
      const tokenResp = await twitch.exchangeCode(code);
      const me = await twitch.getMe(tokenResp.access_token);

      if (role === 'broadcaster') {
        if (me.login.toLowerCase() !== auth.BROADCASTER_LOGIN) {
          return res.status(403).send(`Этот Twitch-аккаунт (${me.login}) не совпадает с TWITCH_BROADCASTER_LOGIN (${auth.BROADCASTER_LOGIN}).`);
        }
        store.setBroadcasterToken({
          access_token: tokenResp.access_token,
          refresh_token: tokenResp.refresh_token,
          broadcaster_id: me.id,
          expiresAt: Date.now() + tokenResp.expires_in * 1000
        });
        req.session.user = { id: me.id, login: me.login, name: me.display_name, avatar: me.profile_image_url };
        req.session.isMod = true;
        return res.redirect('/?broadcaster_connected=1');
      }

      req.session.user = { id: me.id, login: me.login, name: me.display_name, avatar: me.profile_image_url };
      try {
        req.session.isMod = await auth.isModerator(me);
      } catch (e) {
        if (e.code === 'broadcaster_not_connected') {
          return res.status(503).send(
            'Панель ещё не готова: владелец канала должен один раз авторизоваться по ссылке ' +
            '<code>/auth/twitch/connect-broadcaster</code>, чтобы приложение могло проверять модераторов.'
          );
        }
        throw e;
      }
      res.redirect('/');
    } catch (e) {
      console.error(e);
      res.status(500).send('Ошибка авторизации через Twitch: ' + e.message);
    }
  });

  router.get('/auth/logout', (req, res) => {
    req.session.destroy(() => res.redirect('/login'));
  });

  // ---------- admin API (moderators only) ----------
  const admin = express.Router();
  admin.use(auth.requireModerator);

  admin.get('/me', (req, res) => res.json(req.session.user));

  admin.get('/sources', (req, res) => res.json(store.listSources()));

  admin.post('/sources', (req, res) => {
    const s = store.addSource(req.body);
    io.emit('sources:changed');
    res.json(s);
  });

  admin.patch('/sources/:id', (req, res) => {
    const s = store.updateSource(req.params.id, req.body);
    if (!s) return res.status(404).end();
    io.emit('sources:changed');
    res.json(s);
  });

  admin.delete('/sources/:id', (req, res) => {
    store.deleteSource(req.params.id);
    io.emit('sources:changed');
    res.status(204).end();
  });

  admin.post('/upload', (req, res) => {
    upload.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: 'no_file' });
      res.json({ url: '/uploads/' + req.file.filename });
    });
  });

  router.use('/api/admin', admin);

  // ---------- shared config (no auth; just tells the admin UI its own overlay URL) ----------
  router.get('/api/config', (req, res) => {
    res.json({ overlayHost: process.env.OVERLAY_HOST });
  });

  // ---------- public API (overlay - no auth) ----------
  router.get('/api/public/sources', (req, res) => {
    store.pruneExpiredAlerts();
    res.json(store.listSources());
  });

  return router;
}

function loginPageHtml() {
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
  <title>Вход</title><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{background:#0f1115;color:#e8e9ec;font-family:Arial,sans-serif;display:flex;height:100vh;align-items:center;justify-content:center;margin:0}
  a.btn{background:#9147ff;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600}
  .box{text-align:center}p{color:#8a8f9c;font-size:13px}</style></head>
  <body><div class="box"><h2>Панель оверлея</h2>
  <p>Войдите через Twitch, чтобы попасть в панель (доступ только у модераторов канала).</p>
  <a class="btn" href="/auth/twitch/login">Войти через Twitch</a></div></body></html>`;
}

module.exports = buildRouter;
