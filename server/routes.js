const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const twitch = require('./twitch');
const donationAlerts = require('./donationalerts');
const store = require('./store');
const auth = require('./auth');
const { config } = require('./config');
const { SourceInputError } = require('./sources');
const { ProfileInputError, SettingsInputError } = require('./store');

const execFileAsync = promisify(execFile);
const DONATIONALERTS_ORIGINS = new Set(['donationalerts.com', 'www.donationalerts.com']);
const DONATIONALERTS_MAX_HTML_BYTES = 1024 * 1024;

const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, '..', 'data', 'uploads'),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, crypto.randomUUID() + ext);
    }
  }),
  limits: { fileSize: 30 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();
    const allowedExtensions = new Set(['.jpg', '.jpeg', '.png', '.gif', '.mp4', '.webm', '.ogv', '.ogg', '.mp3', '.wav', '.aac', '.m4a']);
    const allowedMimetypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'video/mp4', 'video/webm', 'video/ogg', 'application/ogg', 'audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/aac', 'audio/mp4', 'audio/x-m4a']);
    const ok = allowedExtensions.has(extension) && allowedMimetypes.has(file.mimetype);
    cb(ok ? null : new Error('unsupported_type'), ok);
  }
});

// OBS Browser Source is Chromium-based: an MP4 carrying HEVC/H.265 can play
// its audio but show a black frame. Normalize only non-H.264 MP4 uploads;
// WebM/Ogg stay untouched and ordinary H.264 uploads incur no extra work.
async function normalizeUploadedMp4(file) {
  if (path.extname(file.filename).toLowerCase() !== '.mp4') return;
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name',
    '-of', 'default=nokey=1:noprint_wrappers=1', file.path
  ], { timeout: 20_000 });
  if (stdout.trim().toLowerCase() === 'h264') return;

  const output = file.path + '.browser.mp4';
  try {
    await execFileAsync('ffmpeg', [
      '-y', '-i', file.path, '-map', '0:v:0', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output
    ], { timeout: 5 * 60_000, maxBuffer: 1024 * 1024 });
    await fs.promises.rename(output, file.path);
    console.info(`[upload] normalized ${file.filename} for browser playback`);
  } catch (error) {
    await fs.promises.rm(output, { force: true }).catch(() => {});
    throw error;
  }
}

