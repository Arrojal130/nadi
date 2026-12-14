// Conversation destinations in local navigation. Only numeric ids can ever be session rooms.
import { groupKey } from "./list/sidebar-layout.js";

export function groupTarget(id) {
    return typeof id === "string" && /^[\w-]{1,64}$/.test(id) ? groupKey(id) : null;
}

export function targetGroupId(target) {
    if (typeof target !== "string") {
        return null;
    }

    const id = target.slice(6);

    return groupTarget(id) === target ? id : null;
}

export const validTarget = (id) =>
    (Number.isSafeInteger(id) && id > 0) || targetGroupId(id) !== null;
export const routeTarget = (state) => state.groupTarget ?? state.conversationId;
export const ownsGroups = (me) => me?.role === "owner" && !Array.isArray(me.sessions);
export const canPaneSession = (chat) => !chat.archived && chat.groupRoom === undefined;

export function listedGroup(target, state) {
    const id = targetGroupId(target);

    if (id && ownsGroups(state.me) && state.groupsLoaded) {
        return state.groups.find((group) => group.id === id);
    }

    return undefined;
}

// Unknown destinations survive slow or failed list reads but are not rendered or watched.
export function pendingTarget(id, state) {
    if (targetGroupId(id)) {
        return ownsGroups(state.me) && !state.groupsLoaded;
    }

    return validTarget(id) && !state.sessionsLoaded;
}
