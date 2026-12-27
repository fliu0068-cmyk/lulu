// The authenticated bridge owns the session. The renderer never sees a credential.
import type { ArtifactVersion } from "../../../../packages/personal-service/src/artifacts.ts";
import type { Message } from "../../../../packages/personal-service/src/types.ts";

export type { Message };

export interface PersonalIdentity {
  ownerId: string;
  deviceId: string;
  generation: number;
}

export type PersonalEvent = Message | "revoked" | "offline" | "reconnect";

export type OriginalSummary = Pick<
  ArtifactVersion,
  "artifactId" | "version" | "title" | "kind" | "length" | "conflict"
>;
export type OriginalSaveResult = "saved" | "cancelled" | "exists" | "unavailable";

export interface PersonalClient {
  typing?(active: boolean): Promise<void>;
  originals?(): Promise<readonly OriginalSummary[]>;
  saveOriginal?(artifactId: string, version: number): Promise<OriginalSaveResult>;
  identity(): Promise<PersonalIdentity>;
  history(after: number): Promise<{ messages: readonly Message[]; latest: number }>;
  send(input: { requestId: string; text: string; replyTo?: string }): Promise<void>;
  stop(requestId: string): Promise<void>;
  subscribe(listener: (event: PersonalEvent) => void): () => void;
}

declare global {
  interface Window {
    readonly luluPersonal?: PersonalClient;
  }
}
