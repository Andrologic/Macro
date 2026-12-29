import type { Wire } from "../../contracts/macro-pilot/v2/macro-server/rules.mjs";
import { publicationScope, type Pending, type PublicationJournal, type PublicationTransport } from "./architectPublication";
import { identifier, persistScopedJournal, type RevocationStorage } from "./operateRevocationJournal";
import { publicationReservations } from "./launchJournalReservations";

export function persistentPublications(storage: RevocationStorage, t: PublicationTransport) {
  const scope = publicationScope(t);
  const pending = new Map<string, Pending>();
  const journal: PublicationJournal = new Map([[scope, pending]]);
  const { relayOrigin, account_id, instance_id, space_id, library_id } = t;

  function validate(blueprintId: string, version: number, session: string, device: string, request: Wire) {
    if (typeof blueprintId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/.test(blueprintId)
      || !Number.isSafeInteger(version) || version < 1 || !identifier(session) || !identifier(device)
      || request.operation !== "publication.confirm" || request.type !== "request"
      || request.account_id !== account_id || request.instance_id !== instance_id
      || !t.contract.validateMessage(request).valid) throw new Error("invalid_publication_entry");
  }

  // The strict confirmation schema contains only IDs, a digest, revision and approvals.
  // Never serialize the plan, configuration, transfer, transport or a receipt payload.
  const persistence = persistScopedJournal(storage, "macroServer:architect:publications:v1:" + scope, scope, () => {
    const entries = Array.from(pending, ([blueprintId, { version, actor, request, receipt }]) => {
      const { session_id, device_id } = actor;
      validate(blueprintId, version, session_id, device_id, request);
      return { blueprintId, version, session_id, device_id, request, observed: receipt === "observed" };
    });
    return JSON.stringify({ scope, entries });
  }, entries => {
    for (const { blueprintId, version, session_id, device_id, request, observed } of entries) {
      validate(blueprintId, version, session_id, device_id, request);
      if (pending.has(blueprintId) || typeof observed !== "boolean") throw new Error("invalid_publication_entry");
      pending.set(blueprintId, { version, actor: { account_id, session_id, device_id }, request,
        receipt: observed ? "observed" : "unverified" });
    }
  }, () => {
    if (new URL(relayOrigin).origin !== relayOrigin || ![account_id, instance_id, space_id, library_id,
      t.session_id, t.device_id].every(identifier)) throw new Error("invalid_publication_scope");
  });
  return {
    journal,
    save: persistence.save,
    async restore() {
      await publicationReservations.wait(scope);
      await persistence.restore();
      if (publicationScope(t) !== scope) throw new Error("publication_scope_changed");
    },
  };
}
