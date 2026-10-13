const WebSocket = require('ws');
const auth = require('./auth');
const store = require('./store');
const twitch = require('./twitch');

const EVENTSUB_URL = 'wss://eventsub.wss.twitch.tv/ws';
const RECONNECT_MS = 15_000;
const MAX_RECENT_MESSAGES = 120;

// Keeps the OAuth token on the server and relays only public chat events to
// the overlay. This makes the Twitch chat layer styleable without exposing a
// broadcaster token to Browser Source, moderators or viewers.
class TwitchChatBridge {
  constructor(io) {
    this.io = io;
    this.ws = null;
    this.retryTimer = null;
    this.stopped = false;
    this.reconnectUrl = null;
    this.messages = [];
    this.status = { connected: false, subscribed: false, error: null, updatedAt: null };
  }

  state() {
    const token = store.getBroadcasterToken();
    const scopes = Array.isArray(token?.scopes) ? token.scopes : [];
    return {
      ...this.status,
      configured: Boolean(token),
      scopeGranted: scopes.includes('user:read:chat'),
      messageCount: this.messages.length
    };
  }

  recentMessages(channel) {
    const wanted = String(channel || '').trim().toLowerCase();
    return this.messages.filter(message => !wanted || message.channel === wanted).slice(-50);
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  restart() {
    this.closeSocket();
    this.status = { connected: false, subscribed: false, error: null, updatedAt: Date.now() };
    this.emitStatus();
    this.start();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.closeSocket();
  }

  closeSocket() {
    if (!this.ws) return;
    const socket = this.ws;
    this.ws = null;
    socket.removeAllListeners();
    try { socket.close(); } catch {}
  }

  emitStatus() {
    this.io.emit('twitch-chat:status', this.state());
  }

  scheduleReconnect(error) {
    if (this.stopped) return;
    this.status.connected = false;
    this.status.subscribed = false;
    this.status.error = error ? String(error.message || error) : this.status.error;
    this.status.updatedAt = Date.now();
    this.emitStatus();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), RECONNECT_MS);
  }

  connect() {
    if (this.stopped || this.ws) return;
    const token = store.getBroadcasterToken();
    if (!token) {
      this.status = { connected: false, subscribed: false, error: 'Подключи аккаунт владельца Twitch для прозрачного чата.', updatedAt: Date.now() };
      this.emitStatus();
      return;
    }
    const scopes = Array.isArray(token.scopes) ? token.scopes : [];
    if (!scopes.includes('user:read:chat')) {
      this.status = { connected: false, subscribed: false, error: 'Нужно заново подключить Twitch-владельца и выдать user:read:chat.', updatedAt: Date.now() };
      this.emitStatus();
      return;
    }

    const url = this.reconnectUrl || EVENTSUB_URL;
    this.reconnectUrl = null;
    const socket = this.ws = new WebSocket(url);
    socket.on('open', () => {
      if (this.ws !== socket) return;
      this.status = { connected: true, subscribed: false, error: null, updatedAt: Date.now() };
      this.emitStatus();
    });
    socket.on('message', raw => this.handleMessage(socket, raw));
    socket.on('error', error => {
      if (this.ws === socket) console.error('[twitch-chat] EventSub socket error:', error.message);
    });
    socket.on('close', () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.scheduleReconnect();
    });
  }

  async handleMessage(socket, raw) {
    let packet;
    try { packet = JSON.parse(raw.toString()); } catch { return; }
    const type = packet?.metadata?.message_type;
    if (type === 'session_welcome') {
      const sessionId = packet?.payload?.session?.id;
      if (!sessionId) return this.scheduleReconnect(new Error('Twitch EventSub did not return a session id'));
      try {
        const token = await auth.getValidBroadcasterToken();
        const broadcaster = store.getBroadcasterToken();
        if (!token || !broadcaster?.broadcaster_id) throw new Error('Токен владельца Twitch недоступен');
        await twitch.createEventSubSubscription(token, 'channel.chat.message', '1', {
          broadcaster_user_id: broadcaster.broadcaster_id,
          user_id: broadcaster.broadcaster_id
        }, sessionId);
        if (this.ws !== socket) return;
        this.status.subscribed = true;
        this.status.error = null;
        this.status.updatedAt = Date.now();
        this.emitStatus();
      } catch (error) {
        console.error('[twitch-chat] EventSub subscription failed:', error.message);
        this.status.subscribed = false;
        this.status.error = 'Не удалось подписаться на Twitch-чат. Переподключи владельца и проверь user:read:chat.';
        this.status.updatedAt = Date.now();
        this.emitStatus();
      }
      return;
    }
    if (type === 'session_reconnect') {
      const reconnectUrl = packet?.payload?.session?.reconnect_url;
      if (reconnectUrl) this.reconnectUrl = reconnectUrl;
      this.closeSocket();
      this.connect();
      return;
    }
    if (type !== 'notification' || packet?.metadata?.subscription_type !== 'channel.chat.message') return;
    const message = normalizeMessage(packet?.payload?.event);
    if (!message) return;
    this.messages.push(message);
    if (this.messages.length > MAX_RECENT_MESSAGES) this.messages.splice(0, this.messages.length - MAX_RECENT_MESSAGES);
    this.io.emit('twitch-chat:message', message);
  }
}

function normalizeMessage(event) {
  if (!event?.message_id || !event?.broadcaster_user_login) return null;
  const fragments = Array.isArray(event.message?.fragments) ? event.message.fragments.map(fragment => ({
    type: fragment.type || 'text',
    text: String(fragment.text || ''),
    emoteId: fragment.emote?.id || null
  })) : [];
  return {
    id: String(event.message_id),
    channel: String(event.broadcaster_user_login).toLowerCase(),
    login: String(event.chatter_user_login || '').toLowerCase(),
    name: String(event.chatter_user_name || event.chatter_user_login || 'Twitch'),
    color: String(event.color || '#d8dce8'),
    text: String(event.message?.text || ''),
    fragments,
    badges: Array.isArray(event.badges) ? event.badges.map(badge => String(badge.set_id || '')).filter(Boolean) : [],
    createdAt: Date.now()
  };
}

module.exports = TwitchChatBridge;
