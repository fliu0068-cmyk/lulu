import { contextBridge, ipcRenderer } from "electron";
import type { PersonalEvent } from "../shared/personal.ts";
import { rendererClient } from "./bridge.ts";

contextBridge.exposeInMainWorld(
  "luluPersonal",
  rendererClient(
    (call) => ipcRenderer.invoke("personal:request", call),
    (listener) => {
      const receive = (_event: unknown, value: PersonalEvent) => listener(value);
      ipcRenderer.on("personal:event", receive);
      return () => {
        ipcRenderer.removeListener("personal:event", receive);
      };
    },
  ),
);
