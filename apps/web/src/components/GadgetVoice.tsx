import type { VoiceOutInput, VoiceOutOptions, VoiceOutProvider, VoiceOutView } from "@agenteschat/client";
import { useApi, useRemoveVoiceOut, useSaveVoiceOut, useVoiceOut } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  Button,
  Field,
  Input,
  Locked,
  ProviderLogo,
  SearchSelect,
  Section,
  Select,
  type SelectOption,
  SettingNote,
} from "@agenteschat/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { voiceOption } from "@/lib/voice-options";

/** Who can speak, in the order the list shows them. Their names are the providers' own. */
const PROVIDERS: { id: VoiceOutProvider; name: string }[] = [
  { id: "gemini", name: "Gemini" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "openai", name: "OpenAI" },
];

/**
 * Configurações › Voz › Voz dos gadgets, for the installation's owner (nothing for anyone else): laid out like the
 * choice of what turns voice into text above it. The provider and its key side by side, "Testar" lists what that key
 * may use; then the voice (searchable, each with how it sounds) and the model, as the provider lists them; Hear tries
 * the pick, Save keeps it (tried once more on the server, the key sealed there).
 */
export function GadgetVoiceSection() {
  const { t } = useTranslation();
  const view = useVoiceOut().data;
  if (!view) return null;
  return (
    <Section title={t("voiceSetup.gadget.title")}>
      <GadgetVoiceForm view={view} />
    </Section>
  );
}

