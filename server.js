const express = require('express');
const crypto = require('crypto');
const path = require('path');
const admin = require('firebase-admin');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

/* ------------------------------------------------------------------
   CORS — একই ডোমেইন থেকে সার্ভ হচ্ছে, তাই normally লাগবে না।
   ভবিষ্যতে frontend আলাদা ডোমেইনে রাখলে ALLOWED_ORIGINS দিন।
------------------------------------------------------------------ */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers',
      'Content-Type,X-API-Key,X-License-Key,Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* ------------------------------------------------------------------
   পুরনো লিংক backward compatibility:
   InfinityFree era এর /api.php/v1/go বা /api/v1/go লিংকেও কাজ করবে
------------------------------------------------------------------ */
app.use((req, res, next) => {
  req.url = req.url.replace(/^\/api(\.php)?/, '');
  if (req.url === '' || req.url.startsWith('?')) req.url = '/' + req.url;
  next();
});

/* ------------------------------------------------------------------
   Firebase Admin SDK — security rules bypass করে।
   Service account: Render env var FIREBASE_SERVICE_ACCOUNT (JSON string)
   বা GOOGLE_APPLICATION_CREDENTIALS (secret file path)
   বা প্রজেক্ট ফোল্ডারে serviceAccountKey.json
------------------------------------------------------------------ */
if (!admin.apps.length) {
  let credential;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    credential = admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT));
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    credential = admin.credential.applicationDefault();
  } else {
    try {
      credential = admin.credential.cert(require('./serviceAccountKey.json'));
    } catch (e) {
      console.error('❌ Firebase service account পাওয়া যাচ্ছে না!');
      console.error('   Render → Environment → FIREBASE_SERVICE_ACCOUNT = (serviceAccountKey.json এর পুরো কনটেন্ট)');
      console.error('   অথবা GOOGLE_APPLICATION_CREDENTIALS = (secret file path) দিন।');
      process.exit(1);
    }
  }
  admin.initializeApp({
    credential,
    databaseURL: process.env.RTDB_URL || 'https://fifa-score-e40b2-default-rtdb.firebaseio.com'
  });
}

const db = admin.database();
const PAY_TTL = 300000;          // পেমেন্ট ইনভয়েস ৫ মিনিট
const FIVE_MIN = 5 * 60 * 1000;  // SMS ম্যাচিং উইন্ডো
const AUTO_MATCH = process.env.AUTO_MATCH !== 'false';

/* ---------------- Firebase helpers (error log সহ) ---------------- */
async function fbGet(path) {
  try {
    const s = await db.ref(`paylink${path}`).once('value');
    return s.val() || {};
  } catch (e) { console.error('[fbGet]', path, e.message); return {}; }
}
async function fbSet(path, data) {
  try { await db.ref(`paylink${path}`).set(data); return true; }
  catch (e) { console.error('[fbSet]', path, e.message); return false; }
}
async function fbUpdate(path, data) {
  try { await db.ref(`paylink${path}`).update(data); return true; }
  catch (e) { console.error('[fbUpdate]', path, e.message); return false; }
}

