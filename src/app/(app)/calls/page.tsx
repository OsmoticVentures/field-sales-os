/**
 * Calls: the recordings the filer (bridges/calls/file_clientos.py) could not
 * place on an account, each with a way to file it on one. Matched recordings
 * live on their account's Calls card.
 */
import { CallsClient } from "./CallsClient";
import { PageHead } from "../../../lib/core/ui";

// Static: served from the CDN, gated by proxy, data loads through
// /api/calls, which checks access and scopes to the signed-in rep.
export const dynamic = "force-static";

export const metadata = {
  title: "Calls · ClientOS",
  appleWebApp: { title: "Calls" },
};

export default function CallsPage() {
  return (
    <>
      <PageHead title="Unmatched calls" />
      <CallsClient />
    </>
  );
}
