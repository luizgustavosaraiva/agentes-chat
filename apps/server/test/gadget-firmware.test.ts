import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, schema } from "@agenteschat/db";
import { confirmGadgetPairing, pollGadgetPairing, startGadgetPairing, touchGadget } from "@agenteschat/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
let dir = "";
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** A firmware file the way the build makes one: its board's name inside it. */
const image = (board: string, size: number) => {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(`AGBOARD=${board}\0`), 100);
  return bytes;
};

async function pairedGadget() {
  const b = browser(t);
  await signUp(b, "ana@example.com");
  const { orgId } = await seedOrg(b);
  const [user] = await t.db.select().from(schema.users).where(eq(schema.users.email, "ana@example.com"));
  const deps = { db: t.db, pubsub: t.adapters.pubsub, publicUrl: t.config.PUBLIC_URL };
  const started = await startGadgetPairing(deps, { model: "Test", firmware: "0.16.0" }, "203.0.113.40");
  if (!user) throw new Error("no user");
  const gadget = await confirmGadgetPairing(deps, user.id, orgId, started.userCode);
  const polled = (await pollGadgetPairing(deps, started.deviceCode)) as { token?: string };
  return { b, orgId, gadgetId: gadget.id, token: polled.token ?? "" };
}

const offer = (token: string, query = "") =>
  t.app.request(`/api/gadgets/firmware${query}`, { headers: { authorization: `Bearer ${token}` } });

test("each board is offered the firmware built for it, never another board's", async () => {
  dir = await mkdtemp(join(tmpdir(), "gadget-fw-"));
  await writeFile(join(dir, "ws.bin"), image("waveshare-154", 4096));
  await writeFile(join(dir, "muma.bin"), image("spotpear-154-muma", 2048));
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({
      version: "0.17.0",
      notes: "Placas",
      boards: { "waveshare-154": "ws.bin", "spotpear-154-muma": "muma.bin" },
    }),
  );
  t = await createTestServer({ env: { GADGET_FIRMWARE_DIR: dir } });
  const { b, orgId, gadgetId, token } = await pairedGadget();

  // Named no board yet: the first board's file.
  expect(await (await offer(token)).json()).toMatchObject({ version: "0.17.0", size: 4096 });
  // It names its board when it asks.
  expect(await (await offer(token, "?board=spotpear-154-muma")).json()).toMatchObject({ size: 2048 });
  // Or once, in its hello: then every answer is its board's, the file too.
  await touchGadget(t.db, gadgetId, { board: "spotpear-154-muma" });
  expect(await (await offer(token)).json()).toMatchObject({ size: 2048 });
  const file = await t.app.request("/api/gadgets/firmware/file", { headers: { authorization: `Bearer ${token}` } });
  expect((await file.arrayBuffer()).byteLength).toBe(2048);
  // A board with no file gets none.
  expect((await offer(token, "?board=other-board")).status).toBe(204);

  // The app shows each gadget the version for its own board.
  const list = (await (await b(`/api/app/organizations/${orgId}/gadgets`)).json()) as {
    gadgets: { board: string; offer: { version: string } | null }[];
  };
  expect(list.gadgets[0]).toMatchObject({ board: "spotpear-154-muma", offer: { version: "0.17.0" } });
});

test("a file built for another board is not offered", async () => {
  dir = await mkdtemp(join(tmpdir(), "gadget-fw-"));
  await writeFile(join(dir, "muma.bin"), image("spotpear-154-muma", 2048));
  // A mistake in the manifest: the Waveshare would get the muma's file.
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({ version: "0.17.0", boards: { "waveshare-154": "muma.bin" } }),
  );
  t = await createTestServer({ env: { GADGET_FIRMWARE_DIR: dir } });
  const { token } = await pairedGadget();
  expect((await offer(token)).status).toBe(204);
});

test("the first manifest, one file and no boards, is the first board's", async () => {
  dir = await mkdtemp(join(tmpdir(), "gadget-fw-"));
  await writeFile(join(dir, "old.bin"), new Uint8Array(1024));
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ version: "0.16.1", file: "old.bin" }));
  t = await createTestServer({ env: { GADGET_FIRMWARE_DIR: dir } });
  const { gadgetId, token } = await pairedGadget();
  expect(await (await offer(token)).json()).toMatchObject({ version: "0.16.1", size: 1024 });
  await touchGadget(t.db, gadgetId, { board: "spotpear-154-muma" });
  expect((await offer(token)).status).toBe(204);
});