/* ---------------- HMAC token (validate_token এর জন্য) ---------------- */
function signToken(userId, pid, amount, trx, nonce) {
  const secretKey = `paylink_hyper_secure_${userId}`;
  return crypto.createHmac('sha256', secretKey)
    .update(`${pid}|${amount}|${trx}|${nonce}`).digest('hex') + '_' + nonce;
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function cryptoHash(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

/* ---------------- SMS/টাকার amount পার্সিং ---------------- */
function parseAmount(message) {
  // bKash: "Tk 150.00" / Nagad: "BDT 150" / কিছু অ্যাপ: "৳150"
  const m = String(message).match(
    /(?:Tk\.?|টাকা|amount|BDT|৳)[\s.:]*([0-9,]+(?:\.[0-9]{1,2})?)/ui);
  return m ? parseFloat(m[1].replace(/,/g, '')) : 0;
}
function parseTrx(message) {
  const m = String(message).match(/(?:TrxID|TxnID|Trx ID|Trx ID)[\s.:]*([A-Z0-9]{8,12})/ui);
  return m ? m[1].toUpperCase() : ('SMS_' + Math.random().toString(36).substring(2, 10));
}
// অ্যান্ড্রয়েড অ্যাপ কখনো seconds এ timestamp পাঠায় — ms-এ normalize
function normalizeTs(v) {
  let ts = Number(v || 0);
  if (ts > 0 && ts < 1e12) ts = ts * 1000;   // seconds → ms
  return ts || Date.now();
}

/* ---------------- পেমেন্ট paid মার্ক করা (live_check ও autoMatch দুটোই ব্যবহার করে) ---------------- */
async function markPaid(pid, pay, txn, userId, txnKey) {
  const finalTrx = txn.trxId || txn.trx_id ||
    ('AUTO_' + Math.random().toString(36).substring(2, 10));

  if (txnKey) await fbSet(`/txns/${userId}/${txnKey}/isUsed`, true);

  const nonce = crypto.randomBytes(16).toString('hex');
  const secureSig = signToken(userId, pid, parseFloat(pay.amount), finalTrx, nonce);

  let retUrl = pay.successUrl || '';
  if (retUrl) {
    const sep = retUrl.includes('?') ? '&' : '?';
    retUrl += `${sep}payment_id=${pid}&order_id=${pay.orderId || ''}` +
              `&amount=${pay.amount}&trx_id=${finalTrx}&status=paid&token=${secureSig}`;
  }

  await fbUpdate(`/payments/${pid}`, {
    status: 'paid', trxId: finalTrx, token: secureSig, return_url: retUrl
  });

  return {
    status: 'paid', amount: pay.amount,
    trx_id: finalTrx, token: secureSig, return_url: retUrl
  };
}

async function findByKey(key) {
  if (!key) return null;
  const map = await fbGet(`/apikeys/${key}`);
  if (map && map.userId) {
    const u = await fbGet(`/users/${map.userId}`);
    if (u) return Object.assign({}, u, { id: map.userId });
  }
  return null;
}

/* ==================================================================
   API ROUTES
================================================================== */

/* ---------------- Health Check ---------------- */
app.get(['/', '/health'], (req, res, next) => {
  // "/" টা static index.html serve করবে (নিচে), শুধু /health JSON দেবে
  if (req.path === '/health') return res.json({ ok: true, status: 'PayLink Engine Active' });
  next();
});

/* ---------------- 1. /go Link — পেমেন্ট তৈরি + redirect ---------------- */
app.all(['/v1/go', '/go'], async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || req.body.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  const amount = parseFloat(req.query.amount || req.body.amount || 10);
  if (!(amount > 0)) return res.status(400).json({ ok: false, error: 'Invalid amount' });

  const pid = 'pay_' + Math.random().toString(36).substring(2, 10);
  const now = Date.now();

  const payData = {
    id: pid,
    payment_id: pid,
    userId: user.id,
    merchant_name: user.name || 'Shop',
    merchantLogo: user.merchantLogo || '',
    template: user.template || 'classic',
    bkashNumber: user.bkashNumber || '',
    skipTrx: !!user.skipTrx,
    orderId: req.query.order_id || req.body.order_id ||
             ('ord_' + Math.random().toString(36).substring(2, 8)),
    amount: amount,
    successUrl: req.query.success_url || req.body.success_url || user.successUrl || '',
    status: 'pending',
    createdAt: now,
    expiresAt: now + PAY_TTL
  };

  await fbSet(`/payments/${pid}`, payData);

  // Render নিজে RENDER_EXTERNAL_URL env var দেয় — SITE_URL না দিলেও ঠিক কাজ করবে
  const siteUrl = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL ||
                   'https://paylink-api-3d4o.onrender.com').replace(/\/$/, '');
  res.writeHead(302, { Location: `${siteUrl}/pay.html?p=${encodeURIComponent(pid)}` });
  res.end();
});

