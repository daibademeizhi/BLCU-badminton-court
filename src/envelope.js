'use strict';
/**
 * 请求加密信封（2026-12-19 版）—— 复刻平台前端 index.b7921fde.js 的 buildEncryptedPayload（模块 8fbf / 84ad）
 *
 *   公钥：POST /phone/login/getCryptoPublicKey，返回 resultData.{publicKey, encryptionEnabled, encryptionMode}
 *   每次请求：随机生成 16 位 [A-Za-z0-9] 会话密钥 key
 *     item         = AES-128-CBC(JSON.stringify(payload), key, iv=key, PKCS7) → 大写 HEX
 *     cryptoAesKey = RSA_PKCS1_v1_5(publicKey, key) → Base64
 *   请求体 = { item, cryptoAesKey }
 *
 * 旧版（固定 key 0102030405060708 的 { item } 裸信封）服务端已不再接受（返回「解密失败」）。
 * 如果公钥接口暂时不可用，会退回旧版 wrap()，保证兼容。
 */

const https = require('https');
const crypto = require('crypto');
const { wrap } = require('./crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const KEY_TTL_MS = 30 * 60 * 1000;
const cache = new Map(); // origin -> { publicKey, at }

function randomKey() {
  const bytes = crypto.randomBytes(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}

function encryptWithKey(plain, key) {
  const k = Buffer.from(key, 'utf8');
  const c = crypto.createCipheriv('aes-128-cbc', k, k);
  return Buffer.concat([c.update(Buffer.from(plain, 'utf8')), c.final()]).toString('hex').toUpperCase();
}

function rsaEncryptKey(key, publicKey) {
  return crypto
    .publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(key, 'utf8'))
    .toString('base64');
}

function fetchPublicKey(baseUrl, prefix, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(baseUrl); } catch (e) { return resolve(null); }
    const body = '{}';
    const path = prefix.replace(/\/+$/, '') + '/phone/login/getCryptoPublicKey';
    const req = https.request({
      host: u.hostname,
      port: u.port || 443,
      path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs || 8000,
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          const rd = (j && j.resultData) || {};
          resolve(rd.encryptionEnabled && rd.publicKey ? rd.publicKey : null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body);
    req.end();
  });
}

async function getPublicKey(baseUrl, prefix, timeoutMs, force) {
  const origin = String(baseUrl || 'https://tygyypt.blcu.edu.cn').replace(/\/+$/, '');
  const hit = cache.get(origin);
  if (!force && hit && Date.now() - hit.at < KEY_TTL_MS) return hit.publicKey;
  const pk = await fetchPublicKey(origin, prefix || '/service/appointment/appointment', timeoutMs);
  if (pk) cache.set(origin, { publicKey: pk, at: Date.now() });
  return pk || (hit ? hit.publicKey : null);
}

/**
 * 生成新信封。拿不到公钥时退回旧版 wrap()。
 * @param {*} payload
 * @param {{baseUrl?:string, prefix?:string, timeoutMs?:number, forceKey?:boolean}} [opts]
 */
async function wrapEnvelope(payload, opts) {
  const o = opts || {};
  const pk = await getPublicKey(o.baseUrl, o.prefix, o.timeoutMs, o.forceKey);
  if (!pk) return wrap(payload);
  const key = randomKey();
  return {
    item: encryptWithKey(JSON.stringify(payload), key),
    cryptoAesKey: rsaEncryptKey(key, pk),
  };
}

function clearCache() { cache.clear(); }

module.exports = { wrapEnvelope, getPublicKey, clearCache, randomKey, encryptWithKey, rsaEncryptKey };
