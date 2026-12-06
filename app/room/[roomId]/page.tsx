import { redirect } from "next/navigation";
import { currentAccount } from "@/server/account-session";
import { getDb } from "@/server/db";
import RoomClient from "./RoomClient";

export default async function RoomPage({ params }: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await params;
  const account = await currentAccount();
  if (!account) redirect("/login?room=" + encodeURIComponent(roomId));
  const history = await (await getDb()).collection("rooms").findOne({ id: roomId, interviewer_id: { $type: "string" } }, { projection: { interviewer_id: 1 } });
  if (account.role === "interviewer" && history?.interviewer_id !== account.id) redirect("/");
  return <RoomClient accountId={account.id} accountRole={account.role} accountName={account.name || account.email || "Participant"} />;
}
