// Electron side of desktop-live.mjs. Smoke-test the real pet, then let the Node
// process exercise the Unix socket, as the separate Weixin listener would.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { HOME, AGENTHERD_HOME } = process.env;
assert.match(HOME, /^\/tmp\/lu-wx-ui-\w+$/);
assert.equal(AGENTHERD_HOME, path.join(HOME, "profile"));
app.setAppPath(path.resolve(__dirname, "../../../apps/agentherd/apps/desktop"));

async function run() {
	await import("../../../apps/agentherd/apps/desktop/out/main/index.js");
	const stop = path.join(HOME, "quit");
	const deadline = Date.now() + 175000;
	let ready = false;
	while (!fs.existsSync(stop)) {
		if (Date.now() > deadline) throw Error("test deadline");
		if (!ready) {
			const win = BrowserWindow.getAllWindows().find(
				(w) => w.webContents.getURL().endsWith("/pet.html") && w.isVisible(),
			);
			if (win && !win.webContents.isLoading()) {
				const status = await win.webContents.executeJavaScript(
					"window.agentherd.host.status()",
				);
				assert.equal(status.home, AGENTHERD_HOME);
				assert.equal(status.mode, "observe");
				if (status.channel.local && status.channel.connected) {
					fs.writeFileSync(path.join(HOME, "ready"), "ok");
					ready = true;
				}
			}
		}
		await sleep(200);
	}
}
run()
	.catch((error) => {
		console.error("Isolated desktop failed", error.name);
		process.exitCode = 1;
	})
	.finally(() => app.quit());
