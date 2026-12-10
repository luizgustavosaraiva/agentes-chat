# 0295. Charms: voice gadgets that talk to a person's agents

- Status: Proposed
- Date: 2026-12-10
- Code: `packages/engine/src/gadgets.ts` (pairing, invitations, `notifyGadgetPairRequest`, the agents a gadget lists),
  `apps/server/src/routes/gadgets.ts` (the device's public routes and the app's), `apps/server/src/realtime/gadgets.ts`
  (the socket `/api/gadgets/connect`), `packages/engine/src/voice-out-settings.ts` and
  `packages/adapters/src/voice-out.ts` (who speaks the replies), tables `gadgets`, `gadget_pair_codes`,
  `gadget_invites`; web `components/devices/GadgetRows.tsx`, `ConnectCharm.tsx`, `pages/GadgetConnectPage.tsx`,
  `components/GadgetVoice.tsx`, `pages/agent/VoiceCard.tsx`

## Context

Talking to an agent means opening an app. A small device with a screen, a microphone, a speaker and a button (an
ESP32-S3 board, the "Charm", whose firmware is a project of its own) is faster for a quick ask with busy hands, and
lets a person decide an approval away from a screen. Nothing lets hardware without a browser join a workspace today,
take its audio, or speak an agent's reply.

## Decision

1. **A gadget belongs to one person in one workspace.** It talks, for that person, to the agents they may talk to
   (`canTalkTo`, the right hand first, ADR 0137), each in the person's own DM with that agent: what it hears is the
   person's own voice message (ADR 0100), never a message of its own. Its token (`agg_…`) is stored as a SHA-256,
   shown in Settings › Devices beside computers and phones, and removing it closes its socket on every replica.
2. **Pairing is a device code**, as a computer's (ADR 0036 §5) and RFC 8628's shape: the gadget asks for a code
   (`POST /api/gadgets/pair`), shows it with a QR code to `/conectar-charm?code=`, and polls
   (`/api/gadgets/pair/token`) until the person, signed in, compares the code, picks the workspace and accepts; the
   token is given once. "It wasn't me" refuses it; codes last 10 minutes, ten open per address.
3. **Without a QR code, by invitation**, as a computer's connect link: "Connect a device › Agentes Charm" makes a
   one-use invitation (`gadget_invites`, 30 minutes, five open per person, its SHA-256 stored) and opens the firmware's
   install page with this server's address and the invitation (`?servidor=…&convite=…`). The page writes both into the
   Charm over the USB cable with the Wi-Fi; the Charm sends the invitation with its request for a code. Its person
   alone gets a waiting `gadget_pair_request` notification, with a sound and a push, naming the code: it opens the
   same page, the invitation's workspace picked. Accepting is still comparing the code; nobody else can accept it
   (`gadget.invited_elsewhere`). The notification closes when the code is accepted, refused or expires. An invitation
   that is unknown, used or expired gets `invite: "invalid"`, and the QR code still works.
4. **One socket per gadget**, `GET /api/gadgets/connect`, its token in the first frame and no cookie or Origin (a
   browser is refused). Push-to-talk audio goes up as Opus (or PCM), is decoded here and handed to the speech chain;
   the agent's replies, working lines (`say_now`, ADR 0207), long work (ADR 0121) and cards that wait on the person
   (approvals) come down named by `agentId`. The gadget never holds a key: every model call is the server's, through
   the Model Gateway.
5. **Voices are the server's.** Who speaks replies on Charms is a setting of the installation (a local server,
   Gemini or ElevenLabs, keys encrypted like Jev's, ADR 0073); each agent may have its own voice, the right hand
   included, chosen on its page. A provider's refusal is said in words (`voice_out.*`), never as a silent Charm.
6. **Optional.** A server where nobody pairs a gadget has nothing running for them: no socket is open, no job is
   queued. Firmware updates are ADR 0294.

## Consequences

- A person can pair a Charm to a self-hosted server without typing its address on the device.
- The install page is the firmware project's (GitHub Pages of `GADGET_FIRMWARE_REPO`); a server without that variable
  shows the address and the invitation to type there.
- An invitation is a bearer secret for 30 minutes: whoever holds it can make its person's phone ring, never pair
  without that person comparing the code and accepting.
- The phone app lists no Charms yet: its notification opens Devices, and accepting is on the web.
