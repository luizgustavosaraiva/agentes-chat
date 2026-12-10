import type { Meta, StoryObj } from "@storybook/react-vite";
import { ORG_ID } from "../app";
import { asMember, settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Devices",
  parameters: { covers: { route: "/org/$orgId/settings/$section" } },
} satisfies Meta;
export default meta;

/** Settings › Devices, as the workspace's owner sees it. */
export const Devices: StoryObj = { ...settingsScreen(`/org/${ORG_ID}/settings/devices`), tags: ["long-text"] };

/** The same section for a member with no extra permissions. */
export const Member: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/devices`, { state: asMember });

const AT = "2026-12-08T03:00:00.000Z";

/** My voice gadgets: one connected with a newer firmware to install, one installing, one offline. */
export const Gadgets: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/devices`, {
  state: (s) => {
    const gadget = (id: string, name: string, firmware: string, online: boolean) => ({
      id,
      name,
      model: "ESP32-S3 1.54",
      board: "waveshare-154",
      firmware,
      lastSeenAt: AT,
      createdAt: AT,
      online,
      update: null,
    });
    s.gadgets = {
      firmware: { version: "0.15.2", notes: "Atualizar pelo app" },
      gadgets: [
        gadget("00000000-0000-4000-8000-0000000000a1", "Gadget da mesa", "0.15.1", true),
        {
          ...gadget("00000000-0000-4000-8000-0000000000a2", "Gadget da cozinha", "0.15.1", true),
          update: { state: "installing", version: "0.15.2", text: "", at: AT },
        },
        gadget("00000000-0000-4000-8000-0000000000a3", "Gadget do carro", "0.14.3", false),
      ],
    };
    return s;
  },
});
