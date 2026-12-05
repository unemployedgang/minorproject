import LandingPage from "./welcome/page";
import RoomEntry from "@/components/RoomEntry";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ action?: string }>;
}) {
  const { action } = await searchParams;
  if (action === "create" || action === "join")
    return <RoomEntry mode={action} />;
  return <LandingPage />;
}
