import { redirect } from "next/navigation";
import { currentAccount, googleEnabled } from "@/server/account-session";
import LoginForm from "./LoginForm";

export default async function LoginPage({ searchParams }: {
  searchParams: Promise<{ room?: string; error?: string; role?: string }>;
}) {
  const query = await searchParams;
  const invite = typeof query.room === "string" && /^[a-zA-Z0-9-]{8,64}$/.test(query.room);
  const destination = invite ? "/room/" + query.room : "/?action=room";
  if (await currentAccount()) redirect(destination);
  return <LoginForm destination={destination} googleEnabled={googleEnabled} initialRole={invite || query.role === "interviewee" ? "interviewee" : "interviewer"} failed={Boolean(query.error)} />;
}
