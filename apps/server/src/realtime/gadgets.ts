import { join } from "node:path";
import {
  channelTopic,
  loadOpus,
  OPUS_FRAME_MS,
  type Opus,
  type OpusDecoder,
  orgTopic,
  type PubSub,
  type RealtimeEvent,
  type Unsubscribe,
  userTopic,
  type VoiceOut,
  wavOfPcm16,
} from "@agenteschat/adapters";
import { approvalTitle } from "@agenteschat/client/lib/approval-words";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { and, asc, type Database, desc, eq, gte, isNull, lte, schema, sql } from "@agenteschat/db";
import {
  type AgentAi,
  type AgentStatusLine,
  type AiStatusDeps,
  type ApprovalView,
  acceptVoiceClip,
  agentAiState,
  agentProposalOf,
  agentStatuses,
  authenticateGadget,
  BRAIN_NAMES,
  createProposedAgent,
  createTeam,
  decideApproval,
  denyAgentProposal,
  denyTeam,
  GADGET_CONTROL_TOPIC,
  type GadgetPeer,
  type GadgetRow,
  gadgetBoard,
  gadgetChannel,
  gadgetPeers,
  getApproval,
  listDms,
  noteGadgetScreen,
  noteGadgetUpdate,
  type ProposedAgentDeps,
  type ReactionCount,
  replyAllowsSql,
  rgb565ToPng,
  settleGadgetUpdate,
  teamProposalOf,
  touchGadget,
  type VoiceDeps,
} from "@agenteschat/engine";
import { serverText } from "@agenteschat/i18n";
import { accentSky, isAccentHex } from "@agenteschat/tokens/accent";
import { AGENT_GRADIENTS, gradientOf } from "@agenteschat/ui/agent/engine";
import { type FirmwareSource, isNewerFirmware as isNewer } from "../gadget-firmware";
import type { Logger } from "../logger";

/**
 * `GET /api/gadgets/connect`: a voice gadget's WebSocket. No cookie and no Origin (it is not a browser); the first
 * frame (`hello`) carries its token (`agg_…`). The gadget picks one of its person's agents and talks to it directly, in
 * the person's DM with that agent: its recording goes in as a voice message (ADR 0100, the server's own speech
 * engine turns it into text), and that agent's replies come back as text and, when the server has a voice
 * (`TTS_URL`), as speech. The socket follows every one of the person's DMs with the gadget's agents, so a reply from
 * an agent the person moved away from still reaches the gadget, named by its `agentId`: the gadget shows it on a
 * screen of its own, never on another agent's face. The shape follows the Hermes Gadget protocol's turns (MIT, a
 * hardware reference): a live working phrase, progress lines and the final reply.
 *
 * Gadget → server (text frames, JSON):
 *   `{type:"hello", token, firmware}` · `{type:"select", agentId}` · `{type:"talk.start"}` then binary frames of
 *   16-bit mono PCM at 16 kHz, or with `format:"opus"` (when `ready` says `listen:["opus"]`) one Opus packet per
 *   binary frame, decoded here (a tenth of the bytes on the way up) · `{type:"talk.end"}` or `{type:"talk.cancel"}` · `{type:"ping"}`
 * Server → gadget (every agent's frame names its `agentId`):
 *   `{type:"ready", person, org, agents}` · `{type:"agents", agents}` (an agent's name or look changed) ·
 *   `{type:"selected", agentId}` · `{type:"sent", agentId}` · `{type:"heard", agentId, text}` (what the person said;
 *   empty: nothing made out) · `{type:"agent", agentId, state:"thinking"|"typing"|"idle"}` ·
 *   `{type:"status", agentId, text}` (its working line, "" clears it) · `{type:"work", agentId, title, live, next}`
 *   (long work in the background, ADR 0121; `next` the next update's ISO time) ·
 *   `{type:"reply", agentId, kind:"reply"|"progress"|"ask", text, audio:bytes, rate}` then binary PCM frames ·
 *   `{type:"reply.end", agentId}` · `{type:"error", code, message}` · `{type:"pong"}`
 *   `progress` is a line said before slow work (`say_now`, ADR 0207), shown as the working line and not spoken;
 *   `ask` is a card that waits on the person (their approval, their hands on the agent's computer).
 */

export const GADGET_CONNECT_PATH = "/api/gadgets/connect";
const RATE = 16_000;
/** A minute of speech at most, like a long voice note. */
const MAX_TALK_BYTES = RATE * 2 * 60;
const MIN_TALK_BYTES = RATE * 2 * 0.3;
const AUDIO_FRAME = 4096;
/** Replies longer than this are spoken up to here: the rest stays in the app. */
const MAX_SPOKEN = 1200;

/** How often the firmware repository is read for a new release (it is cached as long in `gadget-firmware.ts`). */
const FIRMWARE_WATCH_MS = 10 * 60_000;

