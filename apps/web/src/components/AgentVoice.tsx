import type { Agent } from "@agenteschat/client";
import { useAgentVoices, useApi, useUpdateAgent } from "@agenteschat/client";
import { editsAgent, managesAgent } from "@agenteschat/client/lib/audience";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  SearchSelect,
  type SelectOption,
  SettingNote,
} from "@agenteschat/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { voiceOption } from "@/lib/voice-options";
import "./agent-voice.css";

/** The value of "the server's voice" in the list: the agent keeps none of its own. */
const SERVER = "";

/**
 * The agent's own voice on voice gadgets: the provider's voices (Configurações › Voz › Voz dos gadgets), searchable,
 * the first "the server's voice"; a pick saves at once, and Ouvir plays a sentence in it. Who edits the agent picks,
 * everyone else reads it. Nothing where gadgets have no voice set up.
 */
export function AgentVoicePicker({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const voices = useAgentVoices().data;
  const update = useUpdateAgent(org.id, agent.id);
  const editable = editsAgent(agent) || managesAgent(agent);
  const [hearing, setHearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  useEffect(() => () => audio.current?.pause(), []);
  if (!voices) return null;

  const pending = update.isPending ? update.variables?.voice : undefined;
  const kept = (pending !== undefined ? pending : agent.voice) ?? SERVER;
  // A voice the provider in use doesn't list (left by another provider) is spoken in the server's voice: show that.
  const value = kept && voices.voices.length && !voices.voices.some((v) => v.id === kept) ? SERVER : kept;
  const own = voices.voices.map((v) => voiceOption(t, voices.provider, v));
  // A provider that lists no voices: the one kept stays listed, so what is saved never shows empty.
  if (value && !own.some((o) => o.value === value)) own.unshift({ value, label: value });
  const options: SelectOption[] = [
    {
      value: SERVER,
      label: voices.voice ? t("agentVoice.server", { voice: voices.voice }) : t("agentVoice.serverPlain"),
      description: t("agentVoice.serverHint"),
    },
    ...own,
  ];

  const pick = (voice: string) => {
    setError(null);
    update.mutate({ voice: voice || null }, { onError: (e) => setError(errorText(t, e)) });
  };
  const hear = async () => {
    setError(null);
    setHearing(true);
    try {
      const wav = await api.system.agentVoiceSample(
        value || voices.voice || "",
        t("agentVoice.sample", { name: agent.name }),
      );
      audio.current?.pause();
      const player = new Audio(URL.createObjectURL(wav));
      audio.current = player;
      await player.play();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setHearing(false);
    }
  };

  return (
    <div className="agent-voice">
      <span className="agent-voice__line">
        <SearchSelect
          className="agent-voice__select"
          value={value}
          onValueChange={pick}
          options={options}
          disabled={!editable}
          aria-label={t("agentVoice.title")}
          labels={{
            search: t("voiceSetup.gadget.voiceSearch"),
            searchPlaceholder: t("voiceSetup.gadget.voiceSearch"),
            noResults: t("voiceSetup.gadget.voiceNone"),
            list: t("agentVoice.title"),
          }}
        />
        <Button icon="play" loading={hearing} disabled={!value && !voices.voice} onClick={() => void hear()}>
          {t("agentVoice.hear")}
        </Button>
      </span>
      {error && <SettingNote icon="alert">{error}</SettingNote>}
    </div>
  );
}

/**
 * The voice an agent speaks in on Charms, in a word for its row: its own voice's name, or the server's. Null where
 * Charms have no voice set up, and the row shows nothing.
 */
export function useAgentVoiceLabel(agent: Pick<Agent, "voice">) {
  const { t } = useTranslation();
  const voices = useAgentVoices().data;
  if (!voices) return null;
  const own = agent.voice ? voices.voices.find((v) => v.id === agent.voice) : undefined;
  if (own) return own.name;
  if (agent.voice && !voices.voices.length) return agent.voice;
  return voices.voice ? t("agentVoice.server", { voice: voices.voice }) : t("agentVoice.serverPlain");
}

/** The agent's voice on Charms in a dialog of its own, opened from its row (an agent's overview, the right hand's settings). */
export function AgentVoiceDialog({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("agentVoice.title")}
      description={t("agentVoice.subtitle")}
      closeLabel={t("common.close")}
      className="agp-wdlg"
    >
      <DialogBody>
        <AgentVoicePicker agent={agent} />
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </DialogFooter>
    </Dialog>
  );
}