function GadgetVoiceForm({ view }: { view: VoiceOutView }) {
  const { t } = useTranslation();
  const api = useApi();
  const save = useSaveVoiceOut();
  const remove = useRemoveVoiceOut();
  const first = view.provider ?? view.env?.provider ?? "gemini";
  const [provider, setProvider] = useState<VoiceOutProvider>(first);
  const saved = view.provider === provider ? view : null;
  const fromEnv = !view.provider && view.env?.provider === provider;
  const [url, setUrl] = useState(saved?.url ?? "");
  const [apiKey, setApiKey] = useState("");
  const [voice, setVoice] = useState(saved?.voice ?? (fromEnv ? (view.env?.voice ?? "") : ""));
  const [model, setModel] = useState(saved?.model ?? "");
  const [options, setOptions] = useState<VoiceOutOptions | null>(null);
  const [listing, setListing] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  useEffect(() => () => audio.current?.pause(), []);
  const name = PROVIDERS.find((p) => p.id === provider)?.name ?? "";
  const hasKey = !!saved?.hint || fromEnv;
  const needsUrl = provider === "openai";

  const list = useCallback(
    async (ask: Pick<VoiceOutInput, "provider" | "url" | "apiKey">) => {
      setListing(true);
      setError(null);
      try {
        const got = await api.system.voiceOutOptions(ask);
        setOptions(got);
        // A voice the list doesn't have is replaced by its first one, so Save never keeps a name nobody offers.
        setVoice((v) => (got.listedVoices && !got.voices.some((o) => o.id === v) ? (got.voices[0]?.id ?? "") : v));
        setModel((m) => (got.listedModels && m && !got.models.some((o) => o.id === m) ? "" : m));
      } catch (e) {
        setOptions(null);
        setError(errorText(t, e));
      } finally {
        setListing(false);
      }
    },
    [api, t],
  );

  // A key already kept (or the server's own) lists at once: the person picks a voice without typing anything. Only
  // when the provider changes: a typed key lists on Testar.
  // biome-ignore lint/correctness/useExhaustiveDependencies: listed once per provider, not on every keystroke
  useEffect(() => {
    if (hasKey && (!needsUrl || url)) void list({ provider, ...(url ? { url } : {}) });
  }, [provider]);

  const pick = (next: VoiceOutProvider) => {
    const mine = view.provider === next ? view : null;
    setProvider(next);
    setUrl(mine?.url ?? "");
    setApiKey("");
    setVoice(mine?.voice ?? (view.env?.provider === next ? (view.env.voice ?? "") : ""));
    setModel(mine?.model ?? "");
    setOptions(null);
    setError(null);
    setDone(false);
  };
  const choice = (): VoiceOutInput => ({
    provider,
    ...(url.trim() ? { url: url.trim() } : {}),
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    ...(model ? { model } : {}),
    ...(voice.trim() ? { voice: voice.trim() } : {}),
  });
  const test = () =>
    void list({
      provider,
      ...(url.trim() ? { url: url.trim() } : {}),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    });
  const hear = async () => {
    setError(null);
    setHearing(true);
    try {
      const wav = await api.system.voiceOutSample(choice(), t("voiceSetup.gadget.sample"));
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
  const store = () => {
    setError(null);
    setDone(false);
    save.mutate(choice(), {
      onSuccess: () => {
        setApiKey("");
        setDone(true);
      },
      onError: (e) => setError(errorText(t, e)),
    });
  };

  const voiceOptions = (options?.voices ?? []).map((v) => voiceOption(t, provider, v));
  const modelOptions: SelectOption[] = [
    { value: "", label: t("voiceSetup.gadget.defaultModel") },
    ...(options?.models ?? []).map((m) => ({
      value: m.id,
      label: m.name,
      description: m.id !== m.name ? m.id : undefined,
    })),
  ];
  const ready = !!voice.trim() && (!needsUrl || !!url.trim()) && (hasKey || !!apiKey.trim() || needsUrl);
  const inUse =
    view.state === "ok" && view.provider
      ? t("voiceSetup.gadget.inUse", {
          provider: PROVIDERS.find((p) => p.id === view.provider)?.name ?? "",
          voice: view.voice ?? t("voiceSetup.gadget.defaultVoice"),
        })
      : view.env
        ? t("voiceSetup.gadget.inUseEnv", {
            provider: PROVIDERS.find((p) => p.id === view.env?.provider)?.name ?? "",
            voice: view.env.voice ?? t("voiceSetup.gadget.defaultVoice"),
          })
        : t("voiceSetup.gadget.none");

  return (
    <div className="voice-setup__field">
      <SettingNote
        icon={view.state === "ok" || view.env ? "check" : "info"}
        action={
          view.state !== "off" ? (
            <Button
              size="sm"
              variant="ghost"
              className="ac-btn--danger"
              loading={remove.isPending}
              onClick={() => remove.mutate(undefined)}
            >
              {t("voiceSetup.gadget.forget")}
            </Button>
          ) : undefined
        }
      >
        {inUse}
      </SettingNote>
      <Locked when={save.isPending || remove.isPending}>
        <div className="voice-setup__field">
          <div className="voice-setup__pair">
            <Field label={t("voiceSetup.provider.label")} className="voice-setup__which">
              <Select<VoiceOutProvider>
                value={provider}
                onValueChange={pick}
                options={PROVIDERS.map((p) => ({
                  value: p.id,
                  label: p.name,
                  description: t(`voiceSetup.gadget.providerHint.${p.id}`),
                  leading: <ProviderLogo id={p.id} size="xs" />,
                }))}
              />
            </Field>
            <div className="voice-setup__field">
              {needsUrl && (
                <Field label={t("voiceSetup.gadget.url")} example={t("voiceSetup.gadget.urlHint")}>
                  <Input
                    value={url}
                    spellCheck={false}
                    placeholder="https://api.openai.com/v1"
                    onChange={(e) => setUrl(e.target.value)}
                  />
                </Field>
              )}
              <Field
                label={t("voiceSetup.provider.key", { name })}
                example={
                  saved?.hint
                    ? t("voiceSetup.gadget.keyKept", { hint: saved.hint })
                    : fromEnv
                      ? t("voiceSetup.gadget.keyServer")
                      : undefined
                }
              >
                <span className="voice-setup__line">
                  <Input
                    type="password"
                    value={apiKey}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t("voiceSetup.provider.placeholder")}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") test();
                    }}
                  />
                  <Button
                    loading={listing}
                    disabled={!(apiKey.trim() || hasKey || (needsUrl && url.trim()))}
                    onClick={test}
                  >
                    {t("voiceSetup.test")}
                  </Button>
                </span>
              </Field>
            </div>
          </div>
          {options && (
            <div className="voice-setup__pair">
              <div className="voice-setup__field">
                <Field label={t("voiceSetup.gadget.voice")}>
                  {options.listedVoices ? (
                    <SearchSelect
                      value={voice || undefined}
                      onValueChange={setVoice}
                      options={voiceOptions}
                      placeholder={t("voiceSetup.gadget.voicePick")}
                      labels={{
                        search: t("voiceSetup.gadget.voiceSearch"),
                        searchPlaceholder: t("voiceSetup.gadget.voiceSearch"),
                        noResults: t("voiceSetup.gadget.voiceNone"),
                        list: t("voiceSetup.gadget.voice"),
                      }}
                    />
                  ) : (
                    <Input value={voice} spellCheck={false} onChange={(e) => setVoice(e.target.value)} />
                  )}
                </Field>
              </div>
              <Field label={t("voiceSetup.gadget.model")} className="voice-setup__which">
                {options.listedModels ? (
                  <Select value={model} onValueChange={setModel} options={modelOptions} />
                ) : (
                  <Input
                    value={model}
                    spellCheck={false}
                    placeholder={t("voiceSetup.gadget.defaultModel")}
                    onChange={(e) => setModel(e.target.value)}
                  />
                )}
              </Field>
            </div>
          )}
        </div>
      </Locked>
      {error && <SettingNote icon="alert">{error}</SettingNote>}
      {done && <SettingNote icon="check">{t("voiceSetup.gadget.saved")}</SettingNote>}
      {options && (
        <span className="voice-setup__line">
          <Button icon="play" disabled={!ready} loading={hearing} onClick={() => void hear()}>
            {t("voiceSetup.gadget.hear")}
          </Button>
          <Button variant="primary" disabled={!ready} loading={save.isPending} onClick={store}>
            {t("voiceSetup.gadget.save")}
          </Button>
        </span>
      )}
    </div>
  );
}
