/** How a tracked hand-off looks in a transcript. A leaf: `approvals.ts` and `commands.ts` read it without `delegations.ts`. */
import type { EntryRecord } from "@earendil-works/pi-durable";
import { NOTE_ENTRY } from "../../../sessions/records/entry-format.ts";

/** A tracked brief, whether still queued or already placed as an entry. */
export const isDelegationEntry = (entry: Pick<EntryRecord, "kind" | "data"> | undefined) =>
    entry?.kind === NOTE_ENTRY &&
    (entry.data as { delegation?: boolean } | undefined)?.delegation === true;

/** A requested-result input is a note on screen, but starts a new run just like a user entry. */
export const isResultEntry = (entry: EntryRecord | undefined) =>
    entry?.kind === NOTE_ENTRY &&
    Boolean(entry.model?.length) &&
    (entry.data as { requestedResult?: boolean } | undefined)?.requestedResult === true;
