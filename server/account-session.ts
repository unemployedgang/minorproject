import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { getServerSession, type NextAuthOptions } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import { checkRateLimit, extractBearerToken, verifyRoomToken, verifyPassword } from "./auth";
import { getDb } from "./db";
import type { ParticipantRole } from "@/types/integrity";

export function isRole(value: unknown): value is ParticipantRole {
  return value === "interviewer" || value === "interviewee";
}

export const googleEnabled = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

export const authOptions: NextAuthOptions = {
  pages: { signIn: "/login", error: "/login" },
  session: { strategy: "jwt" },
  providers: [
    ...(googleEnabled ? [Google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    })] : []),
    Credentials({
      credentials: { identifier: {}, password: {}, role: {} },
      async authorize(input) {
        const identifier = input?.identifier?.trim().toLowerCase();
        if (!identifier || identifier.length > 254 || !input?.password || Buffer.byteLength(input.password) > 72 || !isRole(input.role)) return null;
        if (!(await checkRateLimit({ key: "login:" + identifier, maxAttempts: 20, windowMs: 600000 })).allowed) return null;
        const db = await getDb();
        const row = await db.collection("users").findOne({ $or: [{ usernameKey: identifier }, { credentialEmail: identifier }] });
        if (!row || typeof row.password_hash !== "string" || !await verifyPassword(input.password, row.password_hash)) return null;
        return { id: String(row.id), name: String(row.username), email: String(row.email), role: input.role };
      },
    }),
  ],
  callbacks: {
    async signIn({ account, profile }) {
      if (account?.provider !== "google") return true;
      return (profile as { email_verified?: boolean })?.email_verified === true &&
        isRole((await cookies()).get("interview-login-role")?.value);
    },
    async jwt({ token, account, user }) {
      if (account?.provider === "google") {
        const db = await getDb();
        const identity = await db.collection("users").findOneAndUpdate({ google_subject: account.providerAccountId },
          { $set: { email: user.email!.toLowerCase() }, $setOnInsert: { id: randomUUID() } },
          { upsert: true, returnDocument: "after" });
        token.sub = identity!.id;
        token.role = (await cookies()).get("interview-login-role")?.value;
      } else if (user) {
        token.role = user.role;
      }
      return token;
    },
    async session({ session, token }) {
      if (token.sub && isRole(token.role)) {
        session.user.id = token.sub;
        session.user.role = token.role;
      }
      return session;
    },
  },
};

export async function currentAccount() {
  const session = await getServerSession(authOptions);
  return session?.user?.id && isRole(session.user.role) ? session.user : null;
}


export async function authenticatedRoomToken(request: Request) {
  const auth = verifyRoomToken(extractBearerToken(request));
  if (!auth) return null;
  const account = await currentAccount();
  return account?.id === auth.participantId && account.role === auth.role ? auth : null;
}
