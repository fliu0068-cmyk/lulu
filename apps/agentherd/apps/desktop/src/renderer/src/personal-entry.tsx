import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PersonalConversation } from "./PersonalConversation.tsx";
import { createPersonalStore } from "./personal-store.ts";

/** Only a preloaded, device-bound client selects this entry. URL parameters cannot opt in. */
export function mountPersonal(id: "root" | "pet"): boolean {
  const client = window.luluPersonal;
  if (client === undefined) return false;
  const root = document.getElementById(id);
  if (root === null) throw new Error(`missing #${id}`);
  const session = createPersonalStore(client);
  createRoot(root).render(
    <StrictMode>
      <PersonalConversation session={session} />
    </StrictMode>,
  );
  return true;
}
