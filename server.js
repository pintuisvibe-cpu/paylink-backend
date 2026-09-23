const express = require('express');
const axios = require('axios');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// মিডলওয়্যার: InfinityFree প্রক্সি থেকে আসা /api.php রিকোয়েস্ট স্বয়ংক্রিয়ভাবে ক্লিন করা
app.use((req, res, next) => {
    if (req.url.startsWith('/api.php')) {
        req.url = req.url.replace('/api.php', '');
        if (req.url === '' || req.url.startsWith('?')) {
            req.url = '/' + req.url;
        }
    }
    next();
});

const RTDB_BASE = "https://fifa-score-e40b2-default-rtdb.firebaseio.com/paylink";
const PAY_TTL = 180000;

// Firebase Helper
async function fbRequest(path, method = "GET", data = null) {
    try {
        const url = `${RTDB_BASE}${path}.json`;
        let response;
        if (method === "PUT") response = await axios.put(url, data);
        else if (method === "PATCH") response = await axios.patch(url, data);
        else response = await axios.get(url);
        return response.data || {};
    } catch (e) {
        return {};
    }
}

async function findByKey(key) {
    if (!key) return null;
    const map = await fbRequest(`/apikeys/${key}`);
    if (map && map.userId) {
        const u = await fbRequest(`/users/${map.userId}`);
        if (u) return u;
    }
    return null;
}

// Health Check
app.get(['/', '/health'], (req, res) => {
    res.json({ ok: true, status: "PayLink Node.js Engine Active (Proxy Supported)" });
});

// 1. /go Link (Fixed Redirect)
app.all(['/v1/go', '/go'], async (req, res) => {
    const apiKey = req.headers['x-api-key'] || req.query.key || req.body.key || '';
    const user = await findByKey(apiKey);
    
    if (!user) return res.status(401).json({ ok: false, error: "Invalid API key" });

    const amount = parseFloat(req.query.amount || req.body.amount || 10);
    const pid = "pay_" + Math.random().toString(36).substring(2, 10);
    const now = Date.now();

    const payData = {
        id: pid,
        payment_id: pid,
        userId: user.id,
        merchant_name: user.name || "Shop",
        bkashNumber: user.bkashNumber || "",
        skipTrx: !!user.skipTrx,
        orderId: req.query.order_id || req.body.order_id || ("ord_" + Math.random().toString(36).substring(2, 8)),
        amount: amount,
        successUrl: req.query.success_url || req.body.success_url || user.successUrl || "",
        status: "pending",
        createdAt: now,
        expiresAt: now + PAY_TTL
    };

    await fbRequest(`/payments/${pid}`, "PUT", payData);
    
    // ব্রাউজারে সফলভাবে পেমেন্ট পেজে রিডাইরেক্ট করার জন্য HTTP 302 হেডার
    const targetUrl = `https://netpay.free.je/pay.html?p=${encodeURIComponent(pid)}`;
    res.writeHead(302, { 'Location': targetUrl });
    res.end();
});

// 2. Checkout Info
app.get('/checkout/:id', async (req, res) => {
    const pid = req.params.id;
    const pay = await fbRequest(`/payments/${pid}`);
    if (!pay || !pay.id) return res.status(404).json({ error: "Payment not found" });

    const user = await fbRequest(`/users/${pay.userId || ''}`);

    res.json({
        payment_id: pay.id || pid,
        order_id: pay.orderId || "",
        amount: pay.amount,
        status: pay.status || "pending",
        merchant_name: pay.merchant_name || user.name || "Shop",
        merchant_logo: user.merchantLogo || "",
        bkash_number: pay.bkashNumber || user.bkashNumber || "",
        skipTrx: !!user.skipTrx || !!pay.skipTrx,
        expires_at: pay.expiresAt || 0,
        return_url: pay.successUrl || user.successUrl || ""
    });
});

