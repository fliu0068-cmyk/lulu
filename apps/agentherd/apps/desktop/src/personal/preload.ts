import { contextBridge, ipcRenderer } from "electron";
import type { PersonalIpcEvent } from "../shared/personal.ts";
import type { OwnerBridge, OwnerState } from "../shared/personal-owner.ts";
import { rendererClient } from "./bridge.ts";

const owner: OwnerBridge = {
  read: () => ipcRenderer.invoke("personal:read"),
  act: (scope, action) => ipcRenderer.invoke("personal:act", scope, action),
  watch(listener) {
    const receive = (_event: unknown, state: OwnerState) => listener(state);
    ipcRenderer.on("personal:state", receive);
    return () => {
      ipcRenderer.removeListener("personal:state", receive);
    };
  },
  chat: (scope) =>
    rendererClient(
      (call) => ipcRenderer.invoke("personal:request", scope, call),
      (listener) => {
        const receive = (_event: unknown, source: number, event: PersonalIpcEvent) => {
          if (source === scope) listener(event);
        };
        ipcRenderer.on("personal:event", receive);
        return () => {
          ipcRenderer.removeListener("personal:event", receive);
        };
      },
    ),
};
contextBridge.exposeInMainWorld("luluOwner", Object.freeze(owner));
