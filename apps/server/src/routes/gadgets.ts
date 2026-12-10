import { limitIp } from "@agenteschat/adapters";
import {
  authenticateGadget,
  cleanBoard,
  confirmGadgetPairing,
  createGadgetInvite,
  denyGadgetPairing,
  GADGET_FIRST_BOARD,
  GadgetCodeLimitError,
  gadgetBoard,
  getGadgetPairing,
  listGadgets,
  pollGadgetPairing,
  removeGadget,
  requestGadgetScreen,
  requestGadgetUpdate,
  startGadgetPairing,
} from "@agenteschat/engine";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { firmwareSourceOf } from "../gadget-firmware";
import { requestIp, requestLimitIp } from "../http/client-ip";
import { apiError, errorResponse } from "../http/errors";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
} from "./app/context";

const tags = ["Gadgets"];

const UserCode = z.string().min(6).max(16).openapi({ example: "K7Q4ZP" });

const GadgetFirmwareOffer = z
  .object({
    version: z.string(),
    notes: z.string(),
    /** The gadget runs a version older than the release's `min-version`: updating matters (ADR 0294). */
    important: z.boolean().optional(),
  })
  .nullable()
  .openapi("GadgetFirmwareOffer");

const Gadget = z
  .object({
    id: z.uuid(),
    name: z.string(),
    model: z.string(),
    firmware: z.string(),
    board: z.string(),
    /** The newest firmware this server offers for this gadget's board (in the list of gadgets). */
    offer: GadgetFirmwareOffer.optional(),
    lastSeenAt: z.string().nullable(),
    createdAt: z.string(),
    online: z.boolean(),
    update: z
      .object({
        state: z.enum(["asked", "installing", "busy", "failed"]),
        version: z.string(),
        text: z.string(),
        at: z.string(),
      })
      .nullable(),
  })
  .openapi("Gadget");

const PairStart = { limit: 10, windowMs: 60_000 };
const PairPoll = { limit: 60, windowMs: 60_000 };
/** Codes are short: looking one up, accepting and denying share one budget per person. */
const PairCodeUser = { limit: 30, windowMs: 10 * 60_000 };

/**
 * What a gadget calls with no session: it asks for a pairing code and polls for its token (rate limited per
 * address). The gadget's own socket (`/api/gadgets/connect`) lives in `Bun.serve` (`realtime/gadgets.ts`).
 */
export function registerGadgetPublicRoutes(api: OpenAPIHono, deps: AppDeps) {
  const { db, config, adapters } = deps;

  api.openapi(
    createRoute({
      method: "post",
      path: "/gadgets/pair",
      tags,
      summary: "A gadget asks for a pairing code to show on its screen",
      request: {
        body: body(
          z.object({
            model: z.string().max(80).optional(),
            firmware: z.string().max(40).optional(),
            invite: z
              .string()
              .max(20)
              .optional()
              .openapi({ description: "The invitation the install page wrote into the gadget (`ABCD-EFGH`)." }),
          }),
        ),
      },
      responses: {
        200: json(
          z
            .object({
              deviceCode: z.string().openapi({ description: "Secret: only the gadget keeps it, to poll." }),
              userCode: z.string(),
              verificationUrl: z.string(),
              expiresIn: z.number().int(),
              interval: z.number().int(),
              invite: z.enum(["asked", "invalid"]).optional().openapi({
                description:
                  "Sent with an invitation: `asked` when its person was notified to accept, `invalid` when it was unknown, used or expired (the QR code still works).",
              }),
              askedName: z.string().optional().openapi({ description: "`asked`: the first name of who was asked." }),
            })
            .openapi("GadgetPairStart"),
        ),
        429: errorResponse("Too many requests or pending codes from this address"),
      },
    }),
    async (c) => {
      const ip = requestIp(c.req.raw.headers, config.TRUSTED_PROXIES);
      const limit = await adapters.rateLimiter.consume(`gadget-pair:${limitIp(ip)}`, PairStart);
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Too many attempts. Try again in a minute.");
      try {
        const started = await startGadgetPairing(
          { db, pubsub: adapters.pubsub, publicUrl: config.PUBLIC_URL },
          c.req.valid("json"),
          ip,
        );
        return c.json(started, 200);
      } catch (error) {
        if (error instanceof GadgetCodeLimitError) return apiError(c, 429, "gadget.too_many", error.message);
        throw error;
      }
    },
  );

  api.openapi(
    createRoute({
      method: "post",
      path: "/gadgets/pair/token",
      tags,
      summary: "The gadget polls for its token (device flow errors until the person accepts)",
      request: { body: body(z.object({ deviceCode: z.string().min(1).max(200) })) },
      responses: {
        200: json(
          z
            .object({
              token: z.string().openapi({ description: "The gadget token (`agg_…`), returned once." }),
              gadgetId: z.uuid(),
              org: z.object({ id: z.uuid(), name: z.string() }),
              person: z.string(),
            })
            .openapi("GadgetPairToken"),
        ),
        400: json(
          z.object({ error: z.enum(["authorization_pending", "slow_down", "access_denied", "expired_token"]) }),
          "Not yet, too fast, refused or expired",
        ),
      },
    }),
    async (c) => {
      const ip = requestLimitIp(c.req.raw.headers, config.TRUSTED_PROXIES);
      const limit = await adapters.rateLimiter.consume(`gadget-pair-poll:${ip}`, PairPoll);
      if (!limit.allowed) return c.json({ error: "slow_down" as const }, 400);
      const result = await pollGadgetPairing({ db, pubsub: adapters.pubsub }, c.req.valid("json").deviceCode);
      if (!result.ok) return c.json({ error: result.error }, 400);
      const { ok: _ok, ...token } = result;
      return c.json(token, 200);
    },
  );
}

