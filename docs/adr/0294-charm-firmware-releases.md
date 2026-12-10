# 0294. Charm firmware releases: read from GitHub, told to every Charm and its person

- Status: Proposed
- Date: 2026-12-09
- Code: `apps/server/src/gadget-firmware.ts` (`createFirmwareSource`, `firmwareSourceOf`), `apps/server/src/routes/gadgets.ts`
  (the firmware routes and the offers in the list of gadgets), `apps/server/src/realtime/gadgets.ts` (the `offer` frame,
  the watch), `packages/engine/src/gadgets.ts` (`notifyGadgetUpdates`, `settleGadgetUpdate`), the `gadget_update`
  notification; config `GADGET_FIRMWARE_REPO` beside `GADGET_FIRMWARE_DIR`

## Context

A server offered Charm firmware from a folder (`GADGET_FIRMWARE_DIR`): every release meant copying `manifest.json` and one
file per board there and restarting or redeploying, by hand, on every server. A Charm learned of a new version only
when it asked (every six hours), and its person only by opening Devices. The desktop app has none of this: the server
reads its releases from GitHub (ADR 0036 §9), with a `min-version` line for the updates that matter.

## Decision

1. A server with `GADGET_FIRMWARE_REPO` (`owner/name`, a public repository) reads its newest published release every
   ten minutes: `manifest.json` (`{ version, notes, boards: { "<board>": "<file>" } }`) and, the first time a Charm of
   a board asks, that board's file, kept in memory, one version per board. A file must name its board inside it
   (`AGBOARD=<board>`) and be under 8 MB, or it is not offered. No token: the repository is public.
2. A `min-version: x.y.z` line in the release's notes, as the desktop's, marks the update important for a Charm older
   than it. The offer says `important`; installing stays the person's (on the Charm or with "Atualizar" in the app).
3. When GitHub doesn't answer, the folder is offered (a server without internet keeps working as before); the failure
   is logged once in ten minutes.
4. On connecting, a Charm whose board has a newer version hears `{type:"offer", version, notes, important}`. When a new
   version comes out, every connected Charm hears it at once (`gadget.firmware` on the control topic, all replicas).
   Firmware that doesn't know the frame ignores it and still asks every six hours.
5. Its person gets one `gadget_update` row in the inbox per Charm and version (`gadget_update:<gadgetId>:<version>`, so
   restarts and replicas say nothing twice), opening Devices. A newer version closes the older row; a Charm that
   connects running the version on offer closes its own. Inbox only: no push, the Charm says it on its screen.

## Consequences

- Publishing a firmware is tagging it in its repository: no copy, no redeploy.
- Every server reads one public repository; a server that wants another firmware points `GADGET_FIRMWARE_REPO` at its
  own fork, or leaves it unset and uses the folder.
- The bytes come from GitHub over HTTPS and the Charm checks the SHA-256 the server computes, as before. A compromised
  repository could publish firmware: the board check, the person's confirmation and the Charm's rollback on a failed
  first start limit what it does, the same trust as the folder's.