function buildRouter(io, obsPreview, twitchChat, donationAlertsBridge) {
  const router = express.Router();

  // ---------- auth ----------
  router.get('/setup', (req, res) => {
    if (!store.isSetupRequired()) return res.redirect('/login');
    res.send(setupPageHtml(req.query.error));
  });

  router.post('/setup', (req, res) => {
    if (!store.isSetupRequired()) return res.redirect('/login');
    try {
      store.setup(req.body);
      res.redirect('/login?setup=1');
    } catch (error) {
      if (error instanceof SettingsInputError) return res.status(400).send(setupPageHtml(error.message));
      console.error('initial setup failed:', error);
      res.status(500).send(setupPageHtml('Не удалось сохранить настройки'));
    }
  });

  router.get('/login', (req, res) => {
    if (store.isSetupRequired()) return res.redirect('/setup');
    res.send(loginPageHtml(req.query.error === '1', req.query.setup === '1', req.query.reason === 'access_revoked'));
  });

  router.post('/auth/password', (req, res, next) => {
    if (store.isSetupRequired()) return res.redirect('/setup');
    if (!store.publicSettings().temporaryPasswordConfigured) return res.sendStatus(404);
    if (!store.verifyTemporaryPassword(req.body.password)) {
      return res.redirect(303, '/login?error=1');
    }

    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.user = { id: 'password-admin', login: 'admin', name: 'Администратор', avatar: '' };
      req.session.isMod = true;
      req.session.moderationCheckedAt = Date.now();
      req.session.save((saveError) => {
        if (saveError) return next(saveError);
        res.redirect('/');
      });
    });
  });

  router.get('/auth/twitch/login', (req, res) => {
    if (store.isSetupRequired()) return res.redirect('/setup');
    const state = auth.newState();
    req.session.oauthState = state;
    req.session.oauthRole = 'viewer';
    
    req.session.save(() => {
      res.redirect(twitch.authorizeUrl(state, { broadcaster: false }));
    });
  });

  router.get('/auth/twitch/connect-broadcaster', (req, res) => {
    if (store.isSetupRequired()) return res.redirect('/setup');
    const state = auth.newState();
    req.session.oauthState = state;
    req.session.oauthRole = 'broadcaster';
    
    req.session.save(() => {
      res.redirect(twitch.authorizeUrl(state, { broadcaster: true }));
    });
  });

  router.get('/auth/twitch/callback', async (req, res) => {
    const { code, state, error, error_description } = req.query;

    if (error) {
      return res.status(400).send(`Twitch вернул ошибку: ${error} - ${error_description}`);
    }

    if (!code || !state || !req.session || state !== req.session.oauthState) {
      return res.status(400).send('Неверный или устаревший OAuth state. Запусти вход через Twitch ещё раз.');
    }

    const role = req.session.oauthRole;
    delete req.session.oauthState;
    delete req.session.oauthRole;

    try {
      const tokenResp = await twitch.exchangeCode(code);
      const me = await twitch.getMe(tokenResp.access_token);

      if (role === 'broadcaster') {
        if (me.login.toLowerCase() !== auth.getBroadcasterLogin()) {
          return res.status(403).send(`Этот Twitch-аккаунт (${me.login}) не совпадает с владельцем канала (${auth.getBroadcasterLogin()}).`);
        }
        store.setBroadcasterToken({
          access_token: tokenResp.access_token,
          refresh_token: tokenResp.refresh_token,
          broadcaster_id: me.id,
          scopes: Array.isArray(tokenResp.scope) ? tokenResp.scope : [],
          expiresAt: Date.now() + tokenResp.expires_in * 1000
        });
        twitchChat?.restart();
        req.session.user = { id: me.id, login: me.login, name: me.display_name, avatar: me.profile_image_url };
        req.session.isMod = true;
        req.session.moderationCheckedAt = Date.now();
        return res.redirect('/?broadcaster_connected=1');
      }

      req.session.user = { id: me.id, login: me.login, name: me.display_name, avatar: me.profile_image_url };
      try {
        req.session.isMod = await auth.isModerator(me, { forceRefresh: true });
        req.session.moderationCheckedAt = Date.now();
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

  // DonationAlerts is connected by the channel owner only. The OAuth state
  // remains in that owner's existing panel session, so a moderator cannot
  // attach a different donation account by guessing a callback URL.
  router.get('/auth/donationalerts/connect', auth.requireModerator, auth.requireOwner, (req, res) => {
    try {
      const state = auth.newState();
      req.session.donationAlertsState = state;
      req.session.save(error => {
        if (error) return res.status(500).send('Не удалось сохранить OAuth-сессию DonationAlerts.');
        res.redirect(donationAlerts.authorizeUrl(state));
      });
    } catch (error) {
      res.status(400).send(escapeHtmlAttribute(error.message));
    }
  });

  router.get('/auth/donationalerts/callback', auth.requireModerator, auth.requireOwner, async (req, res) => {
    const { code, state, error, error_description } = req.query;
    if (error) return res.status(400).send(`DonationAlerts вернул ошибку: ${escapeHtmlAttribute(error)} — ${escapeHtmlAttribute(error_description || '')}`);
    if (!code || !state || state !== req.session?.donationAlertsState) {
      return res.status(400).send('Неверный или устаревший OAuth state DonationAlerts. Запусти подключение ещё раз.');
    }
    delete req.session.donationAlertsState;
    try {
      const token = await donationAlerts.exchangeCode(code);
      const accessToken = token.access_token;
      if (!accessToken) throw new Error('DonationAlerts не вернул access token.');
      const user = await donationAlerts.getCurrentUser(accessToken);
      store.setDonationAlertsToken({
        access_token: accessToken,
        refresh_token: token.refresh_token || '',
        expiresAt: Date.now() + Math.max(60, Number(token.expires_in) || 3600) * 1000,
        userId: user.id,
        userName: user.name || user.username || ''
      });
      donationAlertsBridge?.restart();
      req.session.save(saveError => {
        if (saveError) return res.status(500).send('DonationAlerts подключён, но не удалось сохранить сессию панели.');
        res.redirect('/?donationalerts_connected=1');
      });
    } catch (exchangeError) {
      console.error('[donationalerts] oauth callback failed:', exchangeError.message);
      res.status(502).send(`Не удалось подключить DonationAlerts: ${escapeHtmlAttribute(exchangeError.message)}`);
    }
  });

  // ---------- admin API (moderators only) ----------
  const admin = express.Router();
  // Every full page load calls this endpoint first. It deliberately bypasses
  // the one-minute shared Twitch cache, so a revoked account cannot restore
  // an old session by simply refreshing the browser.
  admin.get('/me', auth.requireFreshModerator, (req, res) => res.json({ ...req.session.user, isOwner: auth.isOwner(req) }));

  // The client pings this endpoint every minute while the panel is open.
  // Other protected requests use the same server-side 60-second check too.
  admin.get('/session', auth.requireModerator, (req, res) => res.json({ ok: true, checkedAt: req.session.moderationCheckedAt || Date.now() }));

  admin.use(auth.requireModerator);

  admin.get('/owner-settings', auth.requireOwner, (req, res) => res.json({
    ...store.publicSettings(),
    twitchChat: twitchChat?.state?.() || { configured: false, connected: false, subscribed: false, error: 'Чат недоступен' },
    donationAlerts: donationAlertsBridge?.state?.() || { configured: false, connectedAccount: false, connected: false, subscribed: false, error: 'DonationAlerts недоступен' },
    donationAlertsCallbackUrl: config.donationAlertsCallbackUrl
  }));
  admin.patch('/owner-settings', auth.requireOwner, (req, res) => {
    try {
      const settings = store.updateSettings(req.body);
      const hasObsChange = ['obsWebsocketUrl', 'obsPreviewSource', 'obsWebsocketPassword'].some(key => Object.prototype.hasOwnProperty.call(req.body || {}, key));
      const hasDonationAlertsChange = ['donationAlertsClientId', 'donationAlertsClientSecret'].some(key => Object.prototype.hasOwnProperty.call(req.body || {}, key));
      const preview = hasObsChange && obsPreview ? obsPreview.configure(store.getObsSettings()) : obsPreview?.state?.();
      if (hasDonationAlertsChange) donationAlertsBridge?.restart();
      res.json({ ...settings, obsPreview: preview, twitchChat: twitchChat?.state?.() || null, donationAlerts: donationAlertsBridge?.state?.() || null, donationAlertsCallbackUrl: config.donationAlertsCallbackUrl });
    } catch (error) { sendInputError(res, error); }
  });

  admin.get('/obs-preview', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(obsPreview?.state?.() || { enabled: false, connected: false, imageData: null, updatedAt: null, error: null });
  });

  admin.get('/twitch-chat-status', auth.requireOwner, (req, res) => {
    res.json(twitchChat?.state?.() || { configured: false, connected: false, subscribed: false, error: 'Чат недоступен' });
  });

  // Lets the owner validate an alert template, image and Browser Source audio
  // before waiting for a real viewer. This endpoint never calls DA and is
  // deliberately unavailable to regular moderators.
  admin.post('/donationalerts/test', auth.requireOwner, (req, res) => {
    io.emit('donationalerts:donation', {
      id: `test-${crypto.randomUUID()}`,
      username: 'Тестовый зритель',
      message: 'Проверка шаблона DonationAlerts',
      amount: 100,
      currency: 'RUB',
      messageType: 'donation',
      createdAt: Date.now(),
      test: true
    });
    res.status(204).end();
  });

  const emitSceneChange = () => {
    io.emit('sources:changed');
    io.emit('profiles:changed');
  };

  admin.get('/profiles', (req, res) => res.json(store.listProfiles()));

  admin.post('/profiles', (req, res) => {
    try {
      const profile = store.createProfile(req.body?.name);
      emitSceneChange();
      res.status(201).json({ profile, ...store.listProfiles() });
    } catch (error) { sendInputError(res, error); }
  });

  admin.post('/profiles/import', (req, res) => {
    try {
      const profile = store.importProfile(req.body);
      emitSceneChange();
      res.status(201).json({ profile, ...store.listProfiles() });
    } catch (error) { sendInputError(res, error); }
  });

  admin.patch('/profiles/active', (req, res) => {
    const profile = store.activateProfile(req.body?.id);
    if (!profile) return res.status(404).json({ error: 'profile_not_found' });
    emitSceneChange();
    res.json(store.listProfiles());
  });

  admin.get('/profiles/:id/export', (req, res) => {
    const payload = store.exportProfile(req.params.id);
    if (!payload) return res.status(404).json({ error: 'profile_not_found' });
    // Node's HTTP implementation forbids non-Latin-1 response headers. The
    // old filename accepted Cyrillic and therefore turned a valid export into
    // HTTP 500. The JSON still keeps the original Russian profile name.
    const safeName = payload.profile.name.normalize('NFKD').replace(/[^\x00-\x7F]/g, '').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'profile';
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.obs-overlay-profile.json"`);
    res.json(payload);
  });

  admin.delete('/profiles/:id', (req, res) => {
    try {
      const activeProfileId = store.deleteProfile(req.params.id);
      if (!activeProfileId) return res.status(404).json({ error: 'profile_not_found' });
      emitSceneChange();
      res.json(store.listProfiles());
    } catch (error) { sendInputError(res, error); }
  });

  admin.get('/sources', (req, res) => res.json(store.listSources()));

  admin.post('/sources', (req, res) => {
    try {
      const s = store.addSource(req.body);
      emitSceneChange();
      res.status(201).json(s);
    } catch (error) {
      sendInputError(res, error);
    }
  });

  admin.patch('/sources/order', (req, res) => {
    const { parentId = null, ids } = req.body;
    if (!store.reorderSources(parentId, ids)) return res.status(400).json({ error: 'invalid_layer_order' });
    emitSceneChange();
    res.json(store.listSources());
  });

  admin.patch('/sources/:id', (req, res) => {
    try {
      const s = store.updateSource(req.params.id, req.body);
      if (!s) return res.status(404).json({ error: 'source_not_found' });
      emitSceneChange();
      res.json(s);
    } catch (error) {
      sendInputError(res, error);
    }
  });

  admin.delete('/sources/:id', (req, res) => {
    if (!store.deleteSource(req.params.id)) return res.status(404).json({ error: 'source_not_found' });
    emitSceneChange();
    res.status(204).end();
  });

  admin.post('/upload', (req, res) => {
    upload.single('file')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: 'no_file' });
      try {
        await normalizeUploadedMp4(req.file);
        res.json({ url: '/uploads/' + req.file.filename });
      } catch (error) {
        await fs.promises.rm(req.file.path, { force: true }).catch(() => {});
        console.error('media normalization failed:', error.message);
        res.status(415).json({ error: 'Видео не удалось подготовить для OBS Browser Source. Перекодируй его в H.264/AAC.' });
      }
    });
  });

  router.use('/api/admin', admin);

  // ---------- config shown only to a logged-in moderator ----------
  router.get('/api/config', auth.requireModerator, (req, res) => {
    res.json({ overlayHost: config.overlayHost, overlayUrl: config.overlayUrl });
  });

  // ---------- public API (overlay - no auth) ----------
  router.get('/api/public/sources', (req, res) => {
    if (!req.isOverlayCtx) return res.status(404).end();
    store.pruneExpiredAlerts();
    res.json(store.listSources());
  });

  router.get('/api/public/twitch-chat', (req, res) => {
    if (!req.isOverlayCtx) return res.status(404).end();
    res.setHeader('Cache-Control', 'no-store');
    res.json(twitchChat?.recentMessages(req.query.channel) || []);
  });

  // DonationAlerts intentionally sends frame-ancestors/X-Frame-Options that
  // permit only its own domain. Its personal OBS widget URL is still safe to
  // use here, but needs to be served from our overlay origin to compose it
  // with the other layers. The source ID is checked against the stored scene,
  // so this endpoint cannot become an open proxy to arbitrary hosts.
  router.get('/api/public/donationalerts/:sourceId', async (req, res) => {
    if (!req.isOverlayCtx) return res.status(404).end();
    const source = store.getSource(req.params.sourceId);
    if (!source || source.type !== 'iframe' || !isDonationAlertsWidget(source.url)) {
      return res.status(404).end();
    }

    try {
      const upstream = await fetch(source.url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(12_000),
        headers: {
          'User-Agent': 'obs-overlay/1.0 DonationAlerts widget proxy',
          'Accept': 'text/html,application/xhtml+xml'
        }
      });
      const contentType = upstream.headers.get('content-type') || '';
      const contentLength = Number(upstream.headers.get('content-length') || 0);
      if (!upstream.ok || !contentType.includes('text/html') || contentLength > DONATIONALERTS_MAX_HTML_BYTES) {
        return res.status(502).send('DonationAlerts widget is unavailable');
      }
      const html = await upstream.text();
      if (Buffer.byteLength(html) > DONATIONALERTS_MAX_HTML_BYTES) {
        return res.status(502).send('DonationAlerts widget response is too large');
      }

      // This CSP is intentionally limited to this one trusted widget proxy.
      // It allows the widget's scripts, styles, media and Socket.IO connection
      // while leaving the normal panel/overlay CSP strict.
      res.removeHeader('X-Frame-Options');
      res.setHeader('Content-Security-Policy', donationAlertsCsp());
      res.setHeader('Cache-Control', 'no-store');
      res.type('html').send(injectDonationAlertsBase(html, source.url));
    } catch (error) {
      console.error('DonationAlerts widget proxy failed:', error.message);
      res.status(502).send('DonationAlerts widget could not be loaded');
    }
  });

  return router;
}

