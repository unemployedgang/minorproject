const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { getDb } = require("./db");
const { getAllowedOrigins, getJwtSecret } = require("./env");

const BCRYPT_ROUNDS = 10;

async function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

async function verifyPassword(password, hash) {
  if (!password || !hash) return false;
  return bcrypt.compare(password, hash);
}

function signRoomToken({ roomId, participantId, name, role = "interviewee", expiresAt }) {
  const secret = getJwtSecret();
  const maxLifetimeSec = 4 * 60 * 60;
  const remainingSec = expiresAt
    ? Math.max(60, Math.floor((expiresAt - Date.now()) / 1000))
    : maxLifetimeSec;
  const expiresIn = Math.min(remainingSec, maxLifetimeSec);
  const safeRole = role === "interviewer" ? "interviewer" : "interviewee";

  return jwt.sign(
    {
      roomId,
      participantId,
      name,
      role: safeRole,
    },
    secret,
    {
      algorithm: "HS256",
      expiresIn,
    },
  );
}

function verifyRoomToken(token) {
  if (!token || typeof token !== "string") return null;
  try {
    const payload = jwt.verify(token, getJwtSecret(), {
      algorithms: ["HS256"],
    });
    if (
      !payload ||
      typeof payload !== "object" ||
      typeof payload.roomId !== "string" ||
      typeof payload.participantId !== "string" ||
      typeof payload.name !== "string"
    ) {
      return null;
    }
    return {
      roomId: payload.roomId,
      participantId: payload.participantId,
      name: payload.name,
      role: payload.role === "interviewer" ? "interviewer" : "interviewee",
      exp: typeof payload.exp === "number" ? payload.exp : undefined,
    };
  } catch {
    return null;
  }
}

async function checkRateLimit({ key, maxAttempts, windowMs, lockoutMs = 0, increment = true }) {
  const limits = (await getDb()).collection("rate_limits");
  const now = Date.now();
  const active = { $gt: ["$reset_at", now] };
  const locked = { $gt: ["$locked_until", now] };
  const row = increment ? await limits.findOneAndUpdate({ _id: key }, [
    { $set: {
      count: { $cond: [locked, "$count", { $add: [{ $cond: [active, "$count", 0] }, 1] }] },
      reset_at: { $cond: [active, "$reset_at", now + windowMs] },
    } },
    { $set: { locked_until: { $cond: [locked, "$locked_until",
      { $cond: [{ $gt: ["$count", maxAttempts] }, lockoutMs ? now + lockoutMs : "$reset_at", 0] }] } } },
    { $set: { expiresAt: { $toDate: { $max: ["$reset_at", "$locked_until"] } } } },
  ], { upsert: true, returnDocument: "after" }) : await limits.findOne({ _id: key });
  const retryAfterSeconds = Math.max(0, Math.ceil(((row?.locked_until || 0) - now) / 1000));
  return { allowed: !retryAfterSeconds, retryAfterSeconds,
    remaining: Math.max(0, maxAttempts - (row?.reset_at > now ? row.count : 0)) };
}

async function clearRateLimit(key) {
  await (await getDb()).collection("rate_limits").deleteOne({ _id: key });
}

function extractClientIp(request) {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "local";
}

function extractBearerToken(request) {
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token || null;
}

function isAllowedOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true; // Non-browser / server-to-server requests without Origin header

  const allowed = getAllowedOrigins();
  if (allowed.includes(origin)) return true;

  const host = request.headers.get("host");
  if (host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

module.exports = {
  hashPassword,
  verifyPassword,
  signRoomToken,
  verifyRoomToken,
  checkRateLimit,
  clearRateLimit,
  extractClientIp,
  extractBearerToken,
  isAllowedOrigin,
};
