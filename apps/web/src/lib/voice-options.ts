import type { VoiceOutOption, VoiceOutProvider } from "@agenteschat/client";
import type { SelectOption } from "@agenteschat/ui";
import type { TFunction } from "i18next";

/**
 * A provider's voice as a row of a voice list (Charm voice in Settings, an agent's own voice): its name, then its
 * style in the person's words (Gemini's are ours to translate) and, for a voice the provider keeps for paid plans,
 * "Paid plan", so nobody has to try it to find out.
 */
export function voiceOption(t: TFunction, provider: VoiceOutProvider | null, voice: VoiceOutOption): SelectOption {
  const style = !voice.style
    ? undefined
    : provider === "gemini"
      ? t(`voiceSetup.gadget.styles.${voice.style}`, { defaultValue: voice.style })
      : voice.style;
  const words = [style, voice.paidOnly ? t("voiceSetup.gadget.paidOnly") : undefined].filter(Boolean);
  return { value: voice.id, label: voice.name, description: words.length ? words.join(" · ") : undefined };
}