/** Whether a firmware version (`0.14.1`) is at least `min`. */
function firmwareAtLeast(version: string, min: [number, number, number]): boolean {
  const parts = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const a = parts[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export interface GadgetSocketData {
  kind: "gadget";
  session: GadgetSession | null;
}

interface GadgetSession {
  gadget: GadgetRow | null;
  agentId: string | null;
  channelId: string | null;
  talk: Uint8Array[] | null;
  talkBytes: number;
  /** The speech arrives as Opus packets (`talk.start` with `format:"opus"`): each is decoded as it comes. */
  talkDecoder: OpusDecoder | null;
  /** Bytes of speech that came over the network (less than `talkBytes` when it came as Opus). */
  talkWire: number;
  subs: Unsubscribe[];
  /** Each DM the socket follows, by channel: the agent it is with and its subscription. */
  channels: Map<string, { agentId: string; unsub: Unsubscribe }>;
  /** Agents of the gadget's list (ids), for the workspace's broadcasts. */
  peers: Set<string>;
  /** Each agent's last working line sent, not to send it twice. */
  lines: Map<string, string>;
  /** Replies are spoken in order, one after the other. */
  speaking: Promise<void>;
  /** The gadget's own switch: false shows replies as text only (no voice made, less battery and cost). */
  speak: boolean;
  /** The firmware plays speech as it arrives (`hello.stream`): the reply's text goes first, its voice in pieces. */
  stream: boolean;
  /** The firmware decodes Opus (`hello.formats`): speech goes as one 40 ms packet per frame, a tenth of PCM. */
  opus: boolean;
  /**
   * Whether each agent's conversation is held from this gadget now (the person's last word there came from it).
   * Only those reach the gadget: what the person does in the app stays in the app, and the gadget sleeps through it.
   */
  held: Map<string, boolean>;
  /** Agents the gadget was told are working, so it is always told when they stop. */
  busy: Set<string>;
  /** Decisions shown on the gadget, by id: closed there when they are decided anywhere. */
  decisions: Map<string, GadgetDecision>;
  /** The firmware shows decisions (`hello.firmware` 0.14.1 or later: 0.14.0 could not leave that screen). */
  decides: boolean;
  /** Reactions of the agent already shown, by message and reaction: someone else reacting doesn't show them again. */
  reacted: Set<string>;
  /** A picture of the screen arriving (`screen`, then its bytes): the binary frames are its until it is whole. */
  shot: { w: number; h: number; bytes: number; asleep: boolean; parts: Uint8Array[]; got: number } | null;
}

export interface GadgetSocketDeps {
  db: Database;
  pubsub: PubSub;
  voice: () => VoiceDeps | undefined;
  /** Who speaks replies now (the owner's choice in Settings, else the environment's); null: replies are text only. */
  voiceOut: () => VoiceOut | null;
  /** The voices of the provider in use, to tell an agent's own voice it still has from one left by another. */
  agentVoices?: () => Promise<{ voices: { id: string }[] } | null>;
  log: Logger;
  /** Where each picture of a gadget's screen is also saved as `<gadgetId>.png` (`GADGET_SCREEN_DIR`), or nowhere. */
  screenDir?: string;
  /**
   * What deciding from the gadget needs, as the app's routes have it: how a refusal's lesson is judged, the gateway
   * that suggests a proposed agent's AI, and waking the workers so an approved run goes on at once.
   */
  decisions?: () => {
    memory?: Parameters<typeof decideApproval>[0]["memory"];
    gateway?: ProposedAgentDeps["gateway"];
    wake?: () => void;
  };
  /**
   * What the apps ask to tell whether an agent can think now (`agentAiState`): the gadget says it before the person
   * talks, and says why when a run fails, in the app's own words. Absent: neither is said.
   */
  aiStatus?: () => AiStatusDeps;
  /**
   * Where firmware comes from (ADR 0294): each Charm is told on connecting when a newer one is on offer for its board,
   * and the ones connected are told as soon as a new release comes out. Absent: nothing is said.
   */
  firmware?: FirmwareSource;
  /** Tells a Charm's person in the app of the new version (the `gadget_update` notification). */
  notifyFirmware?: (version: string) => Promise<void>;
}

/** A decision the gadget shows: yes or no on the screen, or the person's own words by voice. */
interface GadgetDecision {
  /** The approval's id, or the card message's id for a proposed agent or team. */
  id: string;
  kind: "approval" | "agent" | "team";
  agentId: string;
  title: string;
  detail: string;
  yes: string;
  no: string;
}

type GadgetSocket = Bun.ServerWebSocket<GadgetSocketData>;

const send = (ws: GadgetSocket, frame: Record<string, unknown>) => {
  if (ws.readyState === 1) ws.send(JSON.stringify(frame));
};

/** The body's top and bottom colors as the apps draw them, with the workspace's accent for `sky` (ADR 0193). */
function gradient(color: string | undefined, accent: string | null): [string, string] {
  if (!color || color === "sky") return accent ? accentSky(accent) : (AGENT_GRADIENTS.sky as [string, string]);
  return gradientOf(color) as [string, string];
}

const agentFrame = (p: GadgetPeer, accent: string | null, noAi: string) => ({
  id: p.agentId,
  name: p.name,
  color: p.appearance.color,
  gradient: gradient(p.appearance.color, accent),
  eyes: p.appearance.eyes,
  accessory: p.appearance.accessory,
  rightHand: p.rightHand,
  ...(noAi ? { noAi } : {}),
});

/** The short line under an agent that can't think now, by cause: what the person does next fits on the screen. */
const NO_AI_SHORT: Partial<Record<NonNullable<AgentAi["reason"]>, string>> = {
  no_key: "Sem IA · conecte uma no app",
  no_computer: "Sem computador · conecte no app",
  not_signed_in: "IA sem login no computador",
  computer_away: "Computador fora do ar",
  computer_failed: "Computador com problema",
  cli_missing: "IA não instalada no computador",
  cli_failed: "IA do computador com erro",
  plan_limit: "Plano no limite",
  model_limit: "Modelo no limite",
  plan_not_shared: "Plano só do dono · conecte o seu",
  plans_not_yours: "Plano de outra pessoa · conecte o seu",
  runner_outdated: "Atualize o programa do computador",
  commands_off: "Comandos desligados no computador",
  account_on_hold: "Conta da IA em espera",
};

/**
 * Why an agent can't answer the person now, in the app's words (`chat.body.no_ai_<reason>`, first person, as the
 * agent's card in the conversation says it), with the short line for under its face. Null: it can think.
 */
export function noAiWords(ai: AgentAi, model: string): { short: string; full: string } | null {
  if (ai.state !== "no_ai") return null;
  const vars: Record<string, string> = {
    model,
    ...(ai.own ? { brain: BRAIN_NAMES[ai.own] } : {}),
    ...(ai.plan ? { plan: ai.plan } : {}),
    ...(ai.owner ? { owner: ai.owner } : {}),
  };
  const key = ai.reason ? `chat.body.no_ai_${ai.reason}` : "chat.body.no_ai";
  const said = serverText("pt-BR", key, vars);
  return {
    short: (ai.reason && NO_AI_SHORT[ai.reason]) || "Sem IA · conecte uma no app",
    full: said === key ? serverText("pt-BR", "chat.body.no_ai") : said,
  };
}

/** What a speaker can say: no markdown marks, links as their words, code left out. */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cut(text: string, max: number) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  return `${end > max / 2 ? head.slice(0, end + 1) : head}`;
}

/** The agent's own reactions to a message that the gadget hasn't shown yet (`seen` holds `messageId:reaction`). */
export function freshReactions(reactions: ReactionCount[], agentId: string, messageId: string, seen: Set<string>) {
  return reactions
    .filter((r) => r.agentIds.includes(agentId) && !seen.has(`${messageId}:${r.reaction}`))
    .map((r) => r.reaction);
}

export function createGadgetSockets(deps: GadgetSocketDeps) {
  // Watches the firmware repository: a new version is said once to every Charm connected (on any replica, through
  // the control topic) and to their people in the app; a Charm that connects later hears it on connecting.
  let seenFirmware: string | null = null;
  const watchFirmware = async () => {
    const version = await deps.firmware?.latestVersion();
    if (!version) return;
    const first = seenFirmware === null;
    if (version === seenFirmware) return;
    seenFirmware = version;
    if (first) return void (await deps.notifyFirmware?.(version));
    await deps.pubsub.publish(GADGET_CONTROL_TOPIC, { type: "gadget.firmware", version });
    await deps.notifyFirmware?.(version);
  };
  if (deps.firmware?.enabled) {
    setTimeout(() => void watchFirmware().catch(() => undefined), 30_000).unref?.();
    setInterval(() => void watchFirmware().catch(() => undefined), FIRMWARE_WATCH_MS).unref?.();
  }
  const { db, pubsub, log } = deps;

  /**
   * Whether an agent can think for this gadget's person now, and if not why (null: it can, or nobody asks). Before
   * its AI, the plan it thinks with: one that answers only its owner keeps everyone else out (`replyAllowsSql`, which
   * `canTalkTo` leaves to the run's start), and the apps say so before a message is sent (`planOwnerOnlyText`). Such a
   * message starts no run, so the gadget refuses it (`keptOut`) instead of waiting on an answer that never comes.
   */
  const aiOf = async (gadget: GadgetRow, agentId: string) => {
    const status = deps.aiStatus?.();
    if (!status) return null;
    const [row] = await db
      .select({ agent: schema.agents, replies: replyAllowsSql("agents", sql`${gadget.userId}`) })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, gadget.orgId), eq(schema.agents.id, agentId)));
    if (!row) return null;
    const agent = row.agent;
    if (!row.replies && agent.ownerUserId !== gadget.userId) {
      const [plan] = agent.brainAccountId
        ? await db
            .select({ owner: schema.machineAccounts.createdBy })
            .from(schema.machineAccounts)
            .where(eq(schema.machineAccounts.id, agent.brainAccountId))
        : [];
      const g = agentGrammar(agent.name);
      const [owner] =
        plan?.owner && plan.owner === agent.ownerUserId
          ? await db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, plan.owner))
          : [];
      const first = owner?.name.split(" ")[0] ?? "";
      return {
        keptOut: true,
        short: first ? `Só atende ${first}` : "Plano só do dono",
        full: first
          ? serverText("pt-BR", "audience.plan.only", { name: g.name, owner: first }, g.context)
          : serverText("pt-BR", "audience.notice.planOwnerOnly", { name: g.name }, g.context),
      };
    }
    try {
      return noAiWords(await agentAiState(status, agent, undefined, gadget.userId), agent.model);
    } catch {
      return null;
    }
  };

  const sendAgents = async (ws: GadgetSocket, gadget: GadgetRow, type: "ready" | "agents") => {
    const peers = await gadgetPeers(db, gadget);
    const noAi = await Promise.all(peers.map(async (p) => (await aiOf(gadget, p.agentId))?.short ?? ""));
    const [org] = await db
      .select({ name: schema.organizations.name, accent: schema.organizations.accent })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, gadget.orgId));
    const [person] = await db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, gadget.userId));
    const agents = peers.map((p, i) => agentFrame(p, isAccentHex(org?.accent) ? org.accent : null, noAi[i] ?? ""));
    if (type === "agents") return send(ws, { type, agents });
    // Opus on the way up too, where this host has libopus (`loadOpus`): the gadget then sends a tenth of the bytes.
    const listen = (await loadOpus()) ? ["opus"] : [];
    send(ws, { type, person: person?.name ?? "", org: org?.name ?? "", agents, listen });
  };

  const agentVoice = async (orgId: string, agentId: string) => {
    const [row] = await db
      .select({ voice: schema.agents.voice })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, agentId)));
    const voice = row?.voice ?? undefined;
    if (!voice || !deps.agentVoices) return voice;
    // A voice the provider in use doesn't list (left by another provider) speaks in the server's voice instead.
    const listed = await deps.agentVoices().catch(() => null);
    const ids = listed?.voices.map((v) => v.id) ?? [];
    return ids.length && !ids.includes(voice) ? undefined : voice;
  };

  const speak = async (ws: GadgetSocket, s: GadgetSession, agentId: string, kind: "reply" | "ask", body: string) => {
    const text = cut(speakable(body), MAX_SPOKEN);
    if (!text) return;
    const voiceOut = deps.voiceOut();
    // Each agent in its own voice, when it has one; else the voice the server chose.
    const voice = voiceOut && s.speak && s.gadget ? await agentVoice(s.gadget.orgId, agentId) : undefined;
    if (s.stream && voiceOut && s.speak) {
      const opus = s.opus ? await loadOpus() : null;
      return speakStreamed(ws, agentId, kind, text, voiceOut, opus, voice);
    }
    let audio: Uint8Array | null = null;
    if (voiceOut && s.speak) {
      try {
        audio = await voiceOut.speak(text, { sampleRate: RATE, voice });
      } catch (error) {
        log.warn("gadget voice failed", { error: String(error), agentVoice: !!voice });
        // The agent's own voice refused: the server's voice, so the reply is still heard.
        if (voice) audio = await voiceOut.speak(text, { sampleRate: RATE }).catch(() => null);
      }
    }
    send(ws, { type: "reply", agentId, kind, text, audio: audio?.byteLength ?? 0, rate: RATE });
    if (audio) {
      for (let i = 0; i < audio.byteLength && ws.readyState === 1; i += AUDIO_FRAME) {
        ws.send(audio.subarray(i, i + AUDIO_FRAME));
      }
    }
    send(ws, { type: "reply.end", agentId });
  };

  /**
   * The text at once, then the voice in pieces as the speech service makes them: the gadget starts speaking about a
   * second after the reply is written. A failure midway ends what was said; the text is already on the screen.
   */
  const speakStreamed = async (
    ws: GadgetSocket,
    agentId: string,
    kind: "reply" | "ask",
    text: string,
    voiceOut: VoiceOut,
    opus: Opus | null,
    voice?: string,
  ) => {
    const encoder = opus?.encoder(RATE) ?? null;
    // About 15 characters a second spoken: the gadget pages the text along until the real length is known.
    send(ws, {
      type: "reply",
      agentId,
      kind,
      text,
      audio: -1,
      rate: RATE,
      estMs: Math.round(text.length * 66),
      ...(encoder ? { format: "opus", frameMs: OPUS_FRAME_MS } : {}),
    });
    const started = performance.now();
    let samples = 0;
    let wire = 0;
    let first = 0;
    // PCM waiting to fill a frame: an Opus packet or a binary frame of PCM.
    const frameBytes = encoder ? encoder.frameSamples * 2 : AUDIO_FRAME;
    let pending = new Uint8Array(0);
    const flush = (all: boolean) => {
      while (pending.byteLength >= frameBytes || (all && pending.byteLength > 0)) {
        const n = Math.min(frameBytes, pending.byteLength);
        const piece = pending.slice(0, n);
        pending = pending.subarray(n);
        samples += n / 2;
        const out = encoder ? encoder.encode(new Int16Array(piece.buffer, 0, Math.floor(n / 2))) : piece;
        wire += out.byteLength;
        if (ws.readyState === 1) ws.send(out);
      }
    };
    try {
      for await (const pcm of voiceOut.stream(text, { sampleRate: RATE, voice })) {
        if (ws.readyState !== 1) break;
        if (!first) first = performance.now() - started;
        const joined = new Uint8Array(pending.byteLength + pcm.byteLength);
        joined.set(pending, 0);
        joined.set(pcm, pending.byteLength);
        pending = joined;
        flush(false);
      }
      flush(true);
    } catch (error) {
      log.warn("gadget voice failed", { error: String(error) });
    } finally {
      encoder?.close();
    }
    const audioMs = Math.round((samples / RATE) * 1000);
    log.info("gadget voice", {
      chars: text.length,
      format: encoder ? "opus" : "pcm16",
      firstMs: Math.round(first),
      totalMs: Math.round(performance.now() - started),
      audioMs,
      kbytes: Math.round(wire / 1024),
      kbps: audioMs ? Math.round((wire * 8) / audioMs) : 0,
    });
    send(ws, { type: "reply.end", agentId, audio: wire });
  };

  /** An agent's working line in the person's words (the apps' `agentStatusText`), or "" for none. */
  const lineText = (line: AgentStatusLine | null): string => {
    if (!line) return "";
    if (line.text) return line.text;
    if (!line.kind) return "";
    const key = `presence.agent.${line.kind}`;
    const text = serverText("pt-BR", key, { subject: line.subject ?? "" });
    return text === key ? "" : text;
  };

  const sendLine = (ws: GadgetSocket, s: GadgetSession, agentId: string, text: string) => {
    if (s.lines.get(agentId) === text) return;
    s.lines.set(agentId, text);
    send(ws, { type: "status", agentId, text });
  };

  /** The workspace said an agent's line changed: the gadget's person reads it as the apps show it to them. */
  const refreshLine = async (ws: GadgetSocket, s: GadgetSession, agentId: string) => {
    const gadget = s.gadget;
    if (!gadget || !s.peers.has(agentId)) return;
    if (!(await held(s, agentId))) return sendLine(ws, s, agentId, "");
    const all = await agentStatuses(db, gadget.userId, gadget.orgId);
    const view = all.find((v) => v.agentId === agentId);
    sendLine(ws, s, agentId, view?.working || view?.status?.by === "wait" ? lineText(view?.status ?? null) : "");
  };

  /** What kind of card a message of an agent is: one that waits on the person, a line before slow work, or a reply. */
  const kindOf = (meta: Record<string, unknown> | null | undefined): "reply" | "progress" | "ask" | "hidden" => {
    if (!meta) return "reply";
    // What the apps never show as the agent's words: the server's notes to the agent (often in English), the question
    // it put to a colleague and the colleague's answer to it. The person hears only the agent they asked.
    if (meta.notice || meta.consultation || meta.toAgent) return "hidden";
    // The agent's "no AI" card: the run's failure tells the gadget why, every time (the card is posted once).
    if (meta.noAi && !(meta.noAi as { standIn?: unknown }).standIn) return "hidden";
    // What only the app can do (the desktop's help, a secret, a question with choices): the gadget says to open it.
    if (meta.browserHandoff || meta.secretRequest || meta.question) return "ask";
    // Cards: an approval or a proposal becomes a decision (`decisionOfCard`); any other card is the app's.
    if (meta.actionCard || meta.approval || meta.approvalId) return "hidden";
    // A line the server writes for the agent ("this will take a while", "stopped by"): a status, not a reply.
    if (meta.sayNow || meta.bodyCode) return "progress";
    return "reply";
  };

  /**
   * A run of the person's that ended without an answer, in the app's words: with no AI, why (as the agent's card says
   * it); otherwise its failure as the run's history words it (`routines.code.<code>`). Null: a stop the person made.
   */
  const failureOf = async (gadget: GadgetRow, agentId: string, event: RealtimeEvent) => {
    const error = typeof event.error === "string" ? event.error : "";
    if (error === "canceled") return null;
    if (error === "no_ai") {
      const words = await aiOf(gadget, agentId);
      return { title: "Sem IA", text: words?.full ?? serverText("pt-BR", "chat.body.no_ai") };
    }
    const code = typeof event.errorCode === "string" ? event.errorCode.replace(/^run\./, "") : "";
    const params = (event.errorParams ?? {}) as Record<string, string>;
    const key = `routines.code.${code}`;
    const said = code ? serverText("pt-BR", key, params) : key;
    return { title: "Não respondeu", text: said === key ? serverText("pt-BR", "routines.code.our_error") : `${said}.` };
  };

  const onChannelEvent = async (ws: GadgetSocket, s: GadgetSession, agentId: string, event: RealtimeEvent) => {
    const gadget = s.gadget;
    if (!gadget) return;
    const by = typeof event.agentId === "string" ? event.agentId : null;
    if (event.type === "agent.work") {
      const work = event.work as { title?: string; status?: string; nextUpdateAt?: string | null } | undefined;
      if (by !== agentId || !work || !(await held(s, agentId))) return;
      send(ws, {
        type: "work",
        agentId,
        title: work.title ?? "",
        live: work.status === "live" || work.status === "queued",
        next: work.nextUpdateAt ?? null,
      });
      return;
    }
    if (event.type === "agent.thinking" || (event.type === "agent.run" && event.status === "running")) {
      if (by === agentId && !event.background && (await held(s, agentId))) {
        s.busy.add(agentId);
        send(ws, { type: "agent", agentId, state: "thinking" });
      }
      return;
    }
    if (event.type === "agent.typing") {
      if (by === agentId && (await held(s, agentId))) {
        s.busy.add(agentId);
        send(ws, { type: "agent", agentId, state: "typing" });
      }
      return;
    }
    if (
      event.type === "run.finished" &&
      event.status === "failed" &&
      by === agentId &&
      !event.background &&
      (await held(s, agentId))
    ) {
      const failed = await failureOf(gadget, agentId, event);
      if (failed) send(ws, { type: "failed", agentId, ...failed });
    }
    // Whether it can think may have changed (an AI connected, a computer away): the list says it under its face.
    if (event.type === "run.finished" && by === agentId && !event.background && deps.aiStatus) {
      void sendAgents(ws, gadget, "agents").catch(() => undefined);
    }
    if (event.type === "agent.idle" || event.type === "run.finished") {
      if (by === agentId && s.busy.delete(agentId)) {
        send(ws, { type: "agent", agentId, state: "idle" });
        sendLine(ws, s, agentId, "");
      }
      return;
    }
    if (event.type === "approval.created" || event.type === "approval.decided") {
      const view = event.approval as ApprovalView | undefined;
      if (!view || view.agentId !== agentId) return;
      if (view.status !== "pending") return closeDecision(ws, s, view.id, true, "");
      if (await held(s, agentId)) showDecision(ws, s, decisionOfApproval(view));
      return;
    }
    if (event.type === "message.reactions" && typeof event.messageId === "string") {
      await showReaction(ws, s, agentId, event.messageId, (event.reactions as ReactionCount[] | undefined) ?? []);
      return;
    }
    if (event.type !== "message.created" || typeof event.messageId !== "string") return;
    const [message] = await db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.id, event.messageId), isNull(schema.messages.deletedAt)));
    if (!message || !s.channels.has(message.channelId)) return;
    if (message.authorUserId === gadget.userId) {
      const viaGadget = (message.meta?.via as { gadgetId?: unknown } | undefined)?.gadgetId === gadget.id;
      s.held.set(agentId, viaGadget);
      // What the person said from here, once the server's speech engine made it text.
      if (viaGadget && message.meta?.voice) send(ws, { type: "heard", agentId, text: message.body });
      if (!viaGadget && s.busy.delete(agentId)) {
        send(ws, { type: "agent", agentId, state: "idle" });
        sendLine(ws, s, agentId, "");
      }
      return;
    }
    if (message.authorAgentId !== agentId) return;
    const card = decisionOfCard(agentId, message.id, message.meta);
    if (card) {
      if (await held(s, agentId)) showDecision(ws, s, card);
      return;
    }
    if (message.threadId) return;
    // Only a conversation held from the gadget speaks on it: when the person's last word there came from the app,
    // they read the reply where they are.
    if (!(await fromThisGadget(gadget, message.channelId, message.createdAt))) return;
    const kind = kindOf(message.meta);
    if (kind === "hidden") return;
    if (kind === "progress") {
      sendLine(ws, s, agentId, cut(speakable(message.body), 160));
      return;
    }
    s.speaking = s.speaking.then(() => speak(ws, s, agentId, kind, message.body)).catch(() => undefined);
  };

  /**
   * The agent reacted to what the person said from this gadget (a 👍 instead of, or before, words): the reaction opens
   * as a reply with no voice, as the app shows it under the message. Each reaction once.
   */
  const showReaction = async (
    ws: GadgetSocket,
    s: GadgetSession,
    agentId: string,
    messageId: string,
    reactions: ReactionCount[],
  ) => {
    const gadget = s.gadget;
    if (!gadget) return;
    const fresh = freshReactions(reactions, agentId, messageId, s.reacted);
    if (fresh.length === 0) return;
    const [message] = await db
      .select({
        channelId: schema.messages.channelId,
        authorUserId: schema.messages.authorUserId,
        meta: schema.messages.meta,
      })
      .from(schema.messages)
      .where(and(eq(schema.messages.id, messageId), isNull(schema.messages.deletedAt)));
    if (!message || !s.channels.has(message.channelId) || message.authorUserId !== gadget.userId) return;
    if ((message.meta?.via as { gadgetId?: unknown } | undefined)?.gadgetId !== gadget.id) return;
    for (const r of fresh) s.reacted.add(`${messageId}:${r}`);
    const text = fresh.join(" ");
    s.speaking = s.speaking
      .then(() => {
        send(ws, { type: "reply", agentId, kind: "reply", text, audio: 0, rate: RATE });
        send(ws, { type: "reply.end", agentId });
      })
      .catch(() => undefined);
  };

  /** A tool's approval in the words the app shows it, with why the agent asked. */
  const decisionOfApproval = (view: ApprovalView): GadgetDecision => {
    const t = ((key: string, options?: Record<string, unknown>) => {
      const vars = Object.fromEntries(
        Object.entries(options ?? {}).flatMap(([k, v]) =>
          typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? [[k, String(v)]] : [],
        ),
      );
      const text = serverText("pt-BR", key, vars);
      return text === key && typeof options?.defaultValue === "string" ? options.defaultValue : text;
    }) as unknown as Parameters<typeof approvalTitle>[0];
    let title = view.title;
    try {
      title = approvalTitle(t, view as unknown as Parameters<typeof approvalTitle>[1]);
    } catch {
      // the server's own title
    }
    const why = (view.params?.why as string | undefined) ?? "";
    return {
      id: view.id,
      kind: "approval",
      agentId: view.agentId,
      title: cut(title, 140),
      detail: cut(speakable(why || view.detail || ""), 400),
      yes: "Aprovar",
      no: "Recusar",
    };
  };

  /** An agent's or a team's proposal waiting on the person, as a decision; null for any other message. */
  const decisionOfCard = (agentId: string, messageId: string, meta: Record<string, unknown> | null | undefined) => {
    const agent = agentProposalOf(meta);
    if (agent?.state === "pending") {
      const { draft, why } = agent.params;
      return {
        id: messageId,
        kind: "agent",
        agentId,
        title: `Criar o agente ${draft.name}?`,
        detail: cut([draft.role, why].filter(Boolean).join(". "), 400),
        yes: "Criar",
        no: "Recusar",
      } satisfies GadgetDecision;
    }
    const team = teamProposalOf(meta);
    if (team && (team as { state?: string }).state === "pending") {
      const names = team.params.agents.map((a) => (a as { name?: string }).name).filter(Boolean);
      return {
        id: messageId,
        kind: "team",
        agentId,
        title: cut(`Criar a equipe: ${names.join(", ")}?`, 140),
        detail: "",
        yes: "Criar",
        no: "Recusar",
      } satisfies GadgetDecision;
    }
    return null;
  };

  const showDecision = (ws: GadgetSocket, s: GadgetSession, d: GadgetDecision) => {
    if (!s.decides || s.decisions.has(d.id)) return;
    s.decisions.set(d.id, d);
    send(ws, { type: "decision", ...d });
  };

  /** Closes a decision on the gadget: `ok` false keeps it open there with `text` saying why. */
  const closeDecision = (ws: GadgetSocket, s: GadgetSession, id: string, ok: boolean, text: string) => {
    if (!s.decisions.has(id)) return;
    if (ok) s.decisions.delete(id);
    send(ws, { type: "decided", id, ok, text });
  };

  /** The person's yes or no from the gadget, as the app's buttons do it, under their own permissions. */
  const decide = async (ws: GadgetSocket, s: GadgetSession, id: string, yes: boolean) => {
    const gadget = s.gadget;
    const d = s.decisions.get(id);
    if (!gadget || !d) return send(ws, { type: "decided", id, ok: true, text: "Já foi decidido" });
    const extra = deps.decisions?.() ?? {};
    try {
      if (d.kind === "approval") {
        await decideApproval({ db, pubsub, memory: extra.memory }, gadget.userId, gadget.orgId, id, {
          decision: yes ? "approve" : "refuse",
          ...(yes ? {} : { reason: "Recusado pelo gadget" }),
        });
      } else if (d.kind === "agent") {
        if (yes) await createProposedAgent({ db, pubsub, gateway: extra.gateway }, gadget.userId, gadget.orgId, id);
        else await denyAgentProposal({ db, pubsub }, gadget.userId, gadget.orgId, id);
      } else if (yes) await createTeam({ db, pubsub, gateway: extra.gateway }, gadget.userId, gadget.orgId, id);
      else await denyTeam({ db, pubsub, gateway: extra.gateway }, gadget.userId, gadget.orgId, id);
      extra.wake?.();
      log.info("gadget decided", { gadgetId: gadget.id, kind: d.kind, yes });
      closeDecision(ws, s, id, true, yes ? (d.kind === "approval" ? "Aprovado" : "Criado") : "Recusado");
    } catch (error) {
      const status = (error as { status?: number }).status;
      log.warn("gadget decision failed", { kind: d.kind, status, error: String(error) });
      const why =
        status === 403
          ? "Você não pode decidir isto. Abra o app."
          : status === 409 || status === 404
            ? "Já foi decidido"
            : "Não deu certo. Abra o app.";
      closeDecision(ws, s, id, status === 409 || status === 404, why);
    }
  };

  /** What waits on the person in conversations held from the gadget, sent again when it connects. */
  const pendingDecisions = async (ws: GadgetSocket, s: GadgetSession) => {
    const gadget = s.gadget;
    if (!gadget) return;
    const now = new Date();
    for (const [channelId, { agentId }] of s.channels) {
      if (!(await held(s, agentId))) continue;
      const waiting = await db
        .select({ id: schema.approvals.id })
        .from(schema.approvals)
        .where(
          and(
            eq(schema.approvals.orgId, gadget.orgId),
            eq(schema.approvals.channelId, channelId),
            eq(schema.approvals.agentId, agentId),
            eq(schema.approvals.status, "pending"),
            gte(schema.approvals.expiresAt, now),
          ),
        )
        .limit(3);
      for (const row of waiting) {
        const view = await getApproval(db, gadget.userId, gadget.orgId, row.id).catch(() => null);
        if (view?.status === "pending") showDecision(ws, s, decisionOfApproval(view));
      }
      const cards = await db
        .select({ id: schema.messages.id, meta: schema.messages.meta })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.orgId, gadget.orgId),
            eq(schema.messages.channelId, channelId),
            eq(schema.messages.authorAgentId, agentId),
            isNull(schema.messages.deletedAt),
            gte(schema.messages.createdAt, new Date(now.getTime() - 24 * 3600_000)),
          ),
        )
        .orderBy(desc(schema.messages.createdAt))
        .limit(30);
      for (const m of cards) {
        const d = decisionOfCard(agentId, m.id, m.meta);
        if (d) showDecision(ws, s, d);
      }
    }
  };

  /** Whether the person's conversation with an agent is held from this gadget now (cached until they write again). */
  const held = async (s: GadgetSession, agentId: string): Promise<boolean> => {
    const known = s.held.get(agentId);
    if (known !== undefined) return known;
    const gadget = s.gadget;
    const channelId = [...s.channels].find(([, c]) => c.agentId === agentId)?.[0];
    if (!gadget || !channelId) return false;
    const yes = await fromThisGadget(gadget, channelId, new Date());
    s.held.set(agentId, yes);
    return yes;
  };

  /** Whether the person's last message in the DM before `at` was sent from this gadget (its `meta.via`). */
  const fromThisGadget = async (gadget: GadgetRow, channelId: string, at: Date) => {
    const [last] = await db
      .select({ meta: schema.messages.meta })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.orgId, gadget.orgId),
          eq(schema.messages.channelId, channelId),
          eq(schema.messages.authorUserId, gadget.userId),
          lte(schema.messages.createdAt, at),
          isNull(schema.messages.deletedAt),
        ),
      )
      .orderBy(desc(schema.messages.createdAt))
      .limit(1);
    const via = last?.meta?.via as { gadgetId?: unknown } | undefined;
    return via?.gadgetId === gadget.id;
  };

  /** Follows the person's DM with an agent (once). */
  const follow = (ws: GadgetSocket, s: GadgetSession, agentId: string, channelId: string) => {
    if (s.channels.has(channelId)) return;
    const unsub = pubsub.subscribe(channelTopic(channelId), (event) => {
      void onChannelEvent(ws, s, agentId, event).catch((error) =>
        log.warn("gadget event failed", { error: String(error) }),
      );
    });
    s.channels.set(channelId, { agentId, unsub });
  };

  const select = async (ws: GadgetSocket, s: GadgetSession, agentId: string) => {
    if (!s.gadget) return;
    try {
      const { channelId } = await gadgetChannel(db, s.gadget, agentId);
      follow(ws, s, agentId, channelId);
      s.agentId = agentId;
      s.channelId = channelId;
      send(ws, { type: "selected", agentId });
    } catch {
      send(ws, { type: "error", code: "agent_unavailable", message: "This agent can't talk to you from here." });
    }
  };

  /** Every DM the person already has with one of the gadget's agents: their replies reach the gadget too. */
  const followAll = async (ws: GadgetSocket, s: GadgetSession, gadget: GadgetRow) => {
    const peers = await gadgetPeers(db, gadget);
    s.peers = new Set(peers.map((p) => p.agentId));
    const dms = await listDms(db, gadget.userId, gadget.orgId);
    for (const dm of dms) {
      if (dm.with.type === "agent" && s.peers.has(dm.with.id)) follow(ws, s, dm.with.id, dm.channelId);
    }
    for (const id of s.peers) await refreshLine(ws, s, id).catch(() => undefined);
  };

  /**
   * The last exchange with an agent, for the gadget to read again: the person's last message there from this gadget
   * (else from anywhere) and the agent's reply after it. Text only, cut short: a gadget keeps no history.
   */
  const lastExchange = async (ws: GadgetSocket, gadget: GadgetRow, agentId: string) => {
    const { channelId } = await gadgetChannel(db, gadget, agentId);
    const m = schema.messages;
    const mine = await db
      .select({ body: m.body, meta: m.meta, createdAt: m.createdAt })
      .from(m)
      .where(
        and(
          eq(m.orgId, gadget.orgId),
          eq(m.channelId, channelId),
          eq(m.authorUserId, gadget.userId),
          isNull(m.threadId),
          isNull(m.deletedAt),
        ),
      )
      .orderBy(desc(m.createdAt))
      .limit(20);
    const fromGadget = (row: (typeof mine)[number]) =>
      (row.meta?.via as { gadgetId?: unknown } | undefined)?.gadgetId === gadget.id;
    const asked = mine.find(fromGadget) ?? mine[0];
    const answers = await db
      .select({ body: m.body, meta: m.meta, createdAt: m.createdAt })
      .from(m)
      .where(
        and(
          eq(m.orgId, gadget.orgId),
          eq(m.channelId, channelId),
          eq(m.authorAgentId, agentId),
          isNull(m.threadId),
          isNull(m.deletedAt),
          ...(asked ? [gte(m.createdAt, asked.createdAt)] : []),
        ),
      )
      .orderBy(asked ? asc(m.createdAt) : desc(m.createdAt))
      .limit(20);
    const replies = answers.filter((a) => kindOf(a.meta) === "reply" || kindOf(a.meta) === "ask");
    const reply = asked ? replies.at(-1) : replies[0];
    send(ws, {
      type: "last",
      agentId,
      heard: asked ? cut(asked.body, 400) : "",
      reply: reply ? cut(speakable(reply.body), 1500) : "",
      at: (reply ?? asked)?.createdAt.toISOString() ?? null,
    });
  };

  /** The version on offer for this Charm, when it is newer than the one it runs (`offer`: it shows it on its screen). */
  const sendOffer = async (ws: GadgetSocket, s: GadgetSession) => {
    const gadget = s.gadget;
    if (!gadget || !deps.firmware) return;
    const offer = await deps.firmware.offer(gadgetBoard(gadget), gadget.firmware);
    if (!offer || !isNewer(offer.version, gadget.firmware)) {
      // It runs the newest one (it may have just installed it): its notice in the app is done.
      if (offer) await settleGadgetUpdate({ db, pubsub }, gadget).catch(() => undefined);
      return;
    }
    send(ws, { type: "offer", version: offer.version, notes: offer.notes, important: offer.important });
  };

  const hello = async (ws: GadgetSocket, s: GadgetSession, frame: Record<string, unknown>) => {
    const gadget = typeof frame.token === "string" ? await authenticateGadget(db, frame.token) : null;
    if (!gadget) {
      send(ws, { type: "error", code: "unauthorized", message: "Pair the gadget again." });
      ws.close(4401, "unauthorized");
      return;
    }
    // The version the gadget says it runs now (the row read before hello has the one before an update).
    s.gadget = typeof frame.firmware === "string" ? { ...gadget, firmware: frame.firmware } : gadget;
    s.speak = frame.speak !== false;
    s.stream = frame.stream === true;
    s.opus = Array.isArray(frame.formats) && frame.formats.includes("opus");
    s.decides = typeof frame.firmware === "string" && firmwareAtLeast(frame.firmware, [0, 14, 1]);
    await touchGadget(db, gadget.id, {
      firmware: typeof frame.firmware === "string" ? frame.firmware : undefined,
      board: typeof frame.board === "string" ? frame.board : undefined,
    });
    s.subs.push(
      pubsub.subscribe(orgTopic(gadget.orgId), (event) => {
        // Workspace broadcasts come wrapped (`publishOrgEvent`).
        const inner = event.type === "org.broadcast" ? (event.event as RealtimeEvent | undefined) : event;
        if (inner?.type === "agents.changed") {
          void sendAgents(ws, gadget, "agents").catch(() => undefined);
          void followAll(ws, s, gadget).catch(() => undefined);
        } else if (inner?.type === "agent.status" && typeof inner.agentId === "string") {
          void refreshLine(ws, s, inner.agentId).catch(() => undefined);
        }
      }),
      pubsub.subscribe(GADGET_CONTROL_TOPIC, (event) => {
        if (event.type === "gadget.revoke" && event.gadgetId === gadget.id) ws.close(4401, "removed");
        // The person's "Atualizar" in the app: their confirmation, so the gadget installs without asking again.
        if (event.type === "gadget.update" && event.gadgetId === gadget.id && typeof event.version === "string")
          send(ws, { type: "update", version: event.version });
        // Its person asked to see the screen: the gadget sends one picture, nothing more.
        if (event.type === "gadget.screen" && event.gadgetId === gadget.id) send(ws, { type: "screen" });
        // A new release came out: every connected Charm hears of it, for its own board.
        if (event.type === "gadget.firmware") void sendOffer(ws, s).catch(() => undefined);
      }),
      pubsub.subscribe(userTopic(gadget.orgId, gadget.userId), (event) => {
        if (event.type === "voice.dropped") send(ws, { type: "heard", agentId: s.agentId, text: "" });
      }),
    );
    await sendAgents(ws, gadget, "ready");
    await followAll(ws, s, gadget);
    await pendingDecisions(ws, s).catch((error) => log.warn("gadget decisions failed", { error: String(error) }));
    void sendOffer(ws, s).catch(() => undefined);
    log.info("gadget connected", { gadgetId: gadget.id, orgId: gadget.orgId });
  };

  const screenPart = (s: GadgetSession, part: Uint8Array) => {
    const shot = s.shot;
    if (!shot || !s.gadget) return;
    shot.parts.push(part);
    shot.got += part.byteLength;
    if (shot.got < shot.bytes) return;
    s.shot = null;
    const all = new Uint8Array(shot.got);
    let at = 0;
    for (const p of shot.parts) {
      all.set(p, at);
      at += p.byteLength;
    }
    const png = rgb565ToPng(all, shot.w, shot.h);
    noteGadgetScreen(s.gadget.id, { png, at: Date.now(), asleep: shot.asleep });
    if (deps.screenDir)
      void Bun.write(join(deps.screenDir, `${s.gadget.id}.png`), png).catch((error) =>
        log.warn("gadget screen not saved", { error: String(error) }),
      );
  };

  const talkEnd = async (ws: GadgetSocket, s: GadgetSession) => {
    const parts = s.talk;
    s.talk = null;
    if (parts) {
      log.info("gadget speech", {
        format: s.talkDecoder ? "opus" : "pcm",
        kbytes: Math.round(s.talkWire / 1024),
        audioMs: Math.round((s.talkBytes / 2 / RATE) * 1000),
      });
    }
    s.talkDecoder?.close();
    s.talkDecoder = null;
    const gadget = s.gadget;
    const voice = deps.voice();
    const agentId = s.agentId;
    if (!parts || !gadget || !s.channelId) return;
    if (!voice) {
      send(ws, { type: "error", code: "voice_unavailable", message: "Voice messages are off on this server." });
      return;
    }
    // A plan that answers only its owner: no run would start, so say why now, as the app does before it sends.
    const kept = agentId ? await aiOf(gadget, agentId) : null;
    if (agentId && kept && "keptOut" in kept) {
      send(ws, { type: "failed", agentId, title: "Não te atende", text: kept.full });
      send(ws, { type: "agent", agentId, state: "idle" });
      return;
    }
    const pcm = new Uint8Array(s.talkBytes);
    let at = 0;
    for (const p of parts) {
      pcm.set(p, at);
      at += p.byteLength;
    }
    if (pcm.byteLength < MIN_TALK_BYTES) {
      send(ws, { type: "heard", agentId, text: "" });
      return;
    }
    try {
      await acceptVoiceClip(voice, gadget.userId, gadget.orgId, s.channelId, {
        audio: wavOfPcm16(pcm, RATE),
        contentType: "audio/wav",
        durationMs: Math.round((pcm.byteLength / 2 / RATE) * 1000),
        peaks: [],
        clientId: `gadget-${crypto.randomUUID()}`,
        // Shown in the apps as sent "via Gadget", like a message from a connected AI app (ADR 0119).
        via: { kind: "app", name: "Gadget", brand: null, gadgetId: gadget.id },
      });
      if (agentId) s.held.set(agentId, true);
      send(ws, { type: "sent", agentId });
    } catch (error) {
      log.warn("gadget voice clip refused", { error: String(error) });
      send(ws, { type: "error", code: "voice_refused", message: String((error as Error).message ?? error) });
    }
  };

  return {
    path: GADGET_CONNECT_PATH,

    upgrade(req: Request, server: Bun.Server<GadgetSocketData>): Response | undefined {
      if (req.headers.get("origin")) return new Response("Browsers can't connect here", { status: 403 });
      const data: GadgetSocketData = { kind: "gadget", session: null };
      return server.upgrade(req, { data }) ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    },

    open(ws: GadgetSocket) {
      ws.data.session = {
        gadget: null,
        agentId: null,
        channelId: null,
        talk: null,
        talkBytes: 0,
        talkDecoder: null,
        talkWire: 0,
        subs: [],
        channels: new Map(),
        peers: new Set(),
        lines: new Map(),
        speaking: Promise.resolve(),
        speak: true,
        stream: false,
        opus: false,
        held: new Map(),
        busy: new Set(),
        decisions: new Map(),
        reacted: new Set(),
        decides: false,
        shot: null,
      };
    },

    async message(ws: GadgetSocket, raw: string | Buffer) {
      const s = ws.data.session;
      if (!s) return;
      if (typeof raw !== "string") {
        if (s.shot) return screenPart(s, new Uint8Array(raw));
        // Audio while talking.
        if (!s.talk) return;
        s.talkWire += raw.byteLength;
        let pcm: Uint8Array = new Uint8Array(raw);
        if (s.talkDecoder) {
          try {
            const out = s.talkDecoder.decode(pcm);
            pcm = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
          } catch {
            return; // a packet it cannot read: that bit of speech is lost, not the rest
          }
        }
        if (s.talkBytes + pcm.byteLength > MAX_TALK_BYTES) return;
        s.talk.push(pcm);
        s.talkBytes += pcm.byteLength;
        return;
      }
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(raw);
      } catch {
        return;
      }
      if (frame.type === "hello") return hello(ws, s, frame);
      if (!s.gadget) return ws.close(4401, "hello first");
      switch (frame.type) {
        case "ping":
          return send(ws, { type: "pong" });
        case "select":
          if (typeof frame.agentId === "string") await select(ws, s, frame.agentId);
          return;
        case "talk.start": {
          s.talk = [];
          s.talkBytes = 0;
          s.talkWire = 0;
          s.talkDecoder?.close();
          s.talkDecoder = null;
          const opus = frame.format === "opus" ? await loadOpus() : null;
          if (frame.format === "opus" && !opus) {
            s.talk = null;
            send(ws, { type: "error", code: "voice_format", message: "This server can't read Opus speech." });
            return;
          }
          s.talkDecoder = opus?.decoder(RATE) ?? null;
          return;
        }
        case "talk.cancel":
          s.talk = null;
          s.talkDecoder?.close();
          s.talkDecoder = null;
          return;
        case "talk.end":
          return talkEnd(ws, s);
        case "prefs":
          if (typeof frame.speak === "boolean") s.speak = frame.speak;
          return;
        case "screen": {
          if (typeof frame.error === "string") {
            noteGadgetScreen(s.gadget.id, new Error(`gadget: ${frame.error.slice(0, 40)}`));
            return;
          }
          const w = Number(frame.w);
          const h = Number(frame.h);
          const bytes = Number(frame.bytes);
          if (frame.format !== "rgb565be" || !(w > 0 && w <= 1024 && h > 0 && h <= 1024) || bytes !== w * h * 2) return;
          s.shot = { w, h, bytes, asleep: frame.asleep === true, parts: [], got: 0 };
          return;
        }
        case "update.status": {
          const state = frame.state;
          if (state !== "installing" && state !== "busy" && state !== "failed") return;
          const text = typeof frame.text === "string" ? frame.text.slice(0, 160) : "";
          const version = state === "installing" ? text : "";
          noteGadgetUpdate(s.gadget.id, { state, version: version || "", text: state === "installing" ? "" : text });
          log.info("gadget update", { gadgetId: s.gadget.id, firmware: s.gadget.firmware, state, text });
          return;
        }
        case "decide":
          if (typeof frame.id === "string") await decide(ws, s, frame.id, frame.answer === "yes");
          return;
        case "last":
          if (typeof frame.agentId === "string" && s.gadget) {
            await lastExchange(ws, s.gadget, frame.agentId).catch(() =>
              send(ws, { type: "last", agentId: frame.agentId, heard: "", reply: "", at: null }),
            );
          }
          return;
        case "stats": {
          // Numbers only, for reading how the gadget spends its battery.
          const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
          const keys = [
            "mv",
            "pct",
            "chg",
            "usb",
            "rssi",
            "cpu",
            "fps",
            "frameMs",
            "screen",
            "awakeS",
            "upS",
            "heap",
            "wDrops",
            "wReason",
            "wsDrops",
            "dozeS",
            "sentFps",
            "frameUs",
            // Memory (0.17.10): the least internal RAM free since boot, its largest block, PSRAM free (KB), and the
            // least stack each task had left (bytes; -1 when it isn't running).
            "heapMin",
            "heapBig",
            "psram",
            "stMain",
            "stUpd",
            "stPlay",
            "stWifi",
            "stTalk",
            "stWs",
            "stShot",
          ];
          const stats = Object.fromEntries(keys.map((k) => [k, n(frame[k])]));
          // Its minute numbers also say it is still here (the app's Devices shows it online).
          await touchGadget(db, s.gadget.id, {}).catch(() => undefined);
          log.info("gadget stats", { gadgetId: s.gadget.id, firmware: s.gadget.firmware, ...stats });
          return;
        }
      }
    },

    close(ws: GadgetSocket) {
      const s = ws.data.session;
      if (!s) return;
      for (const c of s.channels.values()) c.unsub();
      for (const unsub of s.subs) unsub();
      s.talkDecoder?.close();
      ws.data.session = null;
    },
  };
}

export type GadgetSockets = ReturnType<typeof createGadgetSockets>;
