import type { LocalSpeech, SpeechKey, SpeechProvider } from "@agenteschat/client";
import {
  useInstallSpeechLocal,
  useRemoveSpeechKey,
  useRemoveSpeechLocal,
  useSaveSpeechKey,
  useSettings,
  useSpeechKey,
  useSpeechLocal,
  useUpdateSettings,
} from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatBytes } from "@agenteschat/client/lib/files";
import { can } from "@agenteschat/client/lib/permissions";
import {
  Button,
  Card,
  Field,
  Input,
  Locked,
  Meter,
  OptionList,
  type OptionListItem,
  ProviderLogo,
  Section,
  Select,
  SettingNote,
  SettingRow,
  Switch,
} from "@agenteschat/ui";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { GadgetVoiceSection } from "@/components/GadgetVoice";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { copyText } from "@/lib/context-menu";
import { isLoopbackOrigin } from "@/lib/public-origin";
import { useToast } from "@/lib/toast";
import "./voice-setup.css";

type KeyProvider = Exclude<SpeechProvider, "local">;

/** Who can be chosen, in the order the list shows them. Their names are the providers' own. */
const PROVIDERS: { id: KeyProvider; name: string }[] = [
  { id: "assemblyai", name: "AssemblyAI" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "soniox", name: "Soniox" },
  { id: "groq", name: "Groq" },
  { id: "openai", name: "OpenAI" },
  { id: "deepinfra", name: "DeepInfra" },
];

/** The three ways voice becomes text: the model on this server, a speech server of the owner's, or a provider. */
export type VoiceWay = "here" | "server" | "provider";

/**
 * The way shown first: the one that runs (the model on this server goes first in the server's chain, then a saved
 * key), else the model on this server when it fits here, else a provider.
 */
export function firstVoiceWay(view: SpeechKey, local: LocalSpeech | null): VoiceWay {
  if (local && local.status.state !== "off") return "here";
  if (view.provider === "local") return "server";
  if (view.provider) return "provider";
  return local?.fit === "fits" ? "here" : "provider";
}

/** Configurações › Voz (ADR 0100). Who configures the workspace changes it; everyone else reads it. */
export function VoiceSettingsSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const settings = useSettings(org.id);
  const update = useUpdateSettings(org.id);
  const editable = can(org, "configure");
  // Asked only of the installation's owner, who alone gets the choice (`speechKey` answers null to everyone else).
  const speech = useSpeechKey();
  const view = speech.data ?? null;
  const local = useSpeechLocal(Boolean(view));
  const switchId = useId();
  // The page comes whole: the switch's line and the choice never change or pop in once it shows.
  if (!settings.data || speech.isPending || (view && local.isPending)) {
    return settings.isError ? (
      <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
    ) : (
      <LoadingList count={1} avatar={false} trailing />
    );
  }
  const s = settings.data;
  // The server records with no engine too (`speechState`): the switch works, notes go as audio meanwhile.
  const records = s.speechState !== undefined || s.voiceAvailable;
  const on = records && ((update.isPending ? update.variables?.voiceMessages : undefined) ?? s.voiceMessages);
  const line = !records
    ? t(view ? "voiceSetup.switch.unavailable" : "voiceSetup.switch.unavailableAsk")
    : !on
      ? t("voiceSetup.switch.off")
      : s.voiceAvailable
        ? t("voiceSetup.switch.on")
        : t(view ? "voiceSetup.switch.onNoEngine" : "voiceSetup.switch.onNoEngineAsk");
  return (
    <Card className="voice-card" aria-label={t("voiceSetup.switch.title")}>
      <SettingRow title={t("voiceSetup.switch.title")} sub={line} htmlFor={switchId}>
        <Switch
          id={switchId}
          checked={on}
          onCheckedChange={(voiceMessages) => {
            if (editable) update.mutate({ voiceMessages });
          }}
          disabled={!editable || !records}
        />
      </SettingRow>
      {view && (
        <Section title={t("voiceSetup.title")}>
          <VoiceEngine view={view} local={local.data ?? null} />
        </Section>
      )}
      <GadgetVoiceSection />
    </Card>
  );
}

/**
 * What turns voice into text, for the installation's owner: here and in the microphone's first press
 * (`VoiceSetupDialog`). One choice of three; only the chosen one's fields show, under all three. The three sets of
 * fields share one place the height of the tallest, so a switch never moves the choices, the dialog or its buttons.
 */
