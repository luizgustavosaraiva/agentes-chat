import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { GADGET_FIRST_BOARD } from "@agenteschat/engine";
import { parseReleaseBody } from "./routes/desktop";

/**
 * Where a Charm's firmware comes from (ADR 0294): the newest release of a public GitHub repository
 * (`GADGET_FIRMWARE_REPO`), read every few minutes, so a new tag reaches every server and every Charm with nothing
 * copied by hand; else, or when GitHub doesn't answer, a folder (`GADGET_FIRMWARE_DIR`) for a server with no internet.
 * Either way a release holds `manifest.json`, `{ version, notes, boards: { "<board>": "<file>" } }`, and one file per
 * board: each board's firmware is built for its pins and chips, and a Charm is never offered another board's.
 */

export interface Firmware {
  version: string;
  notes: string;
  bytes: Uint8Array;
  sha256: string;
  /** The release says every Charm older than this should update (`min-version: x.y.z` in its notes). */
  minVersion?: string;
}

/** What the app and the Charm are told before anything is downloaded. */
export interface FirmwareOffer {
  version: string;
  notes: string;
  /** The Charm runs a version older than the release's `min-version`: the notice says it matters. */
  important: boolean;
}

interface Manifest {
  version: string;
  notes: string;
  boards: Record<string, string>;
  /** The first form, `{ version, notes, file }`: one file, the first board's, made before boards were named in it. */
  legacy: boolean;
}

const RELEASE_TTL_MS = 10 * 60_000;
const SEMVER = /^\d+\.\d+\.\d+$/;
const MAX_FIRMWARE_BYTES = 8 * 1024 * 1024;

/** "0.17.10" against "0.17.9", part by part: negative when `a` is older. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Whether `offered` is newer than the version a Charm runs (an unknown one is older than any). */
export const isNewerFirmware = (offered: string, running: string | null | undefined) =>
  !running || !SEMVER.test(running) || compareVersions(offered, running) > 0;

function manifestOf(raw: unknown): Manifest | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as { version?: unknown; notes?: unknown; boards?: unknown; file?: unknown };
  if (typeof m.version !== "string" || !SEMVER.test(m.version)) return null;
  // The first form, `{ version, notes, file }`, is the first board's.
  const listed =
    m.boards && typeof m.boards === "object" ? (m.boards as Record<string, unknown>) : { [GADGET_FIRST_BOARD]: m.file };
  const boards: Record<string, string> = {};
  for (const [board, file] of Object.entries(listed))
    if (typeof file === "string" && file && !file.includes("/") && !file.includes("..")) boards[board] = file;
  return {
    version: m.version,
    notes: typeof m.notes === "string" ? m.notes.slice(0, 200) : "",
    boards,
    legacy: !(m.boards && typeof m.boards === "object"),
  };
}

/** A file built for another board would leave this one without screen or sound: its name is inside it. */
const builtFor = (bytes: Uint8Array, board: string) => Buffer.from(bytes).includes(`AGBOARD=${board}\0`);

const firmwareOf = (m: Manifest, bytes: Uint8Array, minVersion?: string): Firmware => ({
  version: m.version,
  notes: m.notes,
  bytes,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  ...(minVersion ? { minVersion } : {}),
});

/** The folder: read again only when its manifest or a board's file changes. */
function folderSource(dir: string) {
  const cache = new Map<string, { key: string; firmware: Firmware }>();
  return async (board: string): Promise<Firmware | null> => {
    try {
      const m = manifestOf(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
      const file = m?.boards[board];
      if (!m || !file) return null;
      const path = join(dir, file);
      const key = `${m.version}:${(await stat(path)).mtimeMs}`;
      const cached = cache.get(board);
      if (cached?.key === key) return cached.firmware;
      const bytes = new Uint8Array(await readFile(path)).slice();
      if (!builtFor(bytes, board) && !(board === GADGET_FIRST_BOARD && m.legacy)) return null;
      const firmware = firmwareOf(m, bytes);
      cache.set(board, { key, firmware });
      return firmware;
    } catch {
      return null;
    }
  };
}

interface GitHubRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string | null;
  assets?: { name: string; browser_download_url: string; size?: number }[];
}

