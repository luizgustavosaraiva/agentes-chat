import { normalizeUserCode } from "@agenteschat/client/lib/machines";
import { createFileRoute } from "@tanstack/react-router";
import { requireUser } from "@/app/guards";
import { GadgetConnectPage } from "@/pages/GadgetConnectPage";

/**
 * `/conectar-charm?code=K7Q4ZP`: the link in the QR code a Charm shows while pairing. Signed out, the person
 * signs in first and comes back here with the code.
 */
export const Route = createFileRoute("/conectar-charm")({
  validateSearch: (search: Record<string, unknown>): { code?: string } => {
    const code = typeof search.code === "string" ? normalizeUserCode(search.code) : "";
    return code ? { code } : {};
  },
  beforeLoad: ({ context, location }) => requireUser(context, location.href),
  component: function ConnectCharm() {
    return <GadgetConnectPage code={Route.useSearch().code ?? ""} />;
  },
});
