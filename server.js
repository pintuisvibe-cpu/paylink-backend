const express = require('express');
const axios = require('axios');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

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
    res.json({ ok: true, status: "PayLink Node.js Engine Active" });
});

// 1. /go Link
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
    
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || 'https';
    res.redirect(`${proto}://${host}/pay.html?p=${encodeURIComponent(pid)}`);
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

// 4. App Webhook (SMS Reader App)
app.post('/v1/webhook_sms', async (req, res) => {
    const body = req.body || {};
    const apiKeyInput = body.api_key || "";
    const message = body.message || "";
    const sender = body.sender || "";
    const smsId = body.sms_id || "";

    const user = await findByKey(apiKeyInput);
    if (!user) return res.status(403).json({ ok: false, error: "Invalid API Key!" });

    if (!message) return res.status(400).json({ ok: false, error: "Empty message body" });

    // Amount parse
    let amt = 0;
    const amtMatch = message.match(/