function isDonationAlertsWidget(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && DONATIONALERTS_ORIGINS.has(url.hostname.toLowerCase()) && url.pathname.startsWith('/widget/');
  } catch {
    return false;
  }
}

function donationAlertsCsp() {
  return [
    "default-src 'self' data: blob: https:",
    // The proxy injects one server-generated base URL so the widget's
    // relative scripts/styles continue to resolve on DonationAlerts.  The
    // earlier `base-uri 'none'` blocked that very base element.
    'base-uri https:',
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:",
    "style-src 'self' 'unsafe-inline' https:",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https:",
    "media-src 'self' data: blob: https:",
    "connect-src 'self' https: wss:",
    "frame-src 'self' https:",
    "object-src 'none'"
  ].join('; ');
}

function injectDonationAlertsBase(html, sourceUrl) {
  // The original document may carry a meta CSP too. Its HTTP anti-frame
  // headers are not forwarded, and a base keeps relative script/style URLs
  // resolving at the exact personal widget URL (including its path).
  const withoutMetaCsp = html.replace(/<meta\b[^>]+http-equiv\s*=\s*["']?(?:content-security-policy|x-frame-options)[^>]*>/gi, '');
  const upstream = new URL(sourceUrl);
  const origin = upstream.origin;
  // Absolute-path assets ignore HTML's <base> and otherwise become requests
  // to our overlay host. Rewrite the initial document's assets to DA itself;
  // this is required for the widget's scripts, styles and fonts to start.
  const rewrittenAssets = withoutMetaCsp.replace(/\b(src|href|action)\s*=\s*(["'])\/(?!\/)/gi, (_match, attribute, quote) => `${attribute}=${quote}${origin}/`);
  // The upstream widget is shown over a game capture, never as a web card.
  // Keep its document canvas transparent; individual alert variation design
  // remains owned by DonationAlerts and is configured there per event.
  const base = `<base href="${escapeHtmlAttribute(sourceUrl)}"><style id="obs-overlay-da-transparent">html,body{background:transparent!important}</style>`;
  if (/<head\b[^>]*>/i.test(rewrittenAssets)) {
    return rewrittenAssets.replace(/<head\b[^>]*>/i, match => match + base);
  }
  return `<!doctype html><html><head>${base}</head><body>${rewrittenAssets}</body></html>`;
}

function escapeHtmlAttribute(value) {
  return String(value).replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

function sendInputError(res, error) {
  if (error instanceof SourceInputError || error instanceof ProfileInputError || error instanceof SettingsInputError) return res.status(400).json({ error: error.message });
  console.error('source operation failed:', error);
  return res.status(500).json({ error: 'internal_error' });
}

function loginPageHtml(hasLoginError, justConfigured = false, accessRevoked = false) {
  const hasTemporaryPassword = store.publicSettings().temporaryPasswordConfigured;
  const loginHint = hasTemporaryPassword
    ? 'Войдите через Twitch (доступ для модераторов) или используйте временный пароль.'
    : 'Войдите через Twitch, чтобы попасть в панель (доступ только у модераторов канала).';
  const passwordLogin = hasTemporaryPassword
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
  <p>${loginHint}</p>${accessRevoked ? '<p class="error">Доступ к панели отозван: аккаунт больше не является активным модератором.</p>' : ''}${justConfigured ? '<p class="ok">Настройка сохранена. Теперь войди через Twitch.</p>' : ''}
  <a class="btn" href="/auth/twitch/login">Войти через Twitch</a>${passwordLogin}</div></body></html>`;
}

function setupPageHtml(errorMessage = '') {
  const error = errorMessage ? `<p class="error">${escapeHtmlAttribute(errorMessage)}</p>` : '';
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Первый запуск</title>
  <style>body{background:#0f1115;color:#e8e9ec;font-family:Arial,sans-serif;min-height:100vh;display:grid;place-items:center;margin:0}.box{width:min(520px,calc(100vw - 36px));padding:26px;border:1px solid #303848;border-radius:14px;background:#171d29}h1{margin:0 0 7px;font-size:22px}p{color:#aeb7c8;font-size:13px;line-height:1.45}form{display:grid;gap:12px;margin-top:20px}label{display:grid;gap:5px;font-size:12px;color:#c3cbda}input{padding:11px;background:#222b3a;border:1px solid #3a4860;border-radius:7px;color:#fff;font:inherit}.hint{font-size:11px;color:#8995aa}.btn{background:#8365ff;color:#fff;padding:11px 15px;border:0;border-radius:7px;font-weight:700;cursor:pointer}.error{color:#ff9aaa}.warn{border-left:3px solid #d2a64a;padding-left:10px}</style></head><body><main class="box"><h1>Первый запуск оверлея</h1><p>Эти данные сохраняются внутри подключённого тома <code>data</code>. Client Secret шифруется ключом контейнера и никогда не отправляется в браузер после сохранения.</p><p class="warn">Открой эту страницу только через закрытый адрес панели. После сохранения мастер отключится.</p>${error}<form method="post" action="/setup"><label>Логин владельца Twitch-канала<input name="broadcasterLogin" required pattern="[A-Za-z0-9_]{4,25}" autocomplete="username" placeholder="ch4rov"></label><label>Twitch Client ID<input name="twitchClientId" required autocomplete="off"></label><label>Twitch Client Secret<input name="twitchClientSecret" type="password" required autocomplete="new-password"></label><label>Временный пароль панели <span class="hint">Необязательно; от 12 символов. Позже можно убрать в настройках владельца.</span><input name="temporaryPassword" type="password" minlength="12" autocomplete="new-password"></label><button class="btn" type="submit">Сохранить и продолжить</button></form></main></body></html>`;
}

module.exports = buildRouter;
