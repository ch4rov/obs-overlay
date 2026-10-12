// Secrets that must survive a container restart but are not supplied through
// Docker environment variables live in the mounted data directory.  This
// lets a brand-new stack open the setup wizard without shipping a default
// SESSION_SECRET in a repository or compose file.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RUNTIME_FILE = path.join(DATA_DIR, 'runtime.json');

function runtimeState() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    if (fs.existsSync(RUNTIME_FILE)) {
      const value = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
      if (typeof value.sessionSecret === 'string' && value.sessionSecret.length >= 32) return value;
    }
  } catch (error) {
    console.warn('[runtime] cannot read runtime.json; rotating local session secret:', error.message);
  }
  const value = { sessionSecret: crypto.randomBytes(48).toString('base64url') };
  fs.writeFileSync(RUNTIME_FILE, JSON.stringify(value, null, 2), { mode: 0o600 });
  console.warn('[runtime] generated a persistent SESSION_SECRET in data/runtime.json');
  return value;
}

function sessionSecret() {
  return process.env.SESSION_SECRET || runtimeState().sessionSecret;
}

function encryptionKey() {
  return crypto.createHash('sha256').update(sessionSecret()).digest();
}

function encrypt(value) {
  if (!value) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}

function decrypt(value) {
  if (!value) return '';
  try {
    const [ivPart, tagPart, bodyPart] = String(value).split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivPart, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(bodyPart, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

module.exports = { sessionSecret, encrypt, decrypt };
