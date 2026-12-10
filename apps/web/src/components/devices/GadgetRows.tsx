import type { Gadget } from "@agenteschat/client";
import { ApiError, useApi, useRemoveGadget, useUpdateGadget } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { newerFirmware } from "@agenteschat/client/lib/gadgets";
import {
  Button,
  Chip,
  Dialog,
  DialogFooter,
  Icon,
  MenuItem,
  MenuSeparator,
  MoreMenu,
  PixelSpinner,
  SettingNote,
  Switch,
} from "@agenteschat/ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { OwnerLine } from "./parts";

/**
 * The person's own voice gadgets as rows of the Devices list, drawn like a computer's: its picture, name over model,
 * a status pill over its version, whose it is, and ⋯ with See the screen, Update (the person's confirmation: the
 * gadget installs it at once and says on its screen and here how it went) and Remove.
 */
export function GadgetRows({ gadgets, offer }: { gadgets: readonly Gadget[]; offer: string | null }) {
  const [removing, setRemoving] = useState<Gadget | null>(null);
  const [watching, setWatching] = useState<Gadget | null>(null);
  return (
    <>
      {gadgets.map((g) => (
        <GadgetRow
          key={g.id}
          gadget={g}
          offer={g.offer === undefined ? offer : (g.offer?.version ?? null)}
          onRemove={() => setRemoving(g)}
          onScreen={() => setWatching(g)}
        />
      ))}
      <GadgetRemoveDialog gadget={removing} onClose={() => setRemoving(null)} />
      <GadgetScreenDialog gadget={watching} onClose={() => setWatching(null)} />
    </>
  );
}

