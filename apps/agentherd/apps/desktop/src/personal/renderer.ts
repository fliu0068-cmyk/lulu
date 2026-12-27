import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OwnerShell } from "./OwnerShell.tsx";

const root = document.getElementById("root");
if (!root || !window.luluOwner) throw Error("Missing personal bridge");
createRoot(root).render(createElement(OwnerShell, { owner: window.luluOwner }));
