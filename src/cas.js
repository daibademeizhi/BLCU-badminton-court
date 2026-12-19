'use strict';
/**
 * CAS 统一身份认证自动登录（2026-12-19 平台改版后新增）
 *
 * 背景：2026-12-19 起平台封了两条免密路径 ——
 *   ① 请求体改成 {item, cryptoAesKey} 加密信封（见 envelope.js）；
 *   ② POST /phone/login/idSerialLogin 不再接受「只填学号」，必须带有效 token 或 CAS 的 loginTicket。
 * 于是 token 一旦过期（比如断电路由器重启、或超过 ~40 分钟没续期），脚本就没法自己「换发」了。
 * 唯一不依赖微信的恢复路径，就是走一遍学校 CAS 统一身份认证：
 *
 *   1. GET  登录页  → 拿 execution（一次性流水号）和 pwdEncryptSalt（密码加密盐）
 *   2. GET  toSliderCaptcha.htl → openSliderCaptcha.htl → 拿滑块大图(JPEG) + 小图(PNG，透明度=拼图块轮廓)
 *   3. 本地解题：把拼图块的不透明轮廓对齐大图上的白色描边，得出应拖动的距离
 *   4. POST verifySliderCaptcha.htl  {sign: encryptPassword(JSON.stringify({canvasLength,moveLength,tracks}), 小图最后 16 字节)}
 *      —— 需要「人类速度」：拖动轨迹要分多步、总耗时 ≥ 3.5 秒
 *   5. POST 登录页表单（password = encryptPassword(明文密码, salt)，AES-128-CBC，随机 64 字符前缀）
 *   6. 跟随 302 → /commonCasLogging → /#/pages/wxlogin/caslogging?idserial=..&loginTicket=..
 *   7. POST /phone/login/idSerialLogin {idserial, token:'', loginTicket, pageType:''}
 *      —— 用 loginTicket 换平台 token（这次带的是加密信封，走 ApiClient）
 *
 * 依赖：jpeg-js（解大图）+ pngjs（读小图 alpha）。两个都是纯 JS、无原生依赖，可直接拷进软路由 node_modules。
 * 密码只从 config.yaml 的 auth.casPassword 读取，不写日志、不外发。本文件只做「登录换 token」，
 * 「何时该调用、写回 config.yaml」由 login.js 的 ensureToken 负责。
 */
const https = require('https');
const crypto = require('crypto');
const qs = require('querystring');

const CAS_HOST = 'authserver.blcu.edu.cn';
const CAS_BASE = 'https://' + CAS_HOST + '/authserver';
const PLATFORM_BASE = 'https://tygyypt.blcu.edu.cn';
const CAS_SERVICE = PLATFORM_BASE + '/commonCasLogging';
const CAS_LOGIN = CAS_BASE + '/login?service=' + encodeURIComponent(CAS_SERVICE);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const AES_CHARS = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randFrom(chars, n) {
  let s = '';
  for (let i = 0; i < n; i++) s += chars[crypto.randomInt(0, chars.length)];
  return s;
}

/** CAS 登录页的密码加密：AES-128-CBC，key=盐（16 字符），iv=随机 16 字符，明文=随机 64 字符+密码，输出 base64 */
function encryptPassword(pw, salt) {
  const iv = randFrom(AES_CHARS, 16);
  const plain = randFrom(AES_CHARS, 64) + pw;
  const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(String(salt).trim(), 'utf8'), Buffer.from(iv, 'utf8'));
  return Buffer.concat([c.update(plain, 'utf8'), c.final()]).toString('base64');
}

/** 带 host|name 键的 cookie jar（CAS 与平台两个域） */
class CookieJar {
  constructor() { this.map = new Map(); }
  header(host) {
    return [...this.map].filter(([k]) => k.startsWith(host + '|')).map(([k, v]) => k.split('|')[1] + '=' + v).join('; ');
  }
  save(res, host) {
    for (const c of (res.headers['set-cookie'] || [])) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      if (i <= 0) continue;
      const k = host + '|' + kv.slice(0, i), v = kv.slice(i + 1);
      if (/expires=Thu, 01 Jan 1970|Max-Age=0/i.test(c)) this.map.delete(k); else this.map.set(k, v);
    }
  }
}