/** The newest release of a public repository (`owner/name`): its manifest at once, each board's file when asked. */
function repoSource(repo: string, http: typeof fetch, now: () => number) {
  let release: {
    at: number;
    value: { manifest: Manifest; minVersion?: string; urls: Map<string, string> } | null;
  } | null = null;
  const files = new Map<string, Firmware>();
  const headers = { accept: "application/vnd.github+json", "user-agent": "agentes.chat" };

  async function latest() {
    if (release && now() - release.at < RELEASE_TTL_MS) return release.value;
    const res = await http(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    const r = (await res.json()) as GitHubRelease;
    const urls = new Map((r.assets ?? []).map((a) => [a.name, a.browser_download_url]));
    const manifestUrl = urls.get("manifest.json");
    let value: { manifest: Manifest; minVersion?: string; urls: Map<string, string> } | null = null;
    if (!r.draft && !r.prerelease && manifestUrl) {
      const m = await http(manifestUrl, { headers: { "user-agent": "agentes.chat" } });
      const manifest = m.ok ? manifestOf(await m.json()) : null;
      if (manifest) value = { manifest, minVersion: parseReleaseBody(r.body).minVersion, urls };
    }
    release = { at: now(), value };
    return value;
  }

  return {
    async manifest() {
      const r = await latest();
      return r ? { ...r.manifest, minVersion: r.minVersion } : null;
    },
    async firmware(board: string): Promise<Firmware | null> {
      const r = await latest();
      const file = r?.manifest.boards[board];
      const url = file ? r.urls.get(file) : undefined;
      if (!r || !file || !url) return null;
      const key = `${r.manifest.version}:${board}`;
      const cached = files.get(key);
      if (cached) return cached;
      const res = await http(url, { headers: { "user-agent": "agentes.chat" } });
      if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${file}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_FIRMWARE_BYTES || !builtFor(bytes, board)) return null;
      const firmware = firmwareOf(r.manifest, bytes, r.minVersion);
      // One version per board is kept: an older one is never asked for again.
      for (const k of files.keys()) if (k.endsWith(`:${board}`)) files.delete(k);
      files.set(key, firmware);
      return firmware;
    },
  };
}

export interface FirmwareSourceOptions {
  dir?: string;
  repo?: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: { warn: (msg: string, data?: Record<string, unknown>) => void };
}

export function createFirmwareSource(options: FirmwareSourceOptions) {
  const http = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const folder = options.dir ? folderSource(options.dir) : null;
  const repo = options.repo ? repoSource(options.repo, http, now) : null;
  let warned = 0;
  const failed = (error: unknown) => {
    // Once in a while, not every Charm's ask: GitHub away is expected now and then, and the folder answers meanwhile.
    if (now() - warned > RELEASE_TTL_MS) {
      warned = now();
      options.log?.warn("gadget firmware: GitHub didn't answer", { error: String(error) });
    }
  };

  /** The newest firmware for a board, with its bytes: the repository's, else the folder's. */
  async function newest(board: string): Promise<Firmware | null> {
    if (repo) {
      try {
        const f = await repo.firmware(board);
        if (f) return f;
      } catch (error) {
        failed(error);
      }
    }
    return folder ? folder(board) : null;
  }

  return {
    enabled: Boolean(folder || repo),
    newest,

    /**
     * The version on offer for a board (null: nothing for it), whatever the Charm runs: the app and the Charm compare.
     * `important` when `running` is older than the release's `min-version`.
     */
    async offer(board: string, running?: string | null): Promise<FirmwareOffer | null> {
      const f = await newest(board);
      if (!f) return null;
      const important = Boolean(f.minVersion && running && compareVersions(running, f.minVersion) < 0);
      return { version: f.version, notes: f.notes, important };
    },

    /** The newest version the repository has now (no download), for the watch that tells Charms; null without one. */
    async latestVersion(): Promise<string | null> {
      if (!repo) return null;
      try {
        return (await repo.manifest())?.version ?? null;
      } catch (error) {
        failed(error);
        return null;
      }
    },
  };
}

export type FirmwareSource = ReturnType<typeof createFirmwareSource>;

const sources = new Map<string, FirmwareSource>();

/** One source per server process for its settings: the routes and the Charms' sockets share its cache. */
export function firmwareSourceOf(
  config: { GADGET_FIRMWARE_DIR?: string; GADGET_FIRMWARE_REPO?: string },
  log?: FirmwareSourceOptions["log"],
): FirmwareSource {
  const key = `${config.GADGET_FIRMWARE_DIR ?? ""}|${config.GADGET_FIRMWARE_REPO ?? ""}`;
  let source = sources.get(key);
  if (!source) {
    source = createFirmwareSource({ dir: config.GADGET_FIRMWARE_DIR, repo: config.GADGET_FIRMWARE_REPO, log });
    sources.set(key, source);
  }
  return source;
}