/* ---------------- 2. Checkout Info ---------------- */
app.get('/checkout/:id', async (req, res) => {
  const pid = req.params.id;
  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ error: 'Payment not found' });

  const user = pay.userId ? (await fbGet(`/users/${pay.userId}`)) : {};

  res.json({
    payment_id: pay.id || pid,
    order_id: pay.orderId || '',
    amount: pay.amount,
    status: pay.status || 'pending',
    merchant_name: pay.merchant_name || user.name || 'Shop',
    merchant_logo: pay.merchantLogo || user.merchantLogo || '',
    bkash_number: pay.bkashNumber || user.bkashNumber || '',
    skipTrx: !!user.skipTrx || !!pay.skipTrx,
    expires_at: pay.expiresAt || 0,
    return_url: pay.successUrl || user.successUrl || ''
  });
});

/* ---------------- 3. Live Matching Engine (৫ মিনিট SMS expiry) ---------------- */
app.all('/checkout/:id/live_check', async (req, res) => {
  const pid = req.params.id;
  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ error: 'ইনভয়েস পাওয়া যায়নি!' });

  if (pay.status === 'paid') {
    return res.json({
      status: 'paid', amount: pay.amount, trx_id: pay.trxId,
      token: pay.token, return_url: pay.return_url
    });
  }

  const userId = pay.userId || '';
  const requiredAmount = parseFloat(pay.amount);
  const senderFilter = String(req.query.sender_number || '')
    .replace(/[^0-9]/g, '').slice(-11);

  const merchantTxns = (await fbGet(`/txns/${userId}`)) || {};
  const currentTime = Date.now();

  for (const [key, row] of Object.entries(merchantTxns)) {
    if (!row || typeof row !== 'object' || row.isUsed) continue;

    const smsTimestamp = normalizeTs(row.timestamp);
    if (smsTimestamp > 0 && (currentTime - smsTimestamp > FIVE_MIN)) continue;

    if (Math.abs(parseFloat(row.amount || 0) - requiredAmount) >= 0.1) continue;

    if (senderFilter && row.sender) {
      const rowSender = String(row.sender).replace(/[^0-9]/g, '').slice(-11);
      if (rowSender && rowSender !== senderFilter) continue;
    }

    const result = await markPaid(pid, pay, row, userId, key);
    return res.json(result);
  }

  res.json({ status: 'pending', message: 'SMS মেলানো হচ্ছে...' });
});

/* ---------------- 4. Secure App Webhook (SMS Reader App) ---------------- */
app.post('/v1/webhook_sms', async (req, res) => {
  const body = req.body || {};
  const apiKeyInput = body.api_key || '';
  const deviceIdInput = body.device_id || '';
  const message = body.message || '';
  const sender = body.sender || '';
  const smsId = body.sms_id || '';

  const user = await findByKey(apiKeyInput);
  if (!user) return res.status(403).json({ ok: false, error: 'Invalid API Key!' });

  if (!message) return res.status(400).json({ ok: false, error: 'Empty message body' });

  // ডিভাইস আইডি বাইন্ডিং (প্রথম SMS ডিভাইস বাইন্ড করে)
  const registeredDeviceId = user.deviceId || '';
  if (registeredDeviceId === '') {
    await fbSet(`/users/${user.id}/deviceId`, deviceIdInput);
  } else if (registeredDeviceId !== deviceIdInput) {
    return res.status(403).json({ ok: false, error: 'Security Alert: Unauthorized Device ID!' });
  }

  const amt = parseAmount(message);
  const trxId = parseTrx(message);
  const cleanSender = sender.replace(/[^0-9]/g, '').slice(-11) || sender;
  const txnId = `txn_${smsId ? cryptoHash(smsId) : Date.now()}`;

  await fbSet(`/txns/${user.id}/${txnId}`, {
    id: txnId,
    sender: cleanSender,
    amount: amt,
    trxId: trxId,
    raw_message: message,
    device_id: deviceIdInput,
    mode: body.mode || 'unknown',
    timestamp: normalizeTs(body.timestamp),
    isUsed: false
  });

  res.json({ ok: true, message: 'SMS successfully stored to Firebase', parsed_amount: amt });
});