function makeReq(jar, timeoutMs) {
  return function req(method, url, body, extra) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const host = u.hostname;
      const headers = {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      };
      const ck = jar.header(host);
      if (ck) headers['Cookie'] = ck;
      Object.assign(headers, extra || {});
      if (body != null) headers['Content-Length'] = Buffer.byteLength(body);
      const r = https.request({ host, port: 443, path: u.pathname + u.search, method, headers, timeout: timeoutMs || 30000 }, (res) => {
        jar.save(res, host);
        const ch = [];
        res.on('data', (c) => ch.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch).toString('utf8'), url }));
      });
      r.on('error', reject);
      r.on('timeout', () => r.destroy(new Error('CAS 请求超时')));
      if (body != null) r.write(body);
      r.end();
    });
  };
}

/**
 * 滑块解题：small 的不透明轮廓（alpha>128 的边界像素）对齐 big 上的白色描边（RGB 均 ≥200）。
 * 打分 = 轮廓点落在白描边 ±1px 内的数量 − 0.5 × 偏离 3px 的白像素数（压掉大图上其他白色区域的假阳性）。
 * @returns {{W:number,bestX:number,hits:number,score:number,top:string[]}}
 */
function solveSlider(smallB64, bigB64) {
  let PNG, jpeg;
  try {
    PNG = require('pngjs').PNG;
    jpeg = require('jpeg-js');
  } catch (e) {
    throw new Error('CAS 滑块解题缺少依赖 jpeg-js / pngjs（请 npm install jpeg-js pngjs，或把 node_modules 里的这两个目录拷过去）');
  }
  let sbuf = Buffer.from(smallB64, 'base64');
  // 小图 PNG 末尾被平台拼了 16 字节密钥（verify 的 sign 加密要用），直接交给 pngjs 会报 unrecognised content at end of stream
  const iendSig = Buffer.from([0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);
  const ii = sbuf.lastIndexOf(iendSig);
  if (ii >= 0) sbuf = sbuf.slice(0, ii + 8);
  const small = PNG.sync.read(sbuf);
  const big = jpeg.decode(Buffer.from(bigB64, 'base64'), { useTArray: true, formatAsRGBA: true });
  const sw = small.width, sh = small.height, W = big.width, H = big.height;
  const mask = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    if (small.data[(y * sw + x) * 4 + 3] > 128) mask[y * sw + x] = 1;
  }
  const bd = [];
  for (let y = 1; y < sh - 1; y++) for (let x = 1; x < sw - 1; x++) {
    if (!mask[y * sw + x]) continue;
    if (!mask[y * sw + x - 1] || !mask[y * sw + x + 1] || !mask[(y - 1) * sw + x] || !mask[(y + 1) * sw + x]) bd.push([x, y]);
  }
  const white = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (Math.min(big.data[i], big.data[i + 1], big.data[i + 2]) >= 200) white[y * W + x] = 1;
  }
  const res = [];
  for (let X = 60; X <= W - sw - 2; X++) {
    let hits = 0, outer = 0;
    for (const [bx, by] of bd) {
      let hit = 0;
      for (let dy = -1; dy <= 1 && !hit; dy++) for (let dx = -1; dx <= 1 && !hit; dx++) {
        const xx = X + bx + dx, yy = by + dy;
        if (xx >= 0 && xx < W && yy >= 0 && yy < H && white[yy * W + xx]) hit = 1;
      }
      hits += hit;
      let o = 0;
      for (const [dx, dy] of [[3, 0], [-3, 0], [0, 3], [0, -3]]) {
        const xx = X + bx + dx, yy = by + dy;
        if (xx >= 0 && xx < W && yy >= 0 && yy < H && white[yy * W + xx]) o++;
      }
      outer += o;
    }
    res.push({ X, hits, outer, score: hits - 0.5 * outer });
  }
  res.sort((a, b) => b.score - a.score);
  const best = res[0];
  return { W, H, sw, sh, bd: bd.length, bestX: best.X, hits: best.hits, score: best.score, top: res.slice(0, 3).map((r) => r.X + ':' + Math.round(r.score)) };
}

