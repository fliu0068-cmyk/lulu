// Measure the actual Chromium composite at the midpoint of a two-layer fade.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const dir = fs.mkdtempSync(path.join(app.getPath("temp"), "lulu-fade-"));
app.setPath("userData", dir);
app
  .whenReady()
  .then(async () => {
    const css = fs.readFileSync(path.join(__dirname, "../src/renderer/src/pet/pet.css"), "utf8");
    const w = new BrowserWindow({
      width: 100,
      height: 100,
      show: false,
      frame: false,
      webPreferences: { backgroundThrottling: false },
    });
    const sample = '<img alt="" style="opacity:.5;background:white">';
    const html =
      "<style>" +
      css +
      '</style><body style="margin:0;background:black"><span class="lulu-motion">' +
      sample +
      sample +
      "</span></body>";
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    // A hidden window can finish navigation before Chromium has a composited frame.
    await w.webContents.executeJavaScript(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    );
    const img = await w.webContents.capturePage({ x: 30, y: 30, width: 10, height: 10 });
    const pixel = img.toBitmap().subarray(0, 4);
    console.log("Midpoint BGRA", Array.from(pixel));
    assert.equal(pixel.length, 4);
    assert.ok(
      pixel.every((v) => v >= 250),
      "overlap dimmed",
    );
  })
  .then(() => app.quit())
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
app.on("quit", () => fs.rmSync(dir, { recursive: true, force: true }));
