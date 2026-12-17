'use strict';

// v2: ct = v2.<32-byte salt>.<ciphertext + 16-byte tag>, all fields base64url.
// Public keys are ordered by sender, not by the viewer. Never retry a failed v2
// message with the legacy algorithm.
function createChatCipher() {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encode = bytes => b64e(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function decode(text) {
    const bytes = b64d(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
    if (encode(bytes) !== text) throw new Error('invalid_chat');
    return bytes;
  }
  const peers = new WeakMap();
  async function sharedSecret(priv, peer) {
    let keys = peers.get(priv);
    if (!keys) peers.set(priv, keys = new Map());
    if (keys.has(peer)) return keys.get(peer);
    const raw = decode(peer);
    if (raw.length !== 65 || raw[0] !== 4) throw new Error('invalid_chat');
    const other = await crypto.subtle.importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, priv, 256));
    try {
      const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
      keys.set(peer, base);
      return base;
    } finally { bits.fill(0); }
  }
  async function parameters(me, thread, msg, mine, salt) {
    const own = mine ? msg.spub : msg.rpub;
    const peer = mine ? msg.rpub : msg.spub;
    const priv = own === me.pub ? me.priv : me.keys?.get(own);
    const iv = decode(msg.iv);
    if (!priv || own === peer || iv.length !== 12 || (salt && salt.length !== 32)) throw new Error('invalid_chat');
    const context = encoder.encode(JSON.stringify(['sakura-chat-v2', String(thread), msg.spub, msg.rpub, msg.iv]));
    const key = await crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256',
      salt: salt || encoder.encode('sakura-trade-thread:' + thread),
      info: salt ? context : encoder.encode('message'),
    }, await sharedSecret(priv, peer), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const additionalData = salt ? context : encoder.encode('thread:' + thread);
    return { key, algorithm: { name: 'AES-GCM', iv, additionalData, tagLength: 128 } };
  }

  async function sealThread(me, peerPub, thread, text) {
    const bytes = encoder.encode(text);
    if (!bytes.length || bytes.length > 5886) throw new Error('chat_too_long');
    // Authenticated byte count preserves even a trailing NUL. Hide exact length in 128-byte buckets.
    const padded = new Uint8Array(Math.ceil((bytes.length + 2) / 128) * 128);
    new DataView(padded.buffer).setUint16(0, bytes.length);
    padded.set(bytes, 2);
    const msg = { spub: me.pub, rpub: peerPub, iv: encode(crypto.getRandomValues(new Uint8Array(12))) };
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const { key, algorithm } = await parameters(me, thread, msg, true, salt);
    const ct = await crypto.subtle.encrypt(algorithm, key, padded);
    return { ...msg, ct: 'v2.' + encode(salt) + '.' + encode(new Uint8Array(ct)) };
  }

  async function openThreadMessage(me, thread, msg) {
    try {
      const parts = msg.ct.split('.');
      const legacy = parts.length === 1;
      if (!legacy && (parts.length !== 3 || parts[0] !== 'v2')) return null;
      const ct = decode(legacy ? parts[0] : parts[2]);
      if (ct.length < 16 || (!legacy && (ct.length < 144 || (ct.length - 16) % 128))) return null;
      const { key, algorithm } = await parameters(me, thread, msg, msg.mine, legacy ? null : decode(parts[1]));
      const plain = await crypto.subtle.decrypt(algorithm, key, ct);
      if (legacy) {
        const text = decoder.decode(plain);
        return text.startsWith('\u2064') ? text.slice(1).replace(/\0+$/, '') : text;
      }
      const length = new DataView(plain).getUint16(0);
      return length && length <= plain.byteLength - 2 ? decoder.decode(new Uint8Array(plain, 2, length)) : null;
    } catch { return null; }
  }
  return { sealThread, openThreadMessage };
}

// Bind encrypted drafts to the account and thread. Superseded writes must not
// resurrect a draft after a successful send or deletion.
const pendingDraftWrites = new Map();
function encryptedChatDraft(uid, thread) {
  const legacy = 'pv_thread_draft_' + thread;
  const name = 'pv_chat_draft_v2_' + uid + '_' + thread;
  const additionalData = new TextEncoder().encode(name);
  function clear() {
    pendingDraftWrites.delete(name);
    try { localStorage.removeItem(name); localStorage.removeItem(legacy); } catch {}
  }
  async function save(key, text) {
    if (!text) return clear();
    const ticket = {};
    pendingDraftWrites.set(name, ticket);
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, new TextEncoder().encode(text));
      if (pendingDraftWrites.get(name) !== ticket) return;
      localStorage.setItem(name, chatB64u(iv) + '.' + chatB64u(new Uint8Array(ct)));
      localStorage.removeItem(legacy);
    } catch { /* Never fall back to plaintext. */ }
    finally { if (pendingDraftWrites.get(name) === ticket) pendingDraftWrites.delete(name); }
  }
  async function read(key) {
    try {
      const raw = localStorage.getItem(name);
      if (!raw) {
        const old = localStorage.getItem(legacy) || '';
        if (old) await save(key, old);
        return old;
      }
      const [iv, ct] = raw.split('.');
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: chatBytes(iv), additionalData }, key, chatBytes(ct));
      return new TextDecoder().decode(plain);
    } catch { return ''; }
  }
  return { read, save, clear };
}
