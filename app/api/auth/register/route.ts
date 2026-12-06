import { MongoServerError } from "mongodb";
import { randomUUID } from "node:crypto";
import { getDb } from "@/server/db";
import { checkRateLimit, extractClientIp, hashPassword, isAllowedOrigin } from "@/server/auth";

export async function POST(request: Request) {
  if (!isAllowedOrigin(request)) return Response.json({ error: "Origin not allowed." }, { status: 403 });
  if (!(await checkRateLimit({ key: "register:" + extractClientIp(request), maxAttempts: 12, windowMs: 600000 })).allowed)
    return Response.json({ error: "Too many attempts. Try again later." }, { status: 429 });
  const input = await request.json().catch(() => null);
  const username = typeof input?.username === "string" ? input.username.trim() : "";
  const email = typeof input?.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!/^[a-z0-9_-]{3,40}$/i.test(username) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
    return Response.json({ error: "Enter a valid email and a username of 3–40 letters, numbers, underscores or hyphens." }, { status: 400 });
  if (typeof input.password !== "string" || input.password.length < 8 || Buffer.byteLength(input.password) > 72)
    return Response.json({ error: "Use a password of at least 8 characters and at most 72 bytes." }, { status: 400 });
  const hash = await hashPassword(input.password);
  try {
    const db = await getDb();
    await db.collection("users").insertOne({ id: randomUUID(), username, usernameKey: username.toLowerCase(),
      email, credentialEmail: email, password_hash: hash });
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
    return Response.json({ error: "That username or email is already registered." }, { status: 409 });
  }
  return Response.json({ ok: true }, { status: 201 });
}

