import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  authenticateGadget,
  cleanBoard,
  confirmGadgetPairing,
  createAgent,
  createGadgetInvite,
  denyGadgetPairing,
  ForbiddenError,
  GADGET_CONTROL_TOPIC,
  type GadgetRow,
  gadgetChannel,
  gadgetPeers,
  getGadgetPairing,
  listGadgets,
  NotFoundError,
  noteGadgetUpdate,
  pollGadgetPairing,
  removeGadget,
  requestGadgetUpdate,
  sha256Hex,
  startGadgetPairing,
  touchGadget,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const PUBLIC_URL = "https://agentes.example";
const deps = () => ({ db: f.db, pubsub: f.pubsub, publicUrl: PUBLIC_URL });
const GADGET = { model: "Test board", firmware: "0.3.0" };

test("pairing a gadget: a code, the person accepts it, the gadget gets its token once", async () => {
  f = await setup({ rightHand: true });
  const started = await startGadgetPairing(deps(), GADGET, "203.0.113.30");
  expect(started.verificationUrl).toBe(`${PUBLIC_URL}/conectar-charm?code=${started.userCode}`);
  const [stored] = await f.db.select().from(schema.gadgetPairCodes);
  expect(stored?.deviceCodeHash).toBe(sha256Hex(started.deviceCode));

  expect(await pollGadgetPairing(deps(), started.deviceCode)).toEqual({ ok: false, error: "authorization_pending" });
  expect(await getGadgetPairing(deps(), started.userCode.toLowerCase())).toMatchObject({
    model: "Test board",
    firmware: "0.3.0",
  });

  const gadget = await confirmGadgetPairing(deps(), f.owner.id, f.org.id, started.userCode);
  expect(gadget).toMatchObject({ name: "Gadget Test board", firmware: "0.3.0" });

  const later = new Date(Date.now() + 5_000);
  const issued = await pollGadgetPairing({ ...deps(), now: () => later }, started.deviceCode);
  if (!issued.ok) throw new Error(`expected a token, got ${issued.error}`);
  expect(issued.token).toStartWith("agg_");
  expect(issued.org.id).toBe(f.org.id);
  // Once: the next poll gets nothing.
  expect(await pollGadgetPairing({ ...deps(), now: () => later }, started.deviceCode)).toEqual({
    ok: false,
    error: "expired_token",
  });

  const found = await authenticateGadget(f.db, issued.token);
  expect(found?.id).toBe(gadget.id);
  expect(await authenticateGadget(f.db, "agg_wrong")).toBeNull();
  expect(await listGadgets(f.db, f.owner.id, f.org.id)).toHaveLength(1);

  const audit = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, gadget.id));
  expect(audit.map((a) => a.action).sort()).toEqual(["gadget.connected", "gadget.paired"]);

  // Removing it: the token stops working at once.
  await removeGadget(deps(), f.owner.id, f.org.id, gadget.id);
  expect(await authenticateGadget(f.db, issued.token)).toBeNull();
  expect(await listGadgets(f.db, f.owner.id, f.org.id)).toHaveLength(0);
});

test("'it wasn't me' refuses the gadget; an unknown code is not found", async () => {
  f = await setup({ rightHand: true });
  const started = await startGadgetPairing(deps(), GADGET, "203.0.113.31");
  await denyGadgetPairing(deps(), f.owner.id, started.userCode);
  expect(await pollGadgetPairing(deps(), started.deviceCode)).toEqual({ ok: false, error: "access_denied" });
  await expect(confirmGadgetPairing(deps(), f.owner.id, f.org.id, "ZZZZZZ")).rejects.toThrow(NotFoundError);
});

test("a gadget talks to the agents its person may talk to, the right hand first, each in their own DM", async () => {
  f = await setup({ rightHand: true });
  const started = await startGadgetPairing(deps(), GADGET, "203.0.113.32");
  await confirmGadgetPairing(deps(), f.owner.id, f.org.id, started.userCode);
  const issued = await pollGadgetPairing({ ...deps(), now: () => new Date(Date.now() + 5_000) }, started.deviceCode);
  if (!issued.ok) throw new Error(issued.error);
  const gadget = await authenticateGadget(f.db, issued.token);
  if (!gadget) throw new Error("no gadget");

  const peers = await gadgetPeers(f.db, gadget);
  expect(peers[0]?.rightHand).toBe(true);
  expect(peers.map((p) => p.agentId)).toContain(f.agent.id);

  const lodi = await gadgetChannel(f.db, gadget, peers[0]?.agentId ?? "");
  const other = await gadgetChannel(f.db, gadget, f.agent.id);
  expect(lodi.channelId).not.toBe(other.channelId);
  // The same DM the app opens: asking again gives the same conversation.
  expect((await gadgetChannel(f.db, gadget, f.agent.id)).channelId).toBe(other.channelId);

  // An agent outside its list is refused.
  await expect(gadgetChannel(f.db, gadget, "00000000-0000-0000-0000-000000000000")).rejects.toThrow(NotFoundError);
});