/** 原图 X 坐标 → 滑块在 280px 宽容器里要拖动的距离 */
function cssMoveFor(X, W) { return Math.round(X * 280 / W * 10) / 10; }

/** 人类拖动轨迹：多步、步长 3–10px、间隔 28–58ms，末点停 30ms 后补一个终点帧 */
function makeTracks(w) {
  const tracks = [{ a: 0, b: 0, c: 0 }];
  let t = 0, x = 0, y = 0;
  const wInt = Math.floor(w);
  while (x < wInt) {
    t += 28 + Math.floor(Math.random() * 30);
    x = Math.min(wInt, x + 3 + Math.floor(Math.random() * 8));
    y = Math.round(y + (Math.random() - 0.5) * 3);
    tracks.push({ a: x, b: y, c: t });
  }
  tracks.push({ a: w, b: y, c: t + 30 });
  return tracks;
}

/** 从登录页 HTML 取出 input 的 value（属性顺序不固定也能取） */
function inputValue(html, id) {
  const re = new RegExp('<input[^>]*\\bid=["\']' + id + '["\'][^>]*>', 'i');
  const tag = (html.match(re) || [])[0];
  if (!tag) return '';
  const m = tag.match(/\bvalue=["']([^"']*)["']/i);
  return m ? m[1] : '';
}

