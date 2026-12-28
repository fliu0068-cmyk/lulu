import { mountPersonal } from "./personal-entry.tsx";

if (!mountPersonal("root")) void import("./management.tsx");
