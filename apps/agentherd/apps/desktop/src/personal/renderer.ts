import { mountPersonal } from "../renderer/src/personal-entry.tsx";

if (!mountPersonal("root")) throw Error("Missing personal bridge");
