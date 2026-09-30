# PayLink — সবকিছু Render-এ (frontend + backend)

Express + Firebase Admin SDK. একটাই সার্ভিস, একটাই ডোমেইন — **InfinityFree, PHP proxy, `.htaccess`, CORS কিছুই নেই।**

```
paylink-render-all/
├── server.js            ← API + static file serving
├── package.json
├── .gitignore
├── .env.example         ← env var template (আসল মান Render-এ দিতে হবে)
├── firebase-rules.json  ← Firebase Console-এ পেস্ট (হোস্টে আপলোড করার দরকার নেই)
└── public/
    ├── index.html       ← merchant dashboard
    ├── pay.html         ← চেকআউট পেজ
    ├── 404.html
    ├── robots.txt
    └── config.js        ← একই origin, তাই proxy নেই
```

---

## ⚠️ Deploy করার আগে ১টা জিনিস অবশ্যই করুন

### Firebase Console → Authentication → Settings → **Authorized domains**
আপনার Render URL (`your-app.onrender.com`) যোগ করুন। **না করলে লগইন/রেজিস্ট্রেশন কাজ করবে না** (Firebase Auth unknown domain-এ চলে না)।

---

## Deploy (Render)

1. **Service account key**
   Firebase Console → ⚙️ Project Settings → **Service accounts** → **Generate new private key** → JSON

2. **Render → New → Web Service** (Static Site নয়, **Web Service**)
   - Repository: আপনার GitHub repo
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - Instance type: Free

3. **Render → Environment → Add Environment Variable**
   ```
   FIREBASE_SERVICE_ACCOUNT = <serviceAccountKey.json এর পুরো কনটেন্ট, এক লাইনে>
   ```
   > `private_key` এর ভেতরের `\n` escape sequence হুবহু রেখে দিন — `JSON.parse()` ঠিকভাবে handle করবে।
   >
   > বিকল্প: Render → **Secret Files** দিয়ে `serviceAccountKey.json` মাউন্ট করে
   > `GOOGLE_APPLICATION_CREDENTIALS=/etc/secrets/serviceAccountKey.json` env var দিন।

4. **বাকি env (optional — default আছে)**
   | Env var | Default |
   |---|---|
   | `SITE_URL` | Render নিজে `RENDER_EXTERNAL_URL` থেকে বুঝে নেয় |
   | `RTDB_URL` | সঠিক ডেটাবেস URL |
   | `AUTO_MATCH` | `true` |
   | `ALLOWED_ORIGINS` | খালি (same-origin, তাই CORS লাগছে না) |

5. **Health check**
   ```bash
   curl https://your-app.onrender.com/health
   # → {"ok":true,"status":"PayLink Engine Active"}
   ```

6. **RTDB rules publish** — `firebase-rules.json` → Firebase Console → Realtime Database → Rules → Paste → Publish

---

## ✅ যা যা সুবিধা হলো (InfinityFree ছাড়া)

| আগের সমস্যা | এখন |
|---|---|
| Bot protection → Android app/webhook blocked | ❌ নেই |
| `api.php` proxy, `.htaccess`, PATH_INFO | ❌ নেই |
| 302 `Location` header ফেলে দেওয়া | ❌ নেই |
| CORS | ❌ নেই (same-origin) |
| InfinityFree suspend হওয়ার ঝুঁকি | ❌ নেই |
| payment success proxy-এর উপর নির্ভর | ❌ নেই |

## ⚠️ একমাত্র ট্রেড-অফ: cold start
Render **free** tier ১৫ মিনিট নিষ্ক্রিয় হলে সার্ভার ঘুমায় → পরের প্রথম request ৩০–৬০ সেকেন্ড।
কাস্টমার পেমেন্ট পেজে আটকে যাবে, তাই **keep-alive ping বাধ্যতামূলক:**

- [UptimeRobot](https://uptimerobot.com/) (free) → নতুন monitor → **HTTP(s)** → `https://your-app.onrender.com/health` → interval **5 minutes**
- অথবা [cron-job.org](https://cron-job.org) → প্রতি ৫ মিনিটে ওই URL

---

## 🔒 Security notes
- `serviceAccountKey.json` / `.env` কখনো commit করবেন না (`.gitignore` check করুন)
- Admin SDK security rules bypass করে — তাই backend-এর কোড ভুল হলে ডেটা লিক হতে পারে
- Rate limiting নেই — production-এ চাইলে `express-rate-limit` যোগ করুন

## Routes
| Method | Route | Auth |
|---|---|---|
| GET | `/health` | – |
| ALL | `/v1/go`, `/go` | API key |
| GET | `/checkout/:id` | – |
| ALL | `/checkout/:id/live_check` | – |
| POST | `/v1/webhook_sms` | API key + deviceId |
| GET | `/v1/history` | API key |
| ALL | `/v1/validate_token` | – |
| ALL | `/v1/reset_device` | API key |

> পুরনো `/api.php/...` বা `/api/...` লিংকও এখনো কাজ করে (middleware strip করে)।
