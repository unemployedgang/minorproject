import { redirect } from "next/navigation";
import LandingPage from "./welcome/page";
import RoomEntry from "@/components/RoomEntry";
import { currentAccount } from "@/server/account-session";
import { getReportRetentionMs } from "@/server/env";
import { getDb } from "@/server/db";

export default async function Home({ searchParams }: { searchParams: Promise<{ action?: string }> }) {
  const { action } = await searchParams;
  const account = await currentAccount();
  if (!account) {
    if (action) redirect(action === "join" ? "/login?role=interviewee" : "/login");
    return <LandingPage />;
  }
  const db = await getDb();
  const rows = await db.collection("rooms").aggregate([
    { $match: { $or: [{ interviewer_id: account.id }, { interviewee_id: account.id }] } },
    { $sort: { created_at: -1 } },
    { $lookup: { from: "users", localField: "interviewer_id", foreignField: "id", as: "host" } },
    { $lookup: { from: "users", localField: "interviewee_id", foreignField: "id", as: "guest" } },
    { $project: {
      room_id: "$id", created_at: 1, finished_at: { $ifNull: ["$ended_at", "$expires_at"] },
      role: { $cond: [{ $eq: ["$interviewer_id", account.id] }, "Interviewer", "Interviewee"] },
      status: { $cond: [{ $and: [{ $eq: ["$status", "active"] }, { $lte: ["$expires_at", Date.now()] }] }, "expired", "$status"] },
      host: { $ifNull: [{ $first: "$host.username" }, { $first: "$host.email" }] },
      guest: { $ifNull: [{ $first: "$guest.username" }, { $first: "$guest.email" }] },
    } },
  ]).toArray();
  const history = rows.map(row => ({
    id: String(row.room_id), date: new Date(Number(row.created_at)).toISOString(),
    host: String(row.host), guest: row.guest ? String(row.guest) : "Awaiting interviewee",
    reportAvailable: account.role === "interviewer" && row.role === "Interviewer" && row.status !== "active" && Number(row.finished_at) + getReportRetentionMs() > Date.now(),
    status: String(row.status), role: String(row.role),
  }));
  return <RoomEntry mode={account.role === "interviewer" ? "create" : "join"} name={account.name || account.email || "Participant"} history={history} />;
}