/**
 * The install page of the firmware's repository (published to its GitHub Pages site with every release), with this
 * server's address and the invitation in the query: the page writes both into the Charm.
 */
export function installPageOf(config: { GADGET_FIRMWARE_REPO?: string }, server: string, code: string) {
  const repo = config.GADGET_FIRMWARE_REPO;
  if (!repo) return null;
  const [owner, name] = repo.split("/");
  const page = new URL(`https://${owner?.toLowerCase()}.github.io/${name}/`);
  page.searchParams.set("servidor", server);
  page.searchParams.set("convite", code);
  return page.toString();
}

/** The board a gadget asks firmware for: the one it names now (`?board=`), else the one it said in its hello. */
const boardAsked = (gadget: { board: string }, query: string | undefined) => cleanBoard(query) || gadgetBoard(gadget);

const bearer = (header: string | undefined) => (header?.startsWith("Bearer ") ? header.slice(7).trim() : "");

/**
 * Firmware updates for paired gadgets: the newest version and its file, for the gadget's own token. The gadget
 * updates only when its person confirms on it (never on its own), checks the SHA-256 before switching, and the
 * new firmware must confirm itself on its first start or the board goes back to the one before.
 */
export function registerGadgetFirmwareRoutes(api: OpenAPIHono, deps: AppDeps) {
  const { db, config } = deps;
  const gadgetOf = (header: string | undefined) => {
    const token = bearer(header);
    return token ? authenticateGadget(db, token) : Promise.resolve(null);
  };

  api.openapi(
    createRoute({
      method: "get",
      path: "/gadgets/firmware",
      tags,
      summary: "The newest firmware for the calling gadget (its token as a Bearer)",
      responses: {
        200: json(
          z
            .object({ version: z.string(), size: z.number().int(), sha256: z.string(), notes: z.string() })
            .openapi("GadgetFirmware"),
        ),
        204: { description: "No firmware is offered" },
        401: { description: "Not a paired gadget" },
      },
    }),
    async (c) => {
      const gadget = await gadgetOf(c.req.header("authorization"));
      if (!gadget) return c.body(null, 401);
      const firmware = await firmwareSourceOf(config).newest(boardAsked(gadget, c.req.query("board")));
      if (!firmware) return c.body(null, 204);
      const { version, notes, sha256, bytes } = firmware;
      return c.json({ version, notes, sha256, size: bytes.byteLength }, 200);
    },
  );

  api.get("/gadgets/firmware/file", async (c) => {
    const gadget = await gadgetOf(c.req.header("authorization"));
    if (!gadget) return c.body(null, 401);
    const firmware = await firmwareSourceOf(config).newest(boardAsked(gadget, c.req.query("board")));
    if (!firmware) return c.body(null, 404);
    return c.body(firmware.bytes.buffer as ArrayBuffer, 200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(firmware.bytes.byteLength),
      "X-Firmware-Version": firmware.version,
      "X-Firmware-Sha256": firmware.sha256,
    });
  });
}