// 3. Live Matching Engine
app.all('/checkout/:id/live_check', async (req, res) => {
    const pid = req.params.id;
    const pay = await fbRequest(`/payments/${pid}`);
    if (!pay || !pay.id) return res.status(404).json({ error: "ইনভয়েস পাওয়া যায়নি!" });

    if (pay.status === "paid") {
        return res.json({ status: "paid", amount: pay.amount, token: pay.token, return_url: pay.return_url });
    }

    const rawSender = req.query.sender_number || req.body.sender_number || pay.senderNumber || "";
    const cleanSender = rawSender.replace(/[^0-9]/g, "").slice(-11);
    const trxInput = (req.query.trx_id || req.body.trx_id || "").trim().toUpperCase();

    if (cleanSender) await fbRequest(`/payments/${pid}/senderNumber`, "PUT", cleanSender);

    const requiredAmount = parseFloat(pay.amount);
    const userId = pay.userId || "";
    
    let allTxns = await fbRequest(`/txns/${userId}`);
    if (!allTxns || Object.keys(allTxns).length === 0) {
        allTxns = await fbRequest(`/txns`);
    }

    let matchedTxn = null;
    let matchedPath = "";

    for (const [k2, row] of Object.entries(allTxns || {})) {
        if (row && typeof row === 'object' && !row.isUsed) {
            const amt = parseFloat(row.amount || 0);
            const snd = (row.sender || "").replace(/[^0-9]/g, "");
            const trx = (row.trxId || row.trx_id || "").trim().toUpperCase();

            if (Math.abs(amt - requiredAmount) < 0.1) {
                const isSenderMatch = !cleanSender || snd === cleanSender || cleanSender.slice(-8) === snd.slice(-8) || snd.includes(cleanSender.slice(-8));
                const isTrxMatch = trxInput ? (trx === trxInput) : true;

                if (isSenderMatch && isTrxMatch) {
                    matchedTxn = row;
                    matchedPath = userId ? `/txns/${userId}/${k2}` : `/txns/${k2}`;
                    break;
                }
            }
        }
    }

    if (matchedTxn) {
        const finalTrx = matchedTxn.trxId || matchedTxn.trx_id || ("AUTO_" + Math.random().toString(36).substring(2, 10));
        await fbRequest(`${matchedPath}/isUsed`, "PUT", true);

        const crypto = require('crypto');
        const nonce = crypto.randomBytes(16).toString('hex');
        const secretKey = `paylink_hyper_secure_${pay.userId || 'key'}`;
        const secureSig = crypto.createHmac('sha256', secretKey).update(`${pid}|${requiredAmount}|${finalTrx}|${nonce}`).digest('hex') + '_' + nonce;

        let retUrl = pay.successUrl || "";
        if (retUrl) {
            const sep = retUrl.includes('?') ? '&' : '?';
            retUrl += `${sep}payment_id=${pid}&order_id=${pay.orderId || ''}&amount=${requiredAmount}&trx_id=${finalTrx}&status=paid&token=${secureSig}`;
        }

        const updateData = { status: "paid", trxId: finalTrx, token: secureSig, return_url: retUrl };
        await fbRequest(`/payments/${pid}`, "PATCH", updateData);

        return res.json({ status: "paid", amount: requiredAmount, trx_id: finalTrx, token: secureSig, return_url: retUrl });
    }

    res.json({ status: "pending", message: "SMS মেলানো হচ্ছে..." });
});

// 4. Secure App Webhook (SMS Reader App with Device Binding)
app.post('/v1/webhook_sms', async (req, res) => {
    const body = req.body || {};
    const apiKeyInput = body.api_key || "";
    const deviceIdInput = body.device_id || "";
    const message = body.message || "";
    const sender = body.sender || "";
    const smsId = body.sms_id || "";

    const user = await findByKey(apiKeyInput);
    if (!user) return res.status(403).json({ ok: false, error: "Invalid API Key!" });

    if (!message) return res.status(400).json({ ok: false, error: "Empty message body" });

    // 🛡️ সিকিউরিটি: ডিভাইস আইডি বাইন্ডিং চেক
    const registeredDeviceId = user.deviceId || "";
    if (registeredDeviceId === "") {
        await fbRequest(`/users/${user.id}/deviceId`, "PUT", deviceIdInput);
    } else if (registeredDeviceId !== deviceIdInput) {
        return res.status(403).json({ ok: false, error: "Security Alert: Unauthorized Device ID!" });
    }

    // Amount parse
    let amt = 0;
    const amtMatch = message.match(/(?:Tk|টাকা|amount)[\s.:]*([0-9]+(?:\.[0-9]{1,2})?)/ui);
    if (amtMatch) amt = parseFloat(amtMatch[1]);

    // TrxID parse
    let trxId = "";
    const trxMatch = message.match(/(?:TrxID|TxnID|Trx ID|Txn ID)[\s.:]*([A-Z0-9]{8,12})/ui);
    if (trxMatch) trxId = trxMatch[1].toUpperCase();
    else trxId = "SMS_" + Math.random().toString(36).substring(2, 10);

    const cleanSender = sender.replace(/[^0-9]/g, "").slice(-11) || sender;
    const userId = user.id;
    const txnId = `txn_${smsId ? cryptoHash(smsId) : Date.now()}`;

    const txnData = {
        id: txnId,
        sender: cleanSender,
        amount: amt,
        trxId: trxId,
        raw_message: message,
        device_id: deviceIdInput,
        mode: body.mode || "unknown",
        timestamp: body.timestamp || Date.now(),
        isUsed: false
    };

    await fbRequest(`/txns/${userId}/${txnId}`, "PUT", txnData);
    res.json({ ok: true, message: "SMS successfully stored to Firebase" });
});

// 5. Payment History API
app.get('/v1/history', async (req, res) => {
    const apiKey = req.headers['x-api-key'] || req.query.key || '';
    const user = await findByKey(apiKey);
    if (!user) return res.status(401).json({ ok: false, error: "Invalid API key" });

    const allPay = await fbRequest('/payments') || {};
    const merchantPays = [];

    for (const [pid, pay] of Object.entries(allPay)) {
        if (pay && pay.userId === user.id) {
            merchantPays.push({
                payment_id: pay.id || pid,
                order_id: pay.orderId || "",
                amount: pay.amount,
                status: pay.status || "pending",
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

function cryptoHash(str) {
    const crypto = require('crypto');
    return crypto.createHash('md5').update(str).digest('hex');
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`PayLink Node.js secure server running on port ${PORT}`);
});