function htmlErrorText(html) {
  const m = html.match(/id=["']showErrorTip["'][^>]*>([\s\S]{0,300}?)<\/span>/i);
  if (m) return m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const t = (html.match(/<title>([^<]*)<\/title>/i) || [])[1] || '';
  return t.trim();
}

/**
 * 走一遍 CAS 登录并换回平台 token。
 * @param {string} username 学号（auth.usercode）
 * @param {string} password CAS 密码（auth.casPassword）
 * @param {object} [opts] { log(level,msg), maxAttempts, delayMinMs, delayMaxMs, baseUrl, prefix, timeoutMs }
 * @returns {Promise<{token:string, usercode:string, name:string, type:any, attempts:number, secondsLeft:number|null}>}
 */
async function casLogin(username, password, opts = {}) {
  if (!username) throw new Error('CAS 登录需要学号（auth.usercode）');
  if (!password) throw new Error('CAS 登录需要密码（auth.casPassword）');
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const maxAttempts = opts.maxAttempts || 5;
  const delayMin = opts.delayMinMs != null ? opts.delayMinMs : 3500;
  const delayMax = opts.delayMaxMs != null ? opts.delayMaxMs : 5000;
  const jar = new CookieJar();
  const req = makeReq(jar, opts.timeoutMs || 30000);

  let ex = '', salt = '', ok = false, attempt = 0;
  for (; attempt < maxAttempts && !ok; attempt++) {
    const r1 = await req('GET', CAS_LOGIN);
    const html = r1.body;
    ex = inputValue(html, 'execution');
    salt = inputValue(html, 'pwdEncryptSalt');
    if (!ex || !salt) throw new Error(`CAS 登录页解析失败（execution=${!!ex} salt=${!!salt}，HTTP ${r1.status}，页面 ${html.length} 字节）`);
    await req('GET', CAS_BASE + '/common/toSliderCaptcha.htl', null, { 'Referer': CAS_LOGIN, 'X-Requested-With': 'XMLHttpRequest' });
    const ro = await req('GET', CAS_BASE + '/common/openSliderCaptcha.htl', null, { 'Referer': CAS_LOGIN, 'X-Requested-With': 'XMLHttpRequest' });
    let slider;
    try { slider = JSON.parse(ro.body); } catch (e) { log('warn', `CAS 滑块题不是 JSON（HTTP ${ro.status}），重试`); continue; }
    if (!slider || !slider.smallImage || !slider.bigImage) { log('warn', 'CAS 滑块题缺少图片，重试'); continue; }
    const sol = solveSlider(slider.smallImage, slider.bigImage);
    const w = cssMoveFor(sol.bestX, sol.W);
    log('info', `CAS 滑块第 ${attempt + 1} 次：X=${sol.bestX}（hits ${sol.hits}/${sol.bd}，top ${sol.top.join(' ')}）→ 拖动 ${w}px`);
    // 「人类耗时」：太快（<1s）服务端直接判机器人，实测 3.5–5 秒后提交才成功
    await sleep(delayMin + Math.floor(Math.random() * Math.max(1, delayMax - delayMin)));
    const tail = Buffer.from(slider.smallImage, 'base64').slice(-16).toString('latin1');
    const payload = JSON.stringify({ canvasLength: 280, moveLength: w, tracks: makeTracks(w) });
    const sign = encryptPassword(payload, tail);
    const rv = await req('POST', CAS_BASE + '/common/verifySliderCaptcha.htl', qs.stringify({ sign }), {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Referer': CAS_LOGIN, 'Origin': 'https://' + CAS_HOST, 'X-Requested-With': 'XMLHttpRequest',
    });
    let vj = null; try { vj = JSON.parse(rv.body); } catch (e) { /* ignore */ }
    ok = !!(vj && vj.errorCode === 1);
    if (!ok) log('warn', `CAS 滑块未通过（${rv.body.slice(0, 60)}），换一道题重试`);
  }
  if (!ok) throw new Error(`CAS 滑块验证连续 ${maxAttempts} 次未通过（可能是题库/页面改版，或网络太慢）`);

  // 提交账号密码
  const body = qs.stringify({
    lt: '', uuid: '', cllt: 'userNameLogin', dllt: 'generalLogin', execution: ex, _eventId: 'submit',
    username, password: encryptPassword(password, salt), captcha: '',
  });
  const r2 = await req('POST', CAS_LOGIN, body, { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': CAS_LOGIN, 'Origin': 'https://' + CAS_HOST });
  if (r2.status < 300 || r2.status >= 400) {
    const err = htmlErrorText(r2.body) || `HTTP ${r2.status}`;
    throw new Error(`CAS 登录被拒绝：${err}（请检查 config.yaml 里的 auth.casPassword 是否正确）`);
  }
  // 跟随重定向，从 Location 里抓 loginTicket / idserial
  let next = new URL(r2.headers.location || '', CAS_LOGIN).toString();
  let loginTicket = '', ticketIdserial = '';
  for (let i = 0; i < 12 && next; i++) {
    const rr = await req('GET', next, null, { 'Referer': CAS_LOGIN });
    const nl = rr.headers.location || '';
    const mt = nl.match(/[?&]loginTicket=([^&#]+)/);
    if (mt) loginTicket = decodeURIComponent(mt[1]);
    const mi = nl.match(/[?&]idserial=([^&#]+)/);
    if (mi) ticketIdserial = decodeURIComponent(mi[1]);
    if (rr.status >= 300 && rr.status < 400 && nl) { next = new URL(nl, next).toString(); continue; }
    next = null;
  }
  if (!loginTicket) throw new Error('CAS 登录成功但没拿到 loginTicket（回调地址可能改版）');

  // 用 loginTicket 换平台 token（加密信封）
  const { ApiClient } = require('./client');
  const client = new ApiClient({ baseUrl: opts.baseUrl || PLATFORM_BASE, prefix: opts.prefix, timeoutMs: opts.timeoutMs || 30000, minInterval: 200 });
  const jj = await client.callRaw('/phone/login/idSerialLogin', { idserial: ticketIdserial || username, token: '', loginTicket, pageType: '' }, { auth: false, retries: 0 });
  if (!jj || !jj.success || !jj.resultData || !jj.resultData.token) {
    throw new Error(`loginTicket 换 token 失败：${(jj && jj.message) || '无响应'}`);
  }
  const token = jj.resultData.token;
  let secondsLeft = null;
  try {
    const parts = token.split('.');
    if (parts.length >= 2) {
      const pl = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      if (pl && pl.exp) secondsLeft = Math.round(pl.exp - Date.now() / 1000);
    }
  } catch (e) { /* ignore */ }
  return {
    token,
    usercode: String(jj.resultData.code || username),
    name: jj.resultData.name || '',
    type: jj.resultData.type,
    attempts: attempt,
    secondsLeft,
  };
}

module.exports = { casLogin, solveSlider, cssMoveFor, makeTracks, encryptPassword, inputValue, CAS_LOGIN, CAS_BASE, CAS_SERVICE, PLATFORM_BASE };
