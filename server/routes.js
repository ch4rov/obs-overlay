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
    res.send(loginPageHtml(req.query.error === '1'));
  });

  router.post('/auth/password', (req, res, next) => {
    const configuredPassword = process.env.ADMIN_PASSWORD;
    if (!configuredPassword) return res.sendStatus(404);

    const submittedHash = crypto.createHash('sha256').update(String(req.body.password || '')).digest();
    const configuredHash = crypto.createHash('sha256').update(configuredPassword).digest();
    if (!crypto.timingSafeEqual(submittedHash, configuredHash)) {
      return res.redirect(303, '/login?error=1');
    }

    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.user = { id: 'password-admin', login: 'admin', name: 'Администратор', avatar: '' };
      req.session.isMod = true;
      req.session.save((saveError) => {
        if (saveError) return next(saveError);
        res.redirect('/');
      });
    });
  });

  router.get('/auth/twitch/login', (req, res) => {
    const state = auth.newState();
    req.session.oauthState = state;
    req.session.oauthRole = 'viewer';
    
    req.session.save(() => {
      res.redirect(twitch.authorizeUrl(state, { broadcaster: false }));
    });
  });

  router.get('/auth/twitch/connect-broadcaster', (req, res) => {
    const state = auth.newState();
    req.session.oauthState = state;
    req.session.oauthRole = 'broadcaster';
    
    req.session.save(() => {
      res.redirect(twitch.authorizeUrl(state, { broadcaster: true }));
    });
  });

router.get('/auth/twitch/callback', async (req, res) => {
    const { code, state, error, error_description } = req.query;

    console.log('=== DEBUG AUTH ===');
    console.log('Error from Twitch:', error, error_description);
    console.log('State from Twitch:', state);
    console.log('State in Session:', req.session ? req.session.oauthState : 'NO SESSION');
    console.log('Session ID:', req.sessionID);
    console.log('Req Secure:', req.secure);
    console.log('Req Hostname:', req.hostname);
    console.log('==================');

    if (error) {
      return res.status(400).send(`Twitch вернул ошибку: ${error} - ${error_description}`);
    }

    if (!code || !state || !req.session || state !== req.session.oauthState) {
      return res.status(400).send(`Неверный state. Ожидался: ${req.session?.oauthState}, получен: ${state}`);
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
          return res.status(503).send('Панель ещё не готова: владелец канала должен один раз авторизоваться.');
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

  admin.patch('/sources/order', (req, res) => {
    const { parentId = null, ids } = req.body;
    if (!store.reorderSources(parentId, ids)) return res.status(400).json({ error: 'invalid_layer_order' });
    io.emit('sources:changed');
    res.json(store.listSources());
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

function loginPageHtml(hasLoginError) {
  const loginHint = process.env.ADMIN_PASSWORD
    ? 'Войдите через Twitch (доступ для модераторов) или используйте временный пароль.'
    : 'Войдите через Twitch, чтобы попасть в панель (доступ только у модераторов канала).';
  const passwordLogin = process.env.ADMIN_PASSWORD
    ? `<form method="post" action="/auth/password">
      <label for="password">Временный пароль</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
      <button class="btn" type="submit">Войти по паролю</button>
    </form>${hasLoginError ? '<p class="error">Неверный пароль.</p>' : ''}`
    : '';

  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
  <title>Вход</title><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{background:#0f1115;color:#e8e9ec;font-family:Arial,sans-serif;display:flex;height:100vh;align-items:center;justify-content:center;margin:0}
  a.btn,.btn{display:inline-block;background:#9147ff;color:#fff;padding:12px 22px;border:0;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px;cursor:pointer}
  .box{text-align:center;max-width:360px;padding:24px}p{color:#8a8f9c;font-size:13px}form{display:grid;gap:10px;margin-top:24px;text-align:left}
  input{padding:12px;background:#20232b;border:1px solid #454956;border-radius:6px;color:#fff;font-size:16px}.error{color:#ff7777}</style></head>
  <body><div class="box"><h2>Панель оверлея</h2>
  <p>${loginHint}</p>
  <a class="btn" href="/auth/twitch/login">Войти через Twitch</a>${passwordLogin}</div></body></html>`;
}

module.exports = buildRouter;
