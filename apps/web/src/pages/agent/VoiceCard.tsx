import { useAgentVoices } from "@agenteschat/client";
import { Card } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";
import { AgentVoicePicker } from "@/components/AgentVoice";
import { CardHead, useAgentEdit } from "./context";

/**
 * Configurações → Voz no gadget: its own voice on voice gadgets, saved at once, outside the page's save bar. Only
 * where gadgets have a voice set up.
 */
export function VoiceCard() {
  const { t } = useTranslation();
  const { agent } = useAgentEdit();
  if (!useAgentVoices().data) return null;
  return (
    <Card as="section" className="agp-card" aria-labelledby="agp-voice">
      <CardHead id="agp-voice" icon="volume" title={t("agentVoice.title")} subtitle={t("agentVoice.subtitle")} />
      <AgentVoicePicker agent={agent} />
    </Card>
  );
}
