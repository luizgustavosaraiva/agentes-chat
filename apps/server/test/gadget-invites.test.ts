import { afterEach, expect, test } from "bun:test";
import { installPageOf } from "../src/routes/gadgets";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

test("Connect a Charm: an invitation with this server and the install page that writes both in", async () => {
  t = await createTestServer({ env: { GADGET_FIRMWARE_REPO: "Example/agentes-charm" } });
  const b = browser(t);
  await signUp(b, "ana@example.com");
  const { orgId } = await seedOrg(b);
  const res = await b(`/api/app/organizations/${orgId}/gadgets/invites`, { json: {} });
  expect(res.status).toBe(201);
  const invite = (await res.json()) as { code: string; server: string; installUrl: string; expiresAt: string };
  expect(invite.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  expect(invite.server).toBe(t.config.PUBLIC_URL);
  const page = new URL(invite.installUrl);
  expect(page.origin + page.pathname).toBe("https://example.github.io/agentes-charm/");
  expect(page.searchParams.get("servidor")).toBe(t.config.PUBLIC_URL);
  expect(page.searchParams.get("convite")).toBe(invite.code);

  // The Charm sends it with its request for a code, on the public route, and is told whom it asked.
  const pair = await t.app.request("/api/gadgets/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "Test", firmware: "0.18.0", invite: invite.code }),
  });
  expect(await pair.json()).toMatchObject({ invite: "asked" });
  // Someone signed out can't make one.
  expect((await t.app.request(`/api/app/organizations/${orgId}/gadgets/invites`, { method: "POST" })).status).not.toBe(
    201,
  );
});

test("the install page: the firmware's repository on GitHub Pages; none when the server names no repository", () => {
  expect(installPageOf({}, "https://a.example", "K7Q4-ZP3M")).toBeNull();
  expect(installPageOf({ GADGET_FIRMWARE_REPO: "Owner/charm" }, "https://a.example", "K7Q4-ZP3M")).toBe(
    "https://owner.github.io/charm/?servidor=https%3A%2F%2Fa.example&convite=K7Q4-ZP3M",
  );
});
