const crypto = require('crypto');
const WebSocket = require('ws');

function obsAuthentication(password, salt, challenge) {
  const secret = crypto.createHash('sha256').update(password + salt).digest('base64');
  return crypto.createHash('sha256').update(secret + challenge).digest('base64');
}

// OBS WebSocket sends control messages, not a continuous preview stream. This
// small bridge periodically requests a low-resolution JPEG and holds only the
// latest frame in memory. It is deliberately server-side so the OBS password
// is never exposed to the moderator panel.
class ObsPreview {
  constructor(options = {}) {
    this.url = options.url || '';
    this.password = options.password || '';
    this.source = options.source || '';
    this.width = options.width || 640;
    this.height = options.height || 360;
    this.intervalMs = options.intervalMs || 1500;
    this.socket = null;
    this.connected = false;
    this.streamActive = false;
    this.twitchLive = false;
    this.inFlight = false;
    this.streamStatusInFlight = false;
    this.timer = null;
    this.retryTimer = null;
    this.latest = null;
    this.updatedAt = null;
    this.error = this.enabled() ? 'Подключение к OBS…' : null;
  }

  enabled() { return Boolean(this.url && this.source); }

  // The latest JPEG is valid only while OBS is actually outputting or the
  // configured Twitch channel is live. This prevents a stopped studio from
  // looking live merely because OBS still serves its last screenshot.
  previewAllowed() { return Boolean(this.enabled() && (this.streamActive || this.twitchLive)); }

  setTwitchLive(live) {
    const next = Boolean(live);
    if (this.twitchLive === next) return;
    this.twitchLive = next;
    if (!this.previewAllowed()) {
      this.latest = null;
      this.updatedAt = null;
    } else {
      this.capture();
    }
  }

  state() {
    return {
      enabled: this.enabled(),
      connected: this.connected,
      streamActive: this.streamActive,
      twitchLive: this.twitchLive,
      previewAllowed: this.previewAllowed(),
      imageData: this.previewAllowed() ? this.latest : null,
      updatedAt: this.previewAllowed() ? this.updatedAt : null,
      error: this.error
    };
  }

  start() {
    if (!this.enabled()) return;
    this.connect();
  }

  // Owner settings can change while the container keeps running. Recreate the
  // single outbound WebSocket instead of asking a moderator to edit Docker
  // variables or restart the stack.
  configure(options = {}) {
    const next = {
      url: options.url || '', password: options.password || '', source: options.source || '',
      width: options.width || 640, height: options.height || 360, intervalMs: options.intervalMs || 1500
    };
    const changed = Object.entries(next).some(([key, value]) => this[key] !== value);
    if (!changed) return this.state();
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
    const oldSocket = this.socket;
    this.socket = null;
    if (oldSocket) {
      oldSocket.removeAllListeners();
      try { oldSocket.close(); } catch {}
    }
    Object.assign(this, next, { connected: false, streamActive: false, inFlight: false, streamStatusInFlight: false, latest: null, updatedAt: null });
    this.error = this.enabled() ? 'Подключение к OBS…' : null;
    if (this.enabled()) this.connect();
    return this.state();
  }

  connect() {
    if (!this.enabled() || this.socket) return;
    try {
      const socket = new WebSocket(this.url, { handshakeTimeout: 8_000 });
      this.socket = socket;
      socket.on('message', data => this.handleMessage(data.toString()));
      socket.on('error', error => {
        // Never surface a stale frame as a live program monitor after OBS has
        // gone away. The admin UI can then clearly render its offline state.
        this.connected = false;
        this.streamActive = false;
        this.latest = null;
        this.updatedAt = null;
        this.error = `OBS: ${error.message}`;
      });
      socket.on('close', () => this.disconnect());
    } catch (error) {
      this.error = `OBS: ${error.message}`;
      this.scheduleReconnect();
    }
  }

  disconnect() {
    this.connected = false;
    this.streamActive = false;
    this.inFlight = false;
    this.streamStatusInFlight = false;
    this.latest = null;
    this.updatedAt = null;
    this.socket = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (!this.enabled() || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, 5_000);
  }

  handleMessage(raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.op === 0) {
      const identify = { rpcVersion: 1 };
      const auth = message.d?.authentication;
      if (auth) {
        if (!this.password) {
          this.error = 'OBS требует пароль WebSocket';
          this.socket?.close();
          return;
        }
        identify.authentication = obsAuthentication(this.password, auth.salt, auth.challenge);
      }
      this.socket?.send(JSON.stringify({ op: 1, d: identify }));
      return;
    }
    if (message.op === 2) {
      this.connected = true;
      this.error = null;
      this.tick();
      this.timer = setInterval(() => this.tick(), this.intervalMs);
      return;
    }
    if (message.op === 7) {
      const type = message.d?.requestType;
      if (type === 'GetStreamStatus') {
        this.streamStatusInFlight = false;
        if (!message.d?.requestStatus?.result) {
          this.streamActive = false;
          if (!this.previewAllowed()) { this.latest = null; this.updatedAt = null; }
          return;
        }
        this.streamActive = Boolean(message.d.responseData?.outputActive);
        if (!this.previewAllowed()) { this.latest = null; this.updatedAt = null; }
        else this.capture();
        return;
      }
      if (type !== 'GetSourceScreenshot') return;
      this.inFlight = false;
      if (!message.d?.requestStatus?.result) {
        this.latest = null;
        this.updatedAt = null;
        this.error = 'OBS: не удалось получить кадр сцены';
        return;
      }
      const imageData = message.d.responseData?.imageData;
      if (typeof imageData === 'string' && imageData.startsWith('data:image/')) {
        this.latest = imageData;
        this.updatedAt = Date.now();
        this.error = null;
      }
    }
  }

  tick() {
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return;
    if (!this.streamStatusInFlight) {
      this.streamStatusInFlight = true;
      this.socket.send(JSON.stringify({
        op: 6,
        d: { requestType: 'GetStreamStatus', requestId: crypto.randomUUID(), requestData: {} }
      }));
      setTimeout(() => { this.streamStatusInFlight = false; }, Math.max(5_000, this.intervalMs * 3));
    }
    if (this.previewAllowed()) this.capture();
  }

  capture() {
    if (!this.previewAllowed() || !this.connected || !this.socket || this.inFlight || this.socket.readyState !== WebSocket.OPEN) return;
    this.inFlight = true;
    this.socket.send(JSON.stringify({
      op: 6,
      d: {
        requestType: 'GetSourceScreenshot',
        requestId: crypto.randomUUID(),
        requestData: {
          sourceName: this.source,
          imageFormat: 'jpg',
          imageWidth: this.width,
          imageHeight: this.height,
          imageCompressionQuality: 60
        }
      }
    }));
    setTimeout(() => { this.inFlight = false; }, Math.max(5_000, this.intervalMs * 3));
  }
}

module.exports = ObsPreview;