test("Atualizar in the app: only a connected gadget of one's own, sent to its socket, followed until it is back", async () => {
  f = await setup({ rightHand: true });
  const started = await startGadgetPairing(deps(), GADGET, "203.0.113.31");
  const gadget = await confirmGadgetPairing(deps(), f.owner.id, f.org.id, started.userCode);
  const sent: unknown[] = [];
  f.pubsub.subscribe(GADGET_CONTROL_TOPIC, (event) => void sent.push(event));

  // Never heard from: not connected, nothing is sent.
  await expect(requestGadgetUpdate(deps(), f.owner.id, f.org.id, gadget.id, "0.4.0")).rejects.toMatchObject({
    code: "gadget.offline",
  });
  // Someone else's gadget is not found.
  await touchGadget(f.db, gadget.id, {});
  await expect(
    requestGadgetUpdate(deps(), (await addMember(f.db, f.org.id, "member", "bia")).id, f.org.id, gadget.id, "0.4.0"),
  ).rejects.toBeInstanceOf(NotFoundError);

  await requestGadgetUpdate(deps(), f.owner.id, f.org.id, gadget.id, "0.4.0");
  await Bun.sleep(10);
  expect(sent).toContainEqual({ type: "gadget.update", gadgetId: gadget.id, version: "0.4.0" });
  let [view] = await listGadgets(f.db, f.owner.id, f.org.id);
  expect(view).toMatchObject({ online: true, update: { state: "asked", version: "0.4.0" } });

  // The gadget's own report keeps the version asked for.
  noteGadgetUpdate(gadget.id, { state: "failed", version: "", text: "Bateria baixa" });
  [view] = await listGadgets(f.db, f.owner.id, f.org.id);
  expect(view?.update).toMatchObject({ state: "failed", version: "0.4.0", text: "Bateria baixa" });

  // Back on the new version: the update is over.
  await touchGadget(f.db, gadget.id, { firmware: "0.4.0" });
  [view] = await listGadgets(f.db, f.owner.id, f.org.id);
  expect(view?.update).toBeNull();
  const audit = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "gadget.update_requested"));
  expect(audit).toHaveLength(1);
});

test("a gadget's board: what its firmware names, the first board when it named none", async () => {
  f = await setup({ rightHand: true });
  const started = await startGadgetPairing(deps(), GADGET, "203.0.113.32");
  await confirmGadgetPairing(deps(), f.owner.id, f.org.id, started.userCode);
  await pollGadgetPairing(deps(), started.deviceCode);
  let [view] = await listGadgets(f.db, f.owner.id, f.org.id);
  // Paired before its firmware said its board: the board every gadget had then.
  expect(view?.board).toBe("waveshare-154");
  const id = view?.id ?? "";

  await touchGadget(f.db, id, { board: "spotpear-154-muma" });
  [view] = await listGadgets(f.db, f.owner.id, f.org.id);
  expect(view?.board).toBe("spotpear-154-muma");

  // A name that is no board's is not stored: the last good one stays.
  await touchGadget(f.db, id, { board: "../other" });
  [view] = await listGadgets(f.db, f.owner.id, f.org.id);
  expect(view?.board).toBe("spotpear-154-muma");
  expect(cleanBoard("Spotpear")).toBe("");
  expect(cleanBoard(42)).toBe("");
});