/** A fake GitHub with one release of the firmware repository: its manifest and one file per board. */
function fakeGitHub(release: { version: string; body?: string; files: Record<string, Uint8Array> }) {
  let calls = 0;
  let down = false;
  const http = (async (input: string | URL | Request) => {
    const url = String(input);
    calls++;
    if (down) return new Response("", { status: 503 });
    if (url.endsWith("/releases/latest"))
      return Response.json({
        tag_name: `v${release.version}`,
        body: release.body ?? "",
        assets: ["manifest.json", ...Object.keys(release.files)].map((name) => ({
          name,
          browser_download_url: `https://github.example/dl/${name}`,
        })),
      });
    const name = url.split("/").pop() ?? "";
    if (name === "manifest.json")
      return Response.json({
        version: release.version,
        notes: "Novidades",
        boards: Object.fromEntries(Object.keys(release.files).map((f) => [f.replace(/\.bin$/, ""), f])),
      });
    const bytes = release.files[name];
    return bytes ? new Response(bytes) : new Response("", { status: 404 });
  }) as typeof fetch;
  return {
    http,
    calls: () => calls,
    setDown: (v: boolean) => {
      down = v;
    },
  };
}

test("the newest release of the firmware repository is offered, read once and checked by its board", async () => {
  const { createFirmwareSource } = await import("../src/gadget-firmware");
  const now = 1_000_000;
  const gh = fakeGitHub({
    version: "0.17.10",
    body: "Mais fôlego\nmin-version: 0.17.9",
    files: { "waveshare-154.bin": image("waveshare-154", 4096), "spotpear-154-muma.bin": image("waveshare-154", 2048) },
  });
  const source = createFirmwareSource({ repo: "owner/charm", fetch: gh.http, now: () => now });
  const ws = await source.newest("waveshare-154");
  expect(ws).toMatchObject({ version: "0.17.10", notes: "Novidades", minVersion: "0.17.9" });
  expect(ws?.bytes.byteLength).toBe(4096);
  // A file that names another board is never offered.
  expect(await source.newest("spotpear-154-muma")).toBeNull();
  // Older than `min-version`: the offer says it matters.
  expect(await source.offer("waveshare-154", "0.17.8")).toMatchObject({ version: "0.17.10", important: true });
  expect(await source.offer("waveshare-154", "0.17.9")).toMatchObject({ important: false });
  // Read again only after its 10 minutes.
  const calls = gh.calls();
  await source.newest("waveshare-154");
  expect(gh.calls()).toBe(calls);
  expect(await source.latestVersion()).toBe("0.17.10");
});

test("when GitHub doesn't answer, the folder is offered", async () => {
  const { createFirmwareSource } = await import("../src/gadget-firmware");
  dir = await mkdtemp(join(tmpdir(), "gadget-fw-"));
  await writeFile(join(dir, "ws.bin"), image("waveshare-154", 1024));
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({ version: "0.17.0", boards: { "waveshare-154": "ws.bin" } }),
  );
  const gh = fakeGitHub({ version: "0.17.10", files: {} });
  gh.setDown(true);
  const warned: string[] = [];
  const source = createFirmwareSource({
    dir,
    repo: "owner/charm",
    fetch: gh.http,
    log: { warn: (msg) => warned.push(msg) },
  });
  expect(await source.newest("waveshare-154")).toMatchObject({ version: "0.17.0" });
  expect(await source.latestVersion()).toBeNull();
  expect(warned).toHaveLength(1);
});

test("a new version is in its person's inbox once, and done when the Charm runs it", async () => {
  const { notifyGadgetUpdates, settleGadgetUpdate } = await import("@agenteschat/engine");
  t = await createTestServer({});
  const { orgId, gadgetId } = await pairedGadget();
  await touchGadget(t.db, gadgetId, { firmware: "0.17.9", board: "waveshare-154" });
  const deps = { db: t.db, pubsub: t.adapters.pubsub };
  let version = "0.17.10";
  const offerOf = async (_board: string, running: string) =>
    running === version ? null : { version, notes: "Novidades", important: false };
  const open = () =>
    t.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.kind, "gadget_update"))
      .then((rows) => rows.filter((r) => !r.doneAt));

  expect(await notifyGadgetUpdates(deps, offerOf)).toBe(1);
  // Said again (a restart, another replica): nothing new.
  expect(await notifyGadgetUpdates(deps, offerOf)).toBe(0);
  expect((await open()).map((r) => (r.latest as { title?: string }).title)).toEqual(["0.17.10"]);
  // A newer one replaces it.
  version = "0.17.11";
  expect(await notifyGadgetUpdates(deps, offerOf)).toBe(1);
  expect((await open()).map((r) => (r.latest as { title?: string }).title)).toEqual(["0.17.11"]);
  // The Charm installed it.
  await settleGadgetUpdate(deps, { id: gadgetId, orgId });
  expect(await open()).toHaveLength(0);
});
