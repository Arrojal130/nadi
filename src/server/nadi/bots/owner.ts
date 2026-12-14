/** Nadi's single owner: who it is, and the check its owner-only features (desktop, terminal, groups, auto review) share. */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SessionMeta } from "../../storage/docs.ts";
import type { BotProfile } from "./bots.ts";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";

/** The owner of this server; there is always one, but a test may have made a server without. */
export function ownerOf(app: Pick<NadiApp, "config">): User | undefined {
    return app.config.users.find((user) => user.role === "owner");
}

/** Refuse anyone but the owner, saying why. */
export function requireOwner(user: User, why: string): void {
    if (user.role !== "owner") {
        throw new HttpError(403, why);
    }
}

/** Shared provenance exclusions for the Bots sidebar and owner-started profile chats. */
export function hasIndependentBotProvenance(meta: SessionMeta): boolean {
    return (
        meta.linkedFrom === undefined &&
        meta.forkedFrom === undefined &&
        meta.botStartedFrom === undefined &&
        meta.startedBy === undefined &&
        !meta.profileSession?.requestKey?.startsWith("profile-delegation:")
    );
}

/** Provenance issued by the owner start routes, not inferred from a creator or a sidebar row. */
export function ownerProfileStart(meta?: SessionMeta) {
    if (meta === undefined) {
        return undefined;
    }

    const { profileSession: fresh, createdBy: creator } = meta;

    if (
        typeof fresh?.requestKey !== "string" ||
        creator === undefined ||
        meta.bot !== undefined ||
        meta.groupRoom !== undefined ||
        meta.routine !== undefined ||
        meta.fromPi !== undefined ||
        fresh.delegationPick !== undefined ||
        !hasIndependentBotProvenance(meta)
    ) {
        return undefined;
    }

    const key = fresh.requestKey;

    if (key.startsWith(`profile:${creator}:`) || key.startsWith(`profile-first:${creator}:`)) {
        return fresh;
    }
}

export function isForkableBotSession(meta?: SessionMeta): meta is SessionMeta {
    return (
        meta !== undefined &&
        meta.archived !== true &&
        meta.chatArchived !== true &&
        !("groupRoom" in meta) &&
        meta.linkedFrom === undefined &&
        meta.botStartedFrom === undefined &&
        meta.fromPi === undefined &&
        meta.routine === undefined &&
        !meta.cwd.startsWith("eval://")
    );
}

export function activeForkAnchor(meta?: SessionMeta): BotProfile | undefined {
    const bot = meta?.bot;

    return isForkableBotSession(meta) &&
        meta.forkedFrom === undefined &&
        bot?.fileGone !== true &&
        bot?.fileClaimReleased !== true
        ? bot
        : undefined;
}

/** An Om fork can lose recipients live but cannot gain names outside its creation policy. */
export function forkDelegates(list: "all" | string[] | undefined, meta?: SessionMeta) {
    const ceiling = meta?.forkedFrom?.ownerBot?.delegates;

    if (ceiling === undefined) {
        return list;
    }

    return list === "all" ? ceiling : list?.filter((name) => ceiling.includes(name));
}

type Catalogue = Readonly<Record<string, SessionMeta>>;

/** Resolve only the marker issued at creation, never infer authority from a fork's ancestry. */
export function ownerForkBot(items: Catalogue, id: ConversationId): BotProfile | undefined {
    const meta = items[String(id)];
    const marker = meta?.forkedFrom?.ownerBot;

    if (!isForkableBotSession(meta) || marker === undefined || !(marker.anchor < Number(id))) {
        return undefined;
    }

    const bot = activeForkAnchor(items[String(marker.anchor)]);

    return bot?.id === marker.botId ? bot : undefined;
}