export function VoiceEngine({
  view,
  local,
  onReady,
}: {
  view: SpeechKey;
  /** The model on this server's own computer; null where it isn't offered. */
  local: LocalSpeech | null;
  /** Voice becomes text now (a key that works, or the model on this server running). */
  onReady?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [way, setWay] = useState<VoiceWay>(() => firstVoiceWay(view, local));
  const here = isLoopbackOrigin(window.location.origin);
  const bytes = (n: number) => formatBytes(i18n.language, n);
  // Why the model can't come here, said where it would be chosen.
  const unfit =
    local?.status.state !== "off"
      ? null
      : local.fit === "memory"
        ? t("voiceSetup.here.tooSmall", { memory: bytes(local.memoryBytes) })
        : local.fit === "disk"
          ? t("voiceSetup.here.noDisk", { free: bytes(local.freeDiskBytes ?? 0), need: bytes(local.needDiskBytes) })
          : local.fit === "platform"
            ? t("voiceSetup.here.noBuild")
            : null;
  const options: OptionListItem<VoiceWay>[] = [
    ...(local
      ? [
          {
            value: "here" as const,
            title: t("voiceSetup.here.title"),
            description:
              unfit ??
              t(here ? "voiceSetup.here.textHere" : "voiceSetup.here.textServer", { size: bytes(local.sizeBytes) }),
            disabled: unfit !== null,
          },
        ]
      : []),
    { value: "server", title: t("voiceSetup.server.title"), description: t("voiceSetup.server.text") },
    { value: "provider", title: t("voiceSetup.provider.title"), description: t("voiceSetup.provider.text") },
  ];
  const panel = (of: VoiceWay, children: ReactNode) => (
    <div className="voice-setup__panel" data-way={of} inert={way !== of}>
      {children}
    </div>
  );
  return (
    <div className="voice-setup">
      <OptionList value={way} onValueChange={setWay} options={options} aria-label={t("voiceSetup.title")} />
      <div className="voice-setup__panels">
        {local && panel("here", unfit === null && <HerePanel local={local} onReady={onReady} />)}
        {panel(
          "server",
          <EngineField
            provider="local"
            view={view}
            label={t("voiceSetup.server.address")}
            placeholder="http://speech:8000/v1"
            onSaved={onReady}
          />,
        )}
        {panel("provider", <ProviderPanel view={view} onSaved={onReady} />)}
      </div>
    </div>
  );
}

/** The model on this server's own computer (`speech-local.ts`): download it, its progress, on, or what stopped it. */
function HerePanel({ local, onReady }: { local: LocalSpeech; onReady?: () => void }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const install = useInstallSpeechLocal();
  const remove = useRemoveSpeechLocal();
  const bytes = (n: number) => formatBytes(i18n.language, n);
  const s = local.status;
  useEffect(() => {
    if (s.state === "ready") onReady?.();
  }, [s.state, onReady]);
  const start = () => install.mutate(undefined, { onError: (e) => toast.show(errorText(t, e), "error") });
  const removeButton = (label: string, danger: boolean) => (
    <Button
      size="sm"
      variant="ghost"
      className={danger ? "ac-btn--danger" : undefined}
      loading={remove.isPending}
      onClick={() => remove.mutate()}
    >
      {label}
    </Button>
  );
  if (s.state === "downloading") {
    return (
      <>
        <Meter value={s.doneBytes} max={s.totalBytes} label={t("voiceSetup.here.downloading")} />
        <SettingNote icon="clock" action={removeButton(t("common.cancel"), false)}>
          {t("voiceSetup.here.progress", { done: bytes(s.doneBytes), total: bytes(s.totalBytes) })}
        </SettingNote>
      </>
    );
  }
  if (s.state === "starting") {
    return (
      <SettingNote icon="clock" live>
        {t("voiceSetup.here.starting")}
      </SettingNote>
    );
  }
  if (s.state === "ready") {
    return (
      <SettingNote
        icon="check"
        action={
          <span className="ac-acts">
            <a className="ac-link ac-link--muted small" href={NOTICE_URL} target="_blank" rel="noreferrer">
              {t("voiceSetup.here.licenses")}
            </a>
            {removeButton(t("settings.remove"), true)}
          </span>
        }
      >
        {t("voiceSetup.here.on")}
      </SettingNote>
    );
  }
  if (s.state === "failed") {
    return (
      <SettingNote
        icon="alert"
        action={
          <span className="ac-acts">
            <Button size="sm" loading={install.isPending} onClick={start}>
              {t(s.reason === "download" ? "voiceSetup.here.resume" : "common.retry")}
            </Button>
            {s.reason === "start" && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void copyText(s.detail, () => toast.show(t("voiceSetup.here.copied")))}
              >
                {t("voiceSetup.here.copy")}
              </Button>
            )}
          </span>
        }
      >
        {s.reason === "download"
          ? t("voiceSetup.here.stopped", { detail: s.detail })
          : s.reason === "disk"
            ? t("voiceSetup.here.diskFull")
            : t("voiceSetup.here.didntStart", { detail: s.detail })}
      </SettingNote>
    );
  }
  return (
    <span className="ac-acts voice-setup__go">
      <Button variant="primary" icon="download" loading={install.isPending} onClick={start}>
        {t("voiceSetup.here.download")}
      </Button>
    </span>
  );
}

