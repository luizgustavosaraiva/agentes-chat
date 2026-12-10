import { normalizeUserCode } from "@agenteschat/client/lib/machines";
import { createFileRoute } from "@tanstack/react-router";
import { requireUser } from "@/app/guards";
import { GadgetConnectPage } from "@/pages/GadgetConnectPage";

/**
 * `/conectar-gadget?code=`: the first address of the pairing page, before the device was named Charm. Firmware up to
 * 0.17.4 prints whatever address the server gives it, so only codes made before this change lead here: the same page
 * as `/conectar-charm`.
 */
export const Route = createFileRoute("/conectar-gadget")({
  validateSearch: (search: Record<string, unknown>): { code?: string } => {
    const code = typeof search.code === "string" ? normalizeUserCode(search.code) : "";
    return code ? { code } : {};
  },
  beforeLoad: ({ context, location }) => requireUser(context, location.href),
  component: function ConnectGadget() {
    return <GadgetConnectPage code={Route.useSearch().code ?? ""} />;
  },
});
