"use client";
import { useState, type FormEvent } from "react";
import { signIn } from "next-auth/react";
import Brand from "@/components/Brand";
import ThemeSwitch from "@/components/ThemeSwitch";
import type { ParticipantRole } from "@/types/integrity";

export default function LoginForm({ destination, googleEnabled, initialRole, failed }: {
  destination: string; googleEnabled: boolean; initialRole: ParticipantRole; failed: boolean;
}) {
  const [register, setRegister] = useState(false);
  const [role, setRole] = useState(initialRole);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(failed ? "Sign-in failed. Please try again." : "");
  const field = "mt-1 w-full rounded-xl border border-edge bg-panel px-3 py-2.5 text-copy";
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError("");
    try {
      if (register) {
        const response = await fetch("/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
        if (!response.ok) throw new Error((await response.json()).error || "Registration failed.");
      }
      const result = await signIn("credentials", { identifier: data.identifier || data.email, password: data.password, role, redirect: false, callbackUrl: destination });
      if (!result?.ok || result.error) throw new Error("Could not sign in. Check your details or try again later.");
      window.location.assign(destination);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed.");
      setBusy(false);
    }
  }
  async function google() {
    setBusy(true);
    setError("");
    document.cookie = "interview-login-role=" + role + "; Path=/; Max-Age=600; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
    try { await signIn("google", { callbackUrl: destination }); }
    catch { setBusy(false); setError("Google sign-in could not start. Please try again."); }
  }
  return <main className="min-h-screen bg-canvas px-5 py-8 text-copy">
    <header className="mx-auto flex max-w-4xl items-center justify-between"><Brand /><ThemeSwitch /></header>
    <section className="mx-auto my-12 max-w-md rounded-2xl border border-edge bg-panel p-7 shadow-sm">
      <h1 className="text-2xl font-bold">{register ? "Create your account" : "Sign in to Interview Room"}</h1>
      <fieldset disabled={busy} className="mt-6"><legend className="mb-2 text-sm font-semibold">Your role for this sign-in</legend>
        <div className="flex gap-4">{(["interviewer", "interviewee"] as const).map(value =>
          <label key={value} className="flex items-center gap-2 text-sm capitalize"><input type="radio" name="role" checked={role === value} onChange={() => setRole(value)} />{value}</label>
        )}</div>
      </fieldset>
      {googleEnabled && <button disabled={busy} onClick={google} className="mt-5 w-full rounded-xl border border-edge py-2.5 font-semibold">Continue with Google</button>}
      <form key={String(register)} onSubmit={submit} className="mt-5 space-y-4 text-sm">
        {register ? <><label className="block">Username<input className={field} name="username" required pattern="[A-Za-z0-9_\-]{3,40}" autoComplete="username" /></label>
          <label className="block">Email<input className={field} name="email" required type="email" autoComplete="email" /></label></>
          : <label className="block">Email or username<input className={field} name="identifier" required autoComplete="username" /></label>}
        <label className="block">Password<input className={field} type="password" name="password" required minLength={register ? 8 : undefined} autoComplete={register ? "new-password" : "current-password"} /></label>
        {error && <p role="alert" className="text-alert">{error}</p>}
        <button disabled={busy} className="w-full rounded-full bg-action py-3 font-semibold text-on-action disabled:opacity-50">{busy ? "Please wait…" : register ? "Register and sign in" : "Sign in"}</button>
      </form>
      <button disabled={busy} onClick={() => { setRegister(!register); setError(""); }} className="mt-5 text-sm font-semibold text-link">{register ? "Already registered? Sign in" : "Create an account"}</button>
    </section>
  </main>;
}