/** A provider, by its logo and name, and its key. */
function ProviderPanel({ view, onSaved }: { view: SpeechKey; onSaved?: () => void }) {
  const { t } = useTranslation();
  const [provider, setProvider] = useState<KeyProvider>(
    view.provider && view.provider !== "local" ? view.provider : "assemblyai",
  );
  const name = PROVIDERS.find((p) => p.id === provider)?.name ?? "";
  return (
    <div className="voice-setup__pair">
      <Field label={t("voiceSetup.provider.label")} className="voice-setup__which">
        <Select<KeyProvider>
          value={provider}
          onValueChange={setProvider}
          options={PROVIDERS.map((p) => ({
            value: p.id,
            label: p.name,
            leading: <ProviderLogo id={p.id} size="xs" />,
          }))}
        />
      </Field>
      <EngineField
        key={provider}
        provider={provider}
        view={view}
        label={t("voiceSetup.provider.key", { name })}
        placeholder={t("voiceSetup.provider.placeholder")}
        onSaved={onSaved}
      />
    </div>
  );
}

/**
 * A key, or a speech server's address, tried with it before it is kept (sealed on the server, never shown again), and
 * what is in use now for this one.
 */
function EngineField({
  provider,
  view,
  label,
  placeholder,
  onSaved,
}: {
  provider: SpeechProvider;
  view: SpeechKey;
  label: string;
  placeholder: string;
  onSaved?: () => void;
}) {
  const { t } = useTranslation();
  const save = useSaveSpeechKey();
  const remove = useRemoveSpeechKey();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState(false);
  const address = provider === "local";
  const saved = view.provider === provider ? view : null;
  const test = () => {
    setError(null);
    setTested(false);
    const typed = value.trim();
    save.mutate(address ? { provider, baseUrl: typed } : { provider, apiKey: typed }, {
      onSuccess: () => {
        setValue("");
        setTested(true);
        onSaved?.();
      },
      onError: (e) => setError(errorText(t, e)),
    });
  };
  return (
    <div className="voice-setup__field">
      <Locked when={save.isPending || remove.isPending}>
        <Field
          label={label}
          error={error ?? (saved?.state === "invalid" ? t("voiceSetup.provider.invalid") : undefined)}
        >
          <span className="voice-setup__line">
            <Input
              type={address ? "text" : "password"}
              value={value}
              autoComplete="off"
              spellCheck={false}
              placeholder={placeholder}
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
                setTested(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && value.trim()) test();
              }}
            />
            <Button disabled={!value.trim()} loading={save.isPending} onClick={test}>
              {t("voiceSetup.test")}
            </Button>
          </span>
        </Field>
      </Locked>
      {saved?.state === "ok" && (
        <SettingNote
          icon="check"
          action={
            <Button
              size="sm"
              variant="ghost"
              className="ac-btn--danger"
              loading={remove.isPending}
              onClick={() => remove.mutate(undefined)}
            >
              {t("settings.remove")}
            </Button>
          }
        >
          {tested
            ? t("voiceSetup.tested")
            : address
              ? t("voiceSetup.server.saved", { address: saved.hint ?? "" })
              : t("voiceSetup.provider.saved", { hint: saved.hint ?? "" })}
        </SettingNote>
      )}
    </div>
  );
}

const NOTICE_URL = "https://github.com/agentes-chat/agentes-chat/blob/main/tools/speech-helper/NOTICE";
