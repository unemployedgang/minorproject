import type { DefaultSession } from "next-auth";
import type { ParticipantRole } from "./integrity";

declare module "next-auth" {
  interface Session {
    user: NonNullable<DefaultSession["user"]> & { id: string; role: ParticipantRole };
  }
  interface User { role?: ParticipantRole }
}

