import type { ExecutionResult } from "./execution";
import type {
  IntegrityEventPayload,
  IntegrityEventRecord,
  RoomIntegritySummary,
} from "./integrity";

export type Participant = {
  id: string;
  name: string;
};

export type Signal =
  | { type: "description"; description: RTCSessionDescriptionInit }
  | { type: "candidate"; candidate: RTCIceCandidateInit };

export type RecordingAction = "request" | "allow" | "decline" | "started" | "stop";
export type RecordingMessage = {
  fromId: string;
  requestId: string;
  action: RecordingAction;
};

export type JoinResponse =
  | {
      ok: true;
      participantId: string;
      participants: Participant[];
      lastExecution: ExecutionResult | null;
      expiresAt: number;
    }
  | { ok: false; error: string };

export interface ClientToServerEvents {
  "room:join": (
    request: { roomId: string; name?: string },
    acknowledge: (response: JoinResponse) => void,
  ) => void;
  "room:signal": (request: { targetId: string; signal: Signal }) => void;
  "room:end": () => void;
  "room:recording": (request: { targetId: string; requestId: string; action: RecordingAction }) => void;
  "yjs:ready": () => void;
  "yjs:sync": (payload: ArrayBuffer | Uint8Array) => void;
  "yjs:awareness": (payload: ArrayBuffer | Uint8Array) => void;
  "code:running": (payload: { language: string }) => void;
  "code:result": (result: ExecutionResult) => void;
  "integrity:event": (payload: IntegrityEventPayload) => void;
}

export interface ServerToClientEvents {
  "room:peer-joined": (participant: Participant) => void;
  "room:recording": (message: RecordingMessage) => void;
  "room:peer-left": (participant: { id: string }) => void;
  "room:ended": (payload: { reason: "ended" | "expired"; endedAt: number; byName?: string }) => void;
  "room:signal": (message: {
    fromId: string;
    fromName: string;
    signal: Signal;
  }) => void;
  "yjs:sync": (payload: ArrayBuffer | Uint8Array) => void;
  "yjs:awareness": (payload: ArrayBuffer | Uint8Array) => void;
  "code:running": (payload: { byName: string; language: string }) => void;
  "code:result": (result: ExecutionResult) => void;
  "integrity:update": (payload: {
    event: IntegrityEventRecord;
    summary: RoomIntegritySummary;
  }) => void;
}
