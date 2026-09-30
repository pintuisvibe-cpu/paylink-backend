const express = require('express');
const crypto = require('crypto');
const admin = require('firebase-admin');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

/* ------------------------------------------------------------------
   CORS — allowlist (InfinityFree proxy same-origin, তাই normally লাগবে না;
   চাইলে ALLOWED_ORIGINS env var দিয়ে বদলান)
------------------------------------------------------------------ */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://netpay.free.je')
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
   InfinityFree proxy থেকে আসা /api.php/... রিকোয়েস্ট ক্লিন করা
   (api.php REQUEST_URI অপরিবর্তিত forward করে → /api.php/v1/go আকারে আসে)
------------------------------------------------------------------ */
app.use((req, res, next) => {
  if (req.url.startsWith('/api.php')) {
    req.url = req.url.replace('/api.php', '');
    if (req.url === '' || req.url.startsWith('?')) req.url = '/' + req.url;
  }
  next();
});

/* ------------------------------------------------------------------
   Firebase Admin SDK — security rules bypass করে।
   ⚠️ আগের কোড axios দিয়ে plain REST করত (কোনো auth token ছাড়া),
      তাই Realtime Database-তে secure rules দিলে পুরো backend ভেঙে যেত।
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
    // লোকাল ডেভের জন্য: প্রজেক্ট ফোল্ডারে serviceAccountKey.json (GitHub-এ push করবেন না)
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
const PAY_TTL = 300000; // পেমেন্ট ইনভয়েস ৫ মিনিট (frontend-এর সাথেই মিলছে)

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

async function findByKey(key) {
  if (!key) return null;
  const map = await fbGet(`/apikeys/${key}`);
  if (map && map.userId) {
    const u = await fbGet(`/users/${map.userId}`);
    if (u) return Object.assign({}, u, { id: map.userId });
  }
  return null;
}

/* ---------------- Health Check ---------------- */
app.get(['/', '/health'], (req, res) => {
  res.json({ ok: true, status: 'PayLink Node.js Engine Active (5-Min SMS Expiry Secured)' });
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
    merchantLogo: user.merchantLogo || '',        // classic template এর logo
    template: user.template || 'classic',         // pay.html কোন টেমপ্লেট লোড করবে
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

  const siteUrl = (process.env.SITE_URL || 'https://netpay.free.je').replace(/\/$/, '');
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

  /* ⚠️ আগে `/txns` (সব মার্চেন্টের SMS) পড়া হচ্ছিল — একই অ্যামাউন্ট হলে
     অন্য মার্চেন্টের কাস্টমারের টাকা এই মার্চেন্টের ইনভয়েসে ম্যাচ হয়ে যেত।
     এখন শুধু এই মার্চেন্টের নিজের SMS পড়া হচ্ছে। */
  const merchantTxns = (await fbGet(`/txns/${userId}`)) || {};

  const currentTime = Date.now();
  const fiveMinutesInMs = 5 * 60 * 1000;

  let matchedKey = null, matchedTxn = null;

  for (const [key, row] of Object.entries(merchantTxns)) {
    if (!row || typeof row !== 'object' || row.isUsed) continue;

    const smsTimestamp = row.timestamp || 0;
    if (smsTimestamp > 0 && (currentTime - smsTimestamp > fiveMinutesInMs)) continue;

    if (Math.abs(parseFloat(row.amount || 0) - requiredAmount) >= 0.1) continue;

    // sender number দেওয়া থাকলে মেলানো হবে
    if (senderFilter && row.sender) {
      const rowSender = String(row.sender).replace(/[^0-9]/g, '').slice(-11);
      if (rowSender !== senderFilter) continue;
    }

    matchedKey = key; matchedTxn = row; break;
  }

  if (matchedTxn) {
    const finalTrx = matchedTxn.trxId || matchedTxn.trx_id ||
      ('AUTO_' + Math.random().toString(36).substring(2, 10));

    if (matchedKey) await fbSet(`/txns/${userId}/${matchedKey}/isUsed`, true);

    const nonce = crypto.randomBytes(16).toString('hex');
    const secureSig = signToken(userId, pid, requiredAmount, finalTrx, nonce);

    let retUrl = pay.successUrl || '';
    if (retUrl) {
      const sep = retUrl.includes('?') ? '&' : '?';
      retUrl += `${sep}payment_id=${pid}&order_id=${pay.orderId || ''}` +
                `&amount=${requiredAmount}&trx_id=${finalTrx}&status=paid&token=${secureSig}`;
    }

    await fbUpdate(`/payments/${pid}`, {
      status: 'paid', trxId: finalTrx, token: secureSig, return_url: retUrl
    });

    return res.json({
      status: 'paid', amount: requiredAmount,
      trx_id: finalTrx, token: secureSig, return_url: retUrl
    });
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

  let amt = 0;
  const amtMatch = message.match(/(?:Tk\.?|টাকা|amount)[\s.:]*([0-9,]+(?:\.[0-9]{1,2})?)/ui);
  if (amtMatch) amt = parseFloat(amtMatch[1].replace(/,/g, ''));

  let trxId = '';
  const trxMatch = message.match(/(?:TrxID|TxnID|Trx ID|Trx ID)[\s.:]*([A-Z0-9]{8,12})/ui);
  if (trxMatch) trxId = trxMatch[1].toUpperCase();
  else trxId = 'SMS_' + Math.random().toString(36).substring(2, 10);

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
    timestamp: body.timestamp || Date.now(),
    isUsed: false
  });

  res.json({ ok: true, message: 'SMS successfully stored to Firebase' });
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

/* ---------------- 6. Token Validation (dashboard এ দেখানো ছিল, রুট ছিল না) ---------------- */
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

/* ---------------- 7. Device binding reset (নতুন ফোনে লক আউট হলে) ---------------- */
app.all(['/v1/reset_device', '/reset_device'], async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || (req.body && req.body.key) || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  await fbSet(`/users/${user.id}/deviceId`, null);
  res.json({ ok: true, message: 'Device binding cleared. পরবর্তী SMS থেকে নতুন ডিভাইস বাইন্ড হবে।' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`PayLink Node.js secure server running on port ${PORT}`);
});
