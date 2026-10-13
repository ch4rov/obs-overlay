const WebSocket = require('ws');
const store = require('./store');
const donationAlerts = require('./donationalerts');

const CENTRIFUGO_URL = 'wss://centrifugo.donationalerts.com/connection/websocket';
const RECONNECT_MS = 15_000;

// Relays live donation events from DonationAlerts' documented Centrifugo
// stream to every overlay. The state is intentionally compact and contains
// neither OAuth secrets nor socket tokens.
class DonationAlertsBridge {
  constructor(io) {
    this.io = io;
    this.ws = null;
    this.retryTimer = null;
    this.stopped = false;
    this.status = { connected: false, subscribed: false, error: null, updatedAt: null };
  }

  state() {
    const credentials = store.getDonationAlertsCredentials();
    return {
      ...this.status,
      configured: Boolean(credentials.clientId && credentials.clientSecret),
      connectedAccount: Boolean(store.getDonationAlertsToken())
    };
  }

  emitStatus() { this.io.emit('donationalerts:status', this.state()); }

  start() { this.stopped = false; this.connect(); }

  restart() {
    this.stop();
    this.status = { connected: false, subscribed: false, error: null, updatedAt: Date.now() };
    this.start();
    this.emitStatus();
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

  scheduleReconnect(error) {
    if (this.stopped) return;
    // A failed subscription can happen while the websocket itself is still
    // open. Close that stale socket before scheduling, otherwise connect()
    // would see it and never make the retry.
    this.closeSocket();
    this.status.connected = false;
    this.status.subscribed = false;
    this.status.error = error ? String(error.message || error) : this.status.error;
    this.status.updatedAt = Date.now();
    this.emitStatus();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), RECONNECT_MS);
  }

  async connect() {
    if (this.stopped || this.ws) return;
    let accessToken;
    try {
      accessToken = await donationAlerts.getValidAccessToken();
      if (!accessToken) throw new Error('Подключи аккаунт DonationAlerts в настройках владельца.');
      const user = await donationAlerts.getCurrentUser(accessToken);
      const socket = this.ws = new WebSocket(CENTRIFUGO_URL);
      socket._da = { accessToken, user, client: null, subscribed: false };
      socket.on('open', () => {
        if (this.ws !== socket) return;
        this.status = { connected: true, subscribed: false, error: null, updatedAt: Date.now() };
        this.emitStatus();
        // DonationAlerts documents the legacy Centrifugo command format.
        socket.send(JSON.stringify({ params: { token: user.socket_connection_token }, id: 1 }));
      });
      socket.on('message', raw => this.handleMessage(socket, raw));
      socket.on('error', error => {
        if (this.ws === socket) console.error('[donationalerts] socket error:', error.message);
      });
      socket.on('close', () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.scheduleReconnect();
      });
    } catch (error) {
      this.scheduleReconnect(error);
    }
  }

  async handleMessage(socket, raw) {
    let packet;
    try { packet = JSON.parse(raw.toString()); } catch { return; }
    if (this.ws !== socket) return;

    if (packet.id === 1 && packet.result?.client && !socket._da.client) {
      socket._da.client = packet.result.client;
      try {
        const channel = `$alerts:donation_${socket._da.user.id}`;
        const tokens = await donationAlerts.subscribeToChannels(socket._da.accessToken, [channel], socket._da.client);
        const match = tokens.find(item => item?.channel === channel) || tokens[0];
        if (!match?.token) throw new Error('DonationAlerts не вернул токен подписки на донаты.');
        if (this.ws !== socket) return;
        socket.send(JSON.stringify({ params: { channel, token: match.token }, method: 1, id: 2 }));
      } catch (error) {
        this.scheduleReconnect(error);
      }
      return;
    }

    if (packet.id === 2 && (packet.result || packet.error === undefined)) {
      socket._da.subscribed = true;
      this.status.subscribed = true;
      this.status.error = null;
      this.status.updatedAt = Date.now();
      this.emitStatus();
    }

    const donation = normalizeDonation(packet);
    if (!donation) return;
    this.io.emit('donationalerts:donation', donation);
  }
}

function normalizeDonation(packet) {
  const candidates = [
    packet?.params?.data?.data,
    packet?.params?.data,
    packet?.result?.data?.data,
    packet?.result?.data,
    packet?.publication?.data?.data,
    packet?.publication?.data
  ];
  const raw = candidates.find(item => item && typeof item === 'object' && (item.username || item.amount !== undefined || item.currency));
  if (!raw) return null;
  const amount = Number(raw.amount);
  return {
    id: String(raw.id || raw.donation_id || `${raw.username || 'donation'}-${Date.now()}`),
    username: String(raw.username || raw.name || 'Аноним'),
    message: String(raw.message || ''),
    amount: Number.isFinite(amount) ? amount : String(raw.amount || ''),
    currency: String(raw.currency || ''),
    messageType: String(raw.message_type || ''),
    createdAt: Date.now()
  };
}

module.exports = DonationAlertsBridge;
