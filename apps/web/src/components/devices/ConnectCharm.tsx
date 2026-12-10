import { useCreateGadgetInvite } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { Button, DialogBody, Icon, PixelSpinner } from "@agenteschat/ui";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { CommandBlock } from "@/components/machine-bits";
import { useOrg } from "@/components/org-context";
import { FlowFooter, type FlowProps } from "./flow";

/**
 * "Agentes Charm" in Connect a device: an invitation for the person's own Charm, made when the flow opens. The install
 * page, opened with this server's address and the invitation, writes both into the Charm with the Wi-Fi; the Charm
 * asks to connect with it and the person is notified here, with a sound, to compare the code and accept. Without a QR
 * code. Where this server names no install page, the address and the invitation are shown to type there.
 */
export function CharmFlow({ onClose, onBack, setTitle }: FlowProps) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const invite = useCreateGadgetInvite(org.id);
  const asked = useRef(false);
  useEffect(() => {
    setTitle(t("devices.charm.title"));
    if (asked.current) return;
    asked.current = true;
    invite.mutate();
  }, [invite, setTitle, t]);

  const data = invite.data;
  const until = data
    ? new Intl.DateTimeFormat(i18n.language, { hour: "2-digit", minute: "2-digit" }).format(new Date(data.expiresAt))
    : "";
  return (
    <>
      <DialogBody>
        {invite.isError ? (
          <div className="stack-4">
            <p className="setup-progress setup-progress--line ac-iconline" role="alert">
              <Icon name="alert" size={14} />
              <span>{errorText(t, invite.error)}</span>
            </p>
            <Button onClick={() => invite.mutate()}>{t("common.retry")}</Button>
          </div>
        ) : (
          <ol className="machine-pair__steps apps-steps small">
            <li>{t("devices.charm.step1")}</li>
            <li>
              <span className="apps-step">
                <span>{t(data && !data.installUrl ? "devices.charm.step2Type" : "devices.charm.step2")}</span>
                {!data ? (
                  <span className="machine-command dv-cmd" aria-busy="true">
                    <PixelSpinner size={14} label={t("devices.charm.making")} />
                  </span>
                ) : data.installUrl ? (
                  <Button asChild variant="primary" icon="external">
                    <a href={data.installUrl} target="_blank" rel="noopener noreferrer">
                      {t("devices.charm.open")}
                    </a>
                  </Button>
                ) : (
                  <>
                    <CommandBlock labelled command={data.server} />
                    <CommandBlock labelled command={data.code} />
                  </>
                )}
              </span>
            </li>
            <li>{t("devices.charm.step3")}</li>
          </ol>
        )}
      </DialogBody>
      <FlowFooter
        onClose={onClose}
        onBack={onBack}
        note={data ? t("devices.charm.once", { code: data.code, time: until }) : undefined}
      >
        <Button onClick={onClose}>{t("common.close")}</Button>
      </FlowFooter>
    </>
  );
}
