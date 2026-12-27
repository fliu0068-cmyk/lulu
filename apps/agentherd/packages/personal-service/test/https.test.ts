import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as tlsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PersonalService, pairDevice, personalClient, personalHttps } from "../src/run.ts";

// A disposable self-signed leaf is trusted by this test client alone. Never disable TLS verification.
test("real TLS loopback with an isolated leaf: pairing, pinned version, chat and revocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "lulu-tls-"));
  const service = new PersonalService({ path: ":memory:", conversation: async () => "本地回复" });
  let server: ReturnType<typeof personalHttps> | undefined;
  try {
    writeFileSync(
      join(root, "local.cnf"),
      `[req]
distinguished_name=dn
prompt=no
x509_extensions=local
[dn]
CN=localhost
[local]
subjectAltName=DNS:localhost
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
`,
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-config",
        "local.cnf",
        "-keyout",
        "leaf.key",
        "-out",
        "leaf.crt",
      ],
      { cwd: root, stdio: "ignore", timeout: 5000 },
    );
    const cert = readFileSync(join(root, "leaf.crt"));
    const origin = "https://localhost";
    server = personalHttps(origin, service.devices, {
      key: readFileSync(join(root, "leaf.key")),
      cert,
    });
    const local = server;
    await new Promise<void>((resolve, reject) => {
      local.once("error", reject);
      local.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing test address");
    const port = async (req: Request) => {
      const body = await req.text();
      return new Promise<Response>((resolve, reject) => {
        const send = tlsRequest(
          {
            host: "127.0.0.1",
            port: address.port,
            servername: "localhost",
            path: new URL(req.url).pathname,
            headers: { ...Object.fromEntries(req.headers), host: "localhost" },
            method: "POST",
            ca: cert,
            agent: false,
            signal: req.signal,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (data) => chunks.push(Buffer.from(data)));
            res.on("end", () =>
              resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })),
            );
          },
        );
        send.on("error", reject);
        send.end(body);
      });
    };
    const session = await pairDevice(origin, service.devices.invite("owner"), port);
    const client = personalClient(origin, session.token, port);
    await client.send({ requestId: "m1", text: "提问" });
    await service.idle("owner");
    const page = await client.history(0);
    expect(page.messages.map((m) => m.text)).toEqual(["提问", "本地回复"]);
    const version = service.artifacts.save("owner", {
      requestId: "a",
      sourceMessage: page.messages[1].id,
      title: "draft",
      kind: "document",
      bytes: Buffer.from("body"),
    });
    const download = () =>
      port(
        new Request(origin + "/v1/original", {
          method: "POST",
          headers: {
            authorization: `Bearer ${session.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ artifactId: version.artifactId, version: 1 }),
        }),
      );
    expect(await (await download()).text()).toBe("body");
    service.devices.revoke("owner", session.deviceId);
    await expect(client.history(0)).rejects.toThrow("revoked");
    expect((await download()).status).toBe(401);
  } finally {
    if (server?.listening) {
      const active = server;
      await new Promise<void>((resolve) => {
        active.close(() => resolve());
        active.closeAllConnections();
      });
    }
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);
