import { useAgents, useConfirmGadget, useDenyGadget, useGadgetPairRequest, useMe } from "@agenteschat/client";
import { workspaceLabel, workspaceNotes } from "@agenteschat/client/lib/deletion";
import { errorText } from "@agenteschat/client/lib/errors";
import { rightHandOf } from "@agenteschat/client/lib/right-hand";
import { AgentSticker, Alert, Button, Card, EmptyState, Field, Locked, Select } from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CenteredLayout } from "@/components/AuthLayout";
import { LoadingLine } from "@/components/Loading";
import { lookOf } from "@/lib/look";
import { isGoneCode } from "@/pages/ConnectPage";

/**
 * `/conectar-gadget?code=`: a voice gadget made a code and shows it with a QR code. The person, signed in, compares
 * the code, picks the workspace and accepts, or says it wasn't them. The gadget then talks for them to the agents
 * they may talk to, their assistant first, each in their DM with it.
 */
export function GadgetConnectPage({ code }: { code: string }) {
  const { t, i18n } = useTranslation();
  const me = useMe();
  const request = useGadgetPairRequest(code);
  const confirm = useConfirmGadget();
  const deny = useDenyGadget();
  const orgs = me.data?.organizations ?? [];
  const [orgId, setOrgId] = useState<string | undefined>(undefined);
  const agents = useAgents(orgId ?? "", !!orgId).data;
  const lodi = agents ? rightHandOf(agents) : undefined;
  const [outcome, setOutcome] = useState<"confirmed" | "denied" | null>(null);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A Charm that sent my invitation is for that workspace; otherwise the first one.
  const invited = request.data?.invitedOrgId ?? null;
  useEffect(() => {
    if (invited && orgs.some((o) => o.id === invited)) setOrgId(invited);
    else if (!orgId && orgs[0]) setOrgId(orgs[0].id);
  }, [orgId, orgs, invited]);
  useEffect(() => {
    const data = request.data;
    if (!data || outcome) return;
    const left = Date.parse(data.expiresAt) - Date.now();
    if (Number.isNaN(left)) return;
    if (left <= 0) return setExpired(true);
    const timer = setTimeout(() => setExpired(true), Math.min(left, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [request.data, outcome]);

  const fail = (err: unknown) => (isGoneCode(err) ? setExpired(true) : setError(errorText(t, err)));
  const shell = (children: React.ReactNode) => (
    <CenteredLayout narrow>
      <Card padded as="div" className="connect-page">
        {children}
      </Card>
    </CenteredLayout>
  );

  if (!code) {
    return shell(
      <EmptyState icon="computer" title={t("gadgetConnect.title")}>
        {t("gadgetConnect.missing")}
      </EmptyState>,
    );
  }
  if (outcome === "confirmed") {
    return shell(
      <EmptyState
        title={t("gadgetConnect.doneTitle")}
        actions={
          <Button asChild variant="primary">
            <Link to="/">{t("gadgetConnect.home")}</Link>
          </Button>
        }
      >
        {t("gadgetConnect.done", { name: lodi?.name ?? "" })}
      </EmptyState>,
    );
  }
  if (outcome === "denied") {
    return shell(
      <EmptyState
        icon="block"
        title={t("gadgetConnect.deniedTitle")}
        actions={
          <Button asChild>
            <Link to="/">{t("gadgetConnect.home")}</Link>
          </Button>
        }
      >
        {t("gadgetConnect.denied")}
      </EmptyState>,
    );
  }
  if (expired || (request.isError && isGoneCode(request.error))) {
    return shell(
      <EmptyState icon="waiting" title={t("gadgetConnect.expiredTitle")}>
        {t("gadgetConnect.expired")}
      </EmptyState>,
    );
  }
  if (request.isError) {
    return shell(
      <>
        <Alert>{errorText(t, request.error)}</Alert>
        <Button onClick={() => void request.refetch()}>{t("common.retry")}</Button>
      </>,
    );
  }
  if (request.isPending || me.isPending || !request.data) {
    return (
      <CenteredLayout narrow>
        <Card padded as="div" aria-busy="true">
          <span className="small muted">{t("gadgetConnect.loading")}</span>
          <LoadingLine width={240} />
        </Card>
      </CenteredLayout>
    );
  }

  const info = request.data;
  const org = orgs.find((o) => o.id === orgId);
  const notes = workspaceNotes(t, i18n.language, orgs);
  const busy = confirm.isPending || deny.isPending;
  return shell(
    <form
      className="stack-4"
      style={{ gap: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!org || busy) return;
        setError(null);
        confirm.mutate({ orgId: org.id, userCode: code }, { onSuccess: () => setOutcome("confirmed"), onError: fail });
      }}
    >
      <div className="stack-4" style={{ gap: 4 }}>
        <h1 className="page-title" style={{ margin: 0 }}>
          {t("gadgetConnect.title")}
        </h1>
        <span className="small muted">{t("gadgetConnect.lead")}</span>
      </div>
      <p className="connect-page__code" role="img" aria-label={`${t("gadgetConnect.code")}: ${info.userCode}`}>
        {info.userCode}
      </p>
      <div className="connect-page__computer">
        <AgentSticker appearance={lookOf(lodi)} mood="wave" size={72} seed="gadget" />
        <span className="list-col" style={{ minWidth: 0 }}>
          {lodi && <span className="machine-row__name">{t("gadgetConnect.talksTo", { name: lodi.name })}</span>}
          {(info.model || info.firmware) && (
            <span className="small muted">
              {t("gadgetConnect.model", { model: info.model || "—", firmware: info.firmware || "—" })}
            </span>
          )}
        </span>
      </div>
      <Alert tone="neutral">{t("gadgetConnect.warning")}</Alert>
      {orgs.length > 1 && (
        <Locked when={busy}>
          <Field label={t("gadgetConnect.org")} id="gadget-org">
            <Select
              value={orgId}
              onValueChange={setOrgId}
              options={orgs.map((o) => ({ value: o.id, label: workspaceLabel(o.name, notes.get(o.id)) }))}
            />
          </Field>
        </Locked>
      )}
      {error && <Alert>{error}</Alert>}
      <div className="connect-page__actions">
        <Button
          type="button"
          variant="ghost"
          loading={deny.isPending}
          disabled={busy}
          onClick={() => {
            setError(null);
            deny.mutate(code, { onSuccess: () => setOutcome("denied"), onError: fail });
          }}
        >
          {t("gadgetConnect.deny")}
        </Button>
        <Button type="submit" variant="primary" loading={confirm.isPending} disabled={busy || !org}>
          {t("gadgetConnect.confirm")}
        </Button>
      </div>
    </form>,
  );
}
