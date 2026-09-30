# PayLink Backend (v2)

Express + **Firebase Admin SDK** backend for the PayLink payment gateway.

## ⚠️ v1 → v2 এ কী বদলালো (এটা না পড়লে deploy ভাঙবে)

| # | বিষয় | v1 | v2 |
|---|---|---|---|
| 1 | **Firebase access** | `axios` দিয়ে plain REST, কোনো auth token ছাড়া | **`firebase-admin` SDK** (security rules bypass করে) |
| 2 | `/txns` পড়া | `/txns` (সব মার্চেন্টের SMS) + `/txns/{uid}` merge | শুধু `/txns/{uid}` — cross-merchant payment mismatch বাগ ফিক্সড |
| 3 | `merchantLogo` / `template` | পেমেন্ট রেকর্ডে ছিল না | যোগ করা হলো (pay.html ও classic template-এর জন্য দরকার) |
| 4 | `/v1/validate_token` | রুটই ছিল না (404) | HMAC token verify ইমপ্লিমেন্ট করা হলো |
| 5 | `/v1/reset_device` | ছিল না | যোগ করা (নতুন ফোনে device lock আউট হলে) |
| 6 | CORS | header ছিল না | allowlist middleware |
| 7 | `fbRequest` error | চুপচাপ `{}` return (বাগ লুকাত) | `console.error` দিয়ে log করে |
| 8 | `SITE_URL` | hardcoded `netpay.free.je` | env var |
| 9 | `axios` dependency | ছিল | সরানো (Firebase-এর জন্য আর লাগছে না) |

### 🔴 #১ কেন বাধ্যতামূলক
v1 `axios.get("https://...firebaseio.com/paylink/apikeys/...")` — কোনো token ছাড়া। এটা কাজ করত **শুধু потому что Realtime Database rules test-mode (`.read: true`)** ছিল। Secure rules apply করার সাথে সাথে সব read `{}` আর সব write fail → `/v1/go`, `/v1/history`, `webhook_sms`, `live_check` **সব চুপচাপ ভেঙে যেত**। Admin SDK rules bypass করে, তাই rules যেকোনো কিছুই হোক backend চলবে।

## Deploy (Render)

1. **Service account key বানান**
   Firebase Console → ⚙️ Project Settings → **Service accounts** → **Generate new private key**
   → JSON ফাইল ডাউনলোড হবে। **এই ফাইল GitHub-এ push করবেন না** (`.gitignore`-এ already আছে)।

2. **Render → Environment variables**
   ```
   FIREBASE_SERVICE_ACCOUNT = <serviceAccountKey.json এর পুরো কনটেন্ট, এক লাইনে>
   SITE_URL                = https://netpay.free.je
   RTDB_URL                = https://fifa-score-e40b2-default-rtdb.firebaseio.com
   ALLOWED_ORIGINS         = https://netpay.free.je
   ```
   > `FIREBASE_SERVICE_ACCOUNT` এ JSON পেস্ট করুন — `private_key` এর ভেতরের `\n` escape sequence
   > জায়গায় রেখে দিন, `JSON.parse()` সঠিকভাবে handle করবে।

   বিকল্প: Render → **Secret Files** দিয়ে `serviceAccountKey.json` মাউন্ট করে
   `GOOGLE_APPLICATION_CREDENTIALS=/etc/secrets/serviceAccountKey.json` env var দিন।

3. **Build & Start**
   - Build command: `npm install`
   - Start command: `npm start`

4. **Health check**
   ```
   curl https://paylink-api-3d4o.onrender.com/health
   → {"ok":true,"status":"PayLink Node.js Engine Active (5-Min SMS Expiry Secured)"}
   ```

## Routes

| Method | Route | Auth | কাজ |
|---|---|---|---|
| GET | `/health` | – | health check |
| ALL | `/v1/go`, `/go` | API key (`?key=`, `X-API-Key`, body) | পেমেন্ট তৈরি + `pay.html?p=` redirect |
| GET | `/checkout/:id` | – | চেকআউট পেজের ডেটা (bkash_v1 template ব্যবহার করে) |
| ALL | `/checkout/:id/live_check` | – | SMS ম্যাচিং এঞ্জিন (৫ মিনিট expiry) |
| POST | `/v1/webhook_sms` | API key + deviceId | SMS reader app webhook |
| GET | `/v1/history` | API key | মার্চেন্টের পেমেন্ট হিস্ট্রি |
| ALL | `/v1/validate_token` | – | `{payment_id, token}` → HMAC verify |
| ALL | `/v1/reset_device` | API key | device binding মুছে ফেলা |

> InfinityFree proxy `/api.php/...` আকারে forward করে — middleware সেটা `/...`-এ ক্লিন করে দেয়।

## Local dev

```bash
npm install
# serviceAccountKey.json প্রজেক্ট ফোল্ডারে রাখুন (অথবা env var দিন)
npm start          # http://localhost:3000
```

## 🔒 Security notes

- `serviceAccountKey.json` / `.env` কখনো commit করবেন না (`.gitignore` check করুন)
- Admin SDK **security rules bypass করে** — backend-এর ভুল কোড মানেই ডেটা লিক। তাই
  `live_check`-এ শুধু নিজের মার্চেন্টের `/txns/{uid}` পড়া হচ্ছে
- Rate limiting নেই — production-এ চাইলে `express-rate-limit` যোগ করুন
- `PAY_TTL` (৫ মিনিট) frontend-এর `testPay` expiry-র সাথে মিল রাখুন
