const crypto = require("crypto");

// Rewarded ads pay Prepaid credit ONLY after Google AdMob calls this server
// (server-side verification, "SSV"). The app can't grant itself anything: the
// callback is signed by Google and checked against Google's public keys.
const KEYS_URL = "https://www.gstatic.com/admob/reward/verifier-keys.json";
const KEYS_TTL_MS = 6 * 60 * 60 * 1000;
let keyCache = { at: 0, keys: null };

const centsPerAd = () => {
  const n = Number(process.env.REWARD_AD_CENTS ?? 2);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};
const dailyMax = () => {
  const n = Number(process.env.REWARD_AD_DAILY_MAX ?? 5);
  return Number.isSafeInteger(n) && n >= 0 ? n : 5;
};
const startOfUtcDay = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d; };

async function loadKeys() {
  if (keyCache.keys && Date.now() - keyCache.at < KEYS_TTL_MS) return keyCache.keys;
  const response = await fetch(KEYS_URL);
  if (!response.ok) throw new Error(`keys ${response.status}`);
  const data = await response.json();
  keyCache = { at: Date.now(), keys: data.keys || [] };
  return keyCache.keys;
}

// `rawQuery` is the callback's query string exactly as received. Google signs
// everything before "&signature=".
async function verifySsv(rawQuery, getKeys = loadKeys) {
  const idx = rawQuery.indexOf("&signature=");
  if (idx < 0) return false;
  const message = rawQuery.slice(0, idx);
  const params = new URLSearchParams(rawQuery);
  const signature = params.get("signature");
  const keyId = params.get("key_id");
  if (!signature || !keyId) return false;
  const keys = await getKeys();
  const key = keys.find((k) => String(k.keyId) === keyId);
  if (!key?.pem) return false;
  try {
    return crypto.createVerify("SHA256").update(message).verify(key.pem, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

// GET /api/v1/rewards/ad/status
exports.adStatus = async (req, res) => {
  const AdReward = require("../../models/AdReward");
  const cents = centsPerAd();
  const done = await AdReward.countDocuments({ user: req.user._id, createdAt: { $gte: startOfUtcDay() } });
  const max = dailyMax();
  return res.json({ userId: String(req.user._id), enabled: cents > 0 && max > 0, cents, remainingToday: Math.max(0, max - done), dailyMax: max });
};

// GET /api/v1/rewards/ad/ssv  (called by Google, no auth; the signature is the auth)
exports.adCallback = async (req, res, deps = {}) => {
  try {
    const rawQuery = String(req.originalUrl || "").split("?")[1] || "";
    if (!(await verifySsv(rawQuery, deps.getKeys))) return res.status(403).send("bad signature");
    const q = req.query;
    const userId = String(q.user_id || "");
    const transactionId = String(q.transaction_id || "");
    if (!/^[a-f0-9]{24}$/i.test(userId) || !transactionId) return res.status(400).send("bad request");
    const cents = centsPerAd();
    if (!cents) return res.status(200).send("ok");

    const AdReward = require("../../models/AdReward");
    const User = require("../../models/User");
    const done = await AdReward.countDocuments({ user: userId, createdAt: { $gte: startOfUtcDay() } });
    if (done >= dailyMax()) return res.status(200).send("ok"); // valid, but over today's cap: no credit
    try {
      await AdReward.create({ transactionId, user: userId, cents });
    } catch (error) {
      if (error?.code === 11000) return res.status(200).send("ok"); // redelivery
      throw error;
    }
    await User.findByIdAndUpdate(userId, { $inc: { creditsBalanceCents: cents } });
    return res.status(200).send("ok");
  } catch (error) {
    console.error("Rewarded ad callback failed:", error.message);
    return res.status(500).send("error"); // Google retries
  }
};

exports._private = { verifySsv };