/** The person's side: the confirm page, and their gadgets. Session + CSRF like the rest of `/api/app`. */
export function gadgetAppRoutes(deps: AppDeps) {
  const { db } = deps;
  const pubsub = deps.adapters.pubsub;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  app.use("/gadgets/*", requireSession(deps.auth));

  const budget = async (userId: string) =>
    (await deps.adapters.rateLimiter.consume(`gadget-code:user:${userId}`, PairCodeUser)).allowed;
  const tooMany = (c: Parameters<typeof apiError>[0]) =>
    apiError(c, 429, "rate_limited", "Too many attempts. Try again in a few minutes.");

  app.openapi(
    createRoute({
      method: "get",
      path: "/gadgets/pair/{userCode}",
      tags,
      security,
      summary: "What asked for this pairing code (the confirm page)",
      request: { params: z.object({ userCode: UserCode }) },
      responses: {
        200: json(
          z.object({
            userCode: z.string(),
            model: z.string(),
            firmware: z.string(),
            expiresAt: z.string(),
            invitedOrgId: z
              .uuid()
              .nullable()
              .openapi({ description: "The workspace your invitation was for, when this gadget sent yours." }),
          }),
        ),
        429: errorResponse("Too many lookups"),
        ...errors,
      },
    }),
    async (c) => {
      if (!(await budget(c.get("user").id))) return tooMany(c);
      const userId = c.get("user").id;
      return c.json(await getGadgetPairing({ db }, c.req.valid("param").userCode, userId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/gadgets/pair/{userCode}/confirm",
      tags,
      security,
      summary: "Accept the gadget that shows this code: it will talk to this workspace's assistant for you",
      request: { params: OrgParams.extend({ userCode: UserCode }) },
      responses: { 201: json(Gadget, "Paired"), 429: errorResponse("Too many attempts"), ...errors },
    }),
    async (c) => {
      const userId = c.get("user").id;
      if (!(await budget(userId))) return tooMany(c);
      const { orgId, userCode } = c.req.valid("param");
      return c.json(await confirmGadgetPairing({ db, pubsub }, userId, orgId, userCode), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/gadgets/invites",
      tags,
      security,
      summary: "An invitation to connect your Charm without a QR code: the install page writes it into the Charm",
      request: { params: OrgParams },
      responses: {
        201: json(
          z
            .object({
              code: z.string().openapi({ example: "K7Q4-ZP3M" }),
              expiresAt: z.string(),
              server: z.string().openapi({ description: "This server's address, which the Charm will talk to." }),
              installUrl: z.string().nullable().openapi({
                description:
                  "The install page with the address and the invitation filled in, when this server's firmware comes from a GitHub repository (`GADGET_FIRMWARE_REPO`), whose Pages site it is.",
              }),
            })
            .openapi("GadgetInvite"),
        ),
        429: errorResponse("Too many attempts"),
        ...errors,
      },
    }),
    async (c) => {
      const userId = c.get("user").id;
      if (!(await budget(userId))) return tooMany(c);
      const { orgId } = c.req.valid("param");
      const invite = await createGadgetInvite({ db }, userId, orgId);
      const server = deps.config.PUBLIC_URL.replace(/\/+$/, "");
      return c.json({ ...invite, server, installUrl: installPageOf(deps.config, server, invite.code) }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/gadgets/pair/{userCode}/deny",
      tags,
      security,
      summary: '"It wasn\'t me": the gadget that shows this code is refused',
      request: { params: z.object({ userCode: UserCode }) },
      responses: { 204: noContent[204], 429: errorResponse("Too many attempts"), ...errors },
    }),
    async (c) => {
      const userId = c.get("user").id;
      if (!(await budget(userId))) return tooMany(c);
      await denyGadgetPairing({ db }, userId, c.req.valid("param").userCode);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/gadgets",
      tags,
      security,
      summary: "Your gadgets in this organization, and the newest firmware this server offers",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ gadgets: z.array(Gadget), firmware: GadgetFirmwareOffer })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const source = firmwareSourceOf(deps.config);
      const gadgets = await listGadgets(db, c.get("user").id, orgId);
      const withOffers = await Promise.all(
        gadgets.map(async (g) => ({ ...g, offer: await source.offer(g.board, g.firmware) })),
      );
      // `firmware`: the first board's, for apps that read one offer for every gadget.
      return c.json({ gadgets: withOffers, firmware: await source.offer(GADGET_FIRST_BOARD) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/gadgets/{gadgetId}/update",
      tags,
      security,
      summary: "Install the newest firmware on your gadget now (your confirmation: the gadget does not ask again)",
      request: { params: OrgParams.extend({ gadgetId: z.uuid() }) },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, gadgetId } = c.req.valid("param");
      const gadget = (await listGadgets(db, c.get("user").id, orgId)).find((g) => g.id === gadgetId);
      const offer = gadget ? await firmwareSourceOf(deps.config).offer(gadget.board, gadget.firmware) : null;
      if (!offer) return apiError(c, 409, "gadget.no_firmware", "This server offers no firmware for this gadget.");
      await requestGadgetUpdate({ db, pubsub }, c.get("user").id, orgId, gadgetId, offer.version);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/gadgets/{gadgetId}/screen",
      tags,
      security,
      summary: "A picture of what your gadget's screen shows now (PNG); the gadget sends it only when asked",
      request: { params: OrgParams.extend({ gadgetId: z.uuid() }) },
      responses: {
        200: { description: "The screen, 240 by 240", content: { "image/png": { schema: z.any() } } },
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, gadgetId } = c.req.valid("param");
      const shot = await requestGadgetScreen({ db, pubsub }, c.get("user").id, orgId, gadgetId);
      return c.body(shot.png as Uint8Array<ArrayBuffer>, 200, {
        "content-type": "image/png",
        "cache-control": "no-store",
        "x-gadget-asleep": shot.asleep ? "1" : "0",
      });
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/gadgets/{gadgetId}",
      tags,
      security,
      summary: "Remove your gadget: its token stops working at once",
      request: { params: OrgParams.extend({ gadgetId: z.uuid() }) },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, gadgetId } = c.req.valid("param");
      await removeGadget({ db, pubsub }, c.get("user").id, orgId, gadgetId);
      return c.body(null, 204);
    },
  );

  return app;
}
