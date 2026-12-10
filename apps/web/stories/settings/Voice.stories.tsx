import type { Meta, StoryObj } from "@storybook/react-vite";
import { ORG_ID } from "../app";
import { settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Voice",
  parameters: { covers: { route: "/org/$orgId/settings/$section" } },
} satisfies Meta;
export default meta;

/** Settings › Voice, as the workspace's owner sees it. */
export const Voice: StoryObj = { ...settingsScreen(`/org/${ORG_ID}/settings/voice`), tags: ["long-text"] };

/** The installation's owner picks the voice of voice gadgets: Gemini saved, the server's own setting behind it. */
export const GadgetVoice: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/voice`, {
  state: (s) => {
    s.voiceOut = {
      provider: "gemini",
      url: null,
      model: null,
      voice: "Kore",
      hint: "a1b2",
      state: "ok",
      env: { provider: "gemini", voice: "Achird" },
    };
    return s;
  },
});