test("two people in one workspace: each gadget lists only the agents its own person may talk to", async () => {
  f = await setup({ rightHand: true });
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  // Dev answers only to Ana, Duda only to Bia, Suporte to everyone.
  await f.db.update(schema.agents).set({ audienceMode: "owner" }).where(eq(schema.agents.id, f.agent.id));
  const duda = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Duda", handle: "duda", role: "Água", instructions: "Answer briefly.", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  await f.db
    .update(schema.agents)
    .set({ ownerUserId: bia.id, audienceMode: "owner" })
    .where(eq(schema.agents.id, duda.id));
  const support = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    {
      name: "Suporte",
      handle: "suporte",
      role: "Help",
      instructions: "Answer briefly.",
      credentialId: f.credential.id,
    },
    { model: "claude-sonnet-5-5" },
  );
  await f.db.update(schema.agents).set({ audienceMode: "everyone" }).where(eq(schema.agents.id, support.id));

  const pair = async (userId: string, ip: string) => {
    const started = await startGadgetPairing(deps(), GADGET, ip);
    const g = await confirmGadgetPairing(deps(), userId, f.org.id, started.userCode);
    const [row] = await f.db.select().from(schema.gadgets).where(eq(schema.gadgets.id, g.id));
    return row as GadgetRow;
  };
  const anas = await pair(f.owner.id, "203.0.113.50");
  const anas2 = await pair(f.owner.id, "203.0.113.51"); // a person may have more than one
  const bias = await pair(bia.id, "203.0.113.52");

  const names = async (g: GadgetRow) => {
    const peers = await gadgetPeers(f.db, g);
    return {
      agents: peers.filter((p) => !p.rightHand).map((p) => p.name),
      rightHand: peers.filter((p) => p.rightHand),
    };
  };
  const ana = await names(anas);
  const ana2 = await names(anas2);
  const b = await names(bias);
  expect(ana.agents).toEqual(["Dev", "Suporte"]);
  expect(ana2.agents).toEqual(["Dev", "Suporte"]);
  expect(b.agents).toEqual(["Duda", "Suporte"]);
  // One right hand for the workspace (ADR 0137), each person in a conversation of their own with it.
  expect(ana.rightHand).toHaveLength(1);
  expect(b.rightHand.map((p) => p.agentId)).toEqual(ana.rightHand.map((p) => p.agentId));
  const lodi = ana.rightHand[0]?.agentId ?? "";
  expect((await gadgetChannel(f.db, bias, lodi)).channelId).not.toBe((await gadgetChannel(f.db, anas, lodi)).channelId);

  // Talking to an agent that isn't hers is refused; her own goes to her DM, never Ana's.
  await expect(gadgetChannel(f.db, bias, f.agent.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(gadgetChannel(f.db, anas, duda.id)).rejects.toBeInstanceOf(NotFoundError);
  const biaSupport = await gadgetChannel(f.db, bias, support.id);
  const anaSupport = await gadgetChannel(f.db, anas, support.id);
  expect(biaSupport.channelId).not.toBe(anaSupport.channelId);
  // Ana's two gadgets share her conversation with an agent.
  expect((await gadgetChannel(f.db, anas2, support.id)).channelId).toBe(anaSupport.channelId);
});

test("an invitation: the Charm sends it, its person alone is notified to accept, and it works once", async () => {
  f = await setup({ rightHand: true });
  const invite = await createGadgetInvite(deps(), f.owner.id, f.org.id);
  expect(invite.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const [kept] = await f.db.select().from(schema.gadgetInvites);
  expect(kept?.codeHash).toBe(sha256Hex(invite.code.replace("-", "")));

  // The install page writes it as typed; the Charm sends it with its request for a code.
  const started = await startGadgetPairing(deps(), { ...GADGET, invite: invite.code.toLowerCase() }, "203.0.113.40");
  expect(started).toMatchObject({ invite: "asked", askedName: f.owner.name.split(" ")[0] });
  const asked = () =>
    f.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "gadget_pair_request"));
  const [notice] = await asked();
  if (!notice) throw new Error("no notification for the invitation's person");
  expect(notice).toMatchObject({ userId: f.owner.id, orgId: f.org.id, waiting: true, doneAt: null });
  expect((notice.latest as { title?: string }).title?.replace("·", "")).toBe(started.userCode);

  // The confirm page names the invitation's workspace to its person only.
  expect((await getGadgetPairing(deps(), started.userCode, f.owner.id)).invitedOrgId).toBe(f.org.id);
  const other = await addMember(f.db, f.org.id, "member", "bia");
  expect((await getGadgetPairing(deps(), started.userCode, other.id)).invitedOrgId).toBeNull();
  // Someone else can't accept it, even in the same workspace.
  await expect(confirmGadgetPairing(deps(), other.id, f.org.id, started.userCode)).rejects.toBeInstanceOf(
    ForbiddenError,
  );

  await confirmGadgetPairing(deps(), f.owner.id, f.org.id, started.userCode);
  expect((await asked())[0]?.doneAt).not.toBeNull();

  // Once: a second Charm with the same invitation is told so and shows its QR code.
  const again = await startGadgetPairing(deps(), { ...GADGET, invite: invite.code }, "203.0.113.40");
  expect(again).toMatchObject({ invite: "invalid" });
  expect(await asked()).toHaveLength(1);
});

test("an invitation's request ends with its code: refused, or never answered", async () => {
  f = await setup({ rightHand: true });
  const denied = await startGadgetPairing(
    deps(),
    { ...GADGET, invite: (await createGadgetInvite(deps(), f.owner.id, f.org.id)).code },
    "203.0.113.41",
  );
  await denyGadgetPairing(deps(), f.owner.id, denied.userCode);
  const expired = await startGadgetPairing(
    deps(),
    { ...GADGET, invite: (await createGadgetInvite(deps(), f.owner.id, f.org.id)).code },
    "203.0.113.41",
  );
  const later = new Date(Date.now() + 11 * 60_000);
  expect(await pollGadgetPairing({ ...deps(), now: () => later }, expired.deviceCode)).toEqual({
    ok: false,
    error: "expired_token",
  });
  const rows = await f.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.kind, "gadget_pair_request"));
  expect(rows).toHaveLength(2);
  expect(rows.every((r) => r.doneAt !== null)).toBe(true);
});

test("invitations: an expired one is invalid, and one person holds a few at a time", async () => {
  f = await setup({ rightHand: true });
  const invite = await createGadgetInvite(deps(), f.owner.id, f.org.id);
  const late = new Date(Date.now() + 31 * 60_000);
  expect(
    await startGadgetPairing({ ...deps(), now: () => late }, { ...GADGET, invite: invite.code }, "203.0.113.42"),
  ).toMatchObject({ invite: "invalid" });
  for (let i = 0; i < 4; i++) await createGadgetInvite(deps(), f.owner.id, f.org.id);
  await expect(createGadgetInvite(deps(), f.owner.id, f.org.id)).rejects.toMatchObject({
    code: "gadget.too_many_invites",
  });
});