/* ---------------- 5. Payment History API ---------------- */
app.get('/v1/history', async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  const allPay = (await fbGet('/payments')) || {};
  const merchantPays = [];

  for (const [pid, pay] of Object.entries(allPay)) {
    if (pay && pay.userId === user.id) {
      merchantPays.push({
        payment_id: pay.id || pid,
        order_id: pay.orderId || '',
        amount: pay.amount,
        status: pay.status || 'pending',
        trx_id: pay.trxId || null,
        created_at: pay.createdAt || null
      });
    }
  }

  res.json({
    ok: true,
    merchant: user.name,
    total_payments: merchantPays.length,
    history: merchantPays.reverse()
  });
});

/* ---------------- 6. Token Validation ---------------- */
app.all(['/v1/validate_token', '/validate_token'], async (req, res) => {
  const pid = req.query.payment_id || (req.body && req.body.payment_id) || '';
  const token = req.query.token || (req.body && req.body.token) || '';
  if (!pid || !token) {
    return res.status(400).json({ ok: false, valid: false, error: 'payment_id এবং token দিন' });
  }

  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ ok: false, valid: false, error: 'Payment not found' });
  if (pay.status !== 'paid' || !pay.token) {
    return res.json({ ok: true, valid: false, status: pay.status || 'pending' });
  }

  const nonce = String(token).split('_').pop();
  const expected = signToken(pay.userId, pid, parseFloat(pay.amount), pay.trxId, nonce);

  res.json({
    ok: true,
    valid: safeEqual(expected, token),
    payment_id: pid,
    amount: pay.amount,
    trx_id: pay.trxId || null,
    status: pay.status
  });
});

/* ---------------- 7. Device binding reset ---------------- */
app.all(['/v1/reset_device', '/reset_device'], async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || (req.body && req.body.key) || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  await fbSet(`/users/${user.id}/deviceId`, null);
  res.json({ ok: true, message: 'Device binding cleared. পরবর্তী SMS থেকে নতুন ডিভাইস বাইন্ড হবে।' });
});

/* ==================================================================
   STATIC FILES (index.html, pay.html, 404.html, robots.txt, config.js)
================================================================== */
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

/* অজানা path → 404.html */
app.use((req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

/* ------------------------------------------------------------------
   Server-side auto match
   কাস্টমার যদি পেজ বন্ধ করে দেয় — তবুও SMS এলে পেমেন্ট paid হয়ে যাবে।
   (AUTO_MATCH=false দিয়ে বন্ধ করা যায়)
------------------------------------------------------------------ */
if (AUTO_MATCH) {
  setInterval(async () => {
    try {
      const now = Date.now();
      const payments = (await fbGet('/payments')) || {};

      const pending = Object.entries(payments).filter(([pid, p]) =>
        p && p.status === 'pending' && p.userId &&
        p.expiresAt && (now - p.expiresAt) < 120000);
      if (!pending.length) return;

      const txCache = {};
      for (const [pid, pay] of pending) {
        const uid = pay.userId;
        if (!(uid in txCache)) txCache[uid] = (await fbGet(`/txns/${uid}`)) || {};

        const txns = txCache[uid] || {};
        const amount = parseFloat(pay.amount);

        for (const [key, row] of Object.entries(txns)) {
          if (!row || typeof row !== 'object' || row.isUsed) continue;
          const ts = normalizeTs(row.timestamp);
          if (ts > 0 && now - ts > FIVE_MIN) continue;
          if (Math.abs(parseFloat(row.amount || 0) - amount) >= 0.1) continue;

          console.log(`[autoMatch] ${pid} <- txn ${key} (Tk ${row.amount})`);
          await markPaid(pid, pay, row, uid, key);
          break;
        }
      }
    } catch (e) { console.error('[autoMatch]', e.message); }
  }, 10000);

  console.log('Server-side auto-match enabled (10s interval)');
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`PayLink (frontend + backend) running on port ${PORT}`);
});