function GadgetRow({
  gadget: g,
  offer,
  onRemove,
  onScreen,
}: {
  gadget: Gadget;
  offer: string | null;
  onRemove: () => void;
  onScreen: () => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const update = useUpdateGadget(org.id);
  const toast = useToast();
  const newer = !!offer && newerFirmware(offer, g.firmware);
  const running = update.isPending || g.update?.state === "asked" || g.update?.state === "installing";
  const look = running ? "busy" : g.online ? "ready" : "offline";
  const detail = g.update
    ? g.update.state === "asked"
      ? t("devices.gadgets.asked")
      : g.update.state === "installing"
        ? t("devices.gadgets.installing", { version: g.update.version })
        : g.update.state === "busy"
          ? t("devices.gadgets.busyText")
          : t("devices.gadgets.failed", { why: g.update.text })
    : newer
      ? t(g.online ? "devices.gadgets.available" : "devices.gadgets.offlineHint", { version: offer })
      : t("devices.gadgets.version", { version: g.firmware });
  const install = () => update.mutate(g.id, { onError: (err) => toast.show(errorText(t, err), "error") });
  return (
    // biome-ignore lint/a11y/useSemanticElements: a grid row of the kit's list (a div), named for screen readers
    <div className="ac-list__row dv-row dv-row--gadget" role="listitem">
      <span className="dv-pic dv-gadget-pic" aria-hidden>
        <Icon name="mic" size={20} />
      </span>
      <span className="dv-row__main">
        <span className="dv-row__name machine-row__name ac-captop">{g.name}</span>
        <span className="dv-row__kind">{t("devices.gadgets.kind", { model: g.model })}</span>
      </span>
      <span className="dv-row__status">
        <Chip
          className="dv-status"
          data-status={look}
          icon={look === "ready" ? "check" : look === "offline" ? "dash" : undefined}
          lead={look === "busy" ? <PixelSpinner size={14} /> : undefined}
        >
          {t(`devices.gadgets.${look}`)}
        </Chip>
        <span className="dv-row__detail">{detail}</span>
      </span>
      <span className="dv-row__people">
        <OwnerLine device={{ ownerUserId: me.user.id }} />
        <span className="dv-row__who">
          <Icon name="lock" size={14} />
          {t("devices.gadgets.onlyYou")}
        </span>
      </span>
      <span className="dv-row__end">
        <MoreMenu label={t("devices.menu", { name: g.name })}>
          <MenuItem icon="eye" disabled={!g.online} onSelect={onScreen}>
            {t("devices.gadgets.screen")}
          </MenuItem>
          {newer && (
            <MenuItem icon="download" disabled={!g.online || running} onSelect={install}>
              {t("devices.gadgets.update", { version: offer })}
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem icon="trash" danger onSelect={onRemove}>
            {t("devices.gadgets.remove")}
          </MenuItem>
        </MoreMenu>
      </span>
    </div>
  );
}

function GadgetRemoveDialog({ gadget, onClose }: { gadget: Gadget | null; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const remove = useRemoveGadget(org.id);
  const toast = useToast();
  return (
    <Dialog
      open={!!gadget}
      onOpenChange={(o) => !o && onClose()}
      title={t("devices.gadgets.removeTitle", { name: gadget?.name ?? "" })}
      description={t("devices.gadgets.removeText")}
      closeLabel={t("common.close")}
      size="sm"
    >
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="danger"
          loading={remove.isPending}
          onClick={() =>
            gadget &&
            remove.mutate(gadget.id, {
              onSuccess: onClose,
              onError: (err) => toast.show(errorText(t, err), "error"),
            })
          }
        >
          {t("devices.gadgets.remove")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

const LIVE_MS = 1500;

/**
 * What the gadget's screen shows, asked of it now (it sends a picture only when asked). Live asks again every
 * 1.5 s while the dialog is open; Download saves the picture as it is, 240 by 240, for documentation.
 */
function GadgetScreenDialog({ gadget, onClose }: { gadget: Gadget | null; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const liveId = useId();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState(false);
  const busy = useRef(false);
  const id = gadget?.id ?? null;

  const shoot = useCallback(async () => {
    if (!id || busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const png = await api.gadgets.screen(org.id, id);
      setError(null);
      setUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return URL.createObjectURL(png);
      });
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === "gadget.screen_timeout"
          ? t("devices.gadgets.screenTimeout")
          : e instanceof ApiError && e.code === "gadget.offline"
            ? t("devices.gadgets.screenOffline")
            : errorText(t, e),
      );
      setLive(false);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [api, id, org.id, t]);

  useEffect(() => {
    if (!id) {
      setLive(false);
      setError(null);
      setUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return null;
      });
      return;
    }
    void shoot();
  }, [id, shoot]);

  useEffect(() => {
    if (!id || !live) return;
    const timer = setInterval(() => void shoot(), LIVE_MS);
    return () => clearInterval(timer);
  }, [id, live, shoot]);

  return (
    <Dialog
      open={!!gadget}
      onOpenChange={(o) => !o && onClose()}
      title={t("devices.gadgets.screenTitle", { name: gadget?.name ?? "" })}
      description={t("devices.gadgets.screenText")}
      closeLabel={t("common.close")}
      size="sm"
    >
      <div className="dv-gadget-screen">
        {url ? (
          <img className="dv-gadget-screen__img" src={url} alt={t("devices.gadgets.screenAlt")} />
        ) : (
          <span className="dv-gadget-screen__img dv-gadget-screen__wait">{loading && <PixelSpinner size={24} />}</span>
        )}
      </div>
      {error && <SettingNote icon="alert">{error}</SettingNote>}
      <DialogFooter>
        <span className="dv-gadget-screen__live">
          <Switch id={liveId} checked={live} onCheckedChange={setLive} disabled={!url} />
          <label htmlFor={liveId}>{t("devices.gadgets.screenLive")}</label>
        </span>
        <Button icon="refresh" loading={loading && !live} onClick={() => void shoot()}>
          {t("devices.gadgets.screenAgain")}
        </Button>
        {url && (
          <Button
            variant="primary"
            icon="download"
            onClick={() => {
              const a = document.createElement("a");
              a.href = url;
              a.download = `${gadget?.name ?? "gadget"}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`;
              a.click();
            }}
          >
            {t("devices.gadgets.screenDownload")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
