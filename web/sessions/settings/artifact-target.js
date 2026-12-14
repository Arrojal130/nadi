// An opening names the source and an exact version, independent of the chat that happens to be active.
import { openSheet, uiOf } from "../stream/store.js";

const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
let nextOpening = 0;

export function artifactPath(conversationId, id, version) {
    return `/a/${conversationId}/${encodeURIComponent(id)}/${version}`;
}

export function sessionArtifact(conversationId, id) {
    const { view } = uiOf(conversationId);

    return view.conversation?.id === conversationId
        ? view.artifacts.find((item) => item.id === id)
        : undefined;
}

export function artifactVersions(artifact) {
    return artifact?.versions?.filter((item) => positiveInteger(item.version)) ?? [];
}

// A foreign latest link may have no local index. Resolve on the existing read route, never in the iframe.
async function readLatest(conversationId, id) {
    try {
        const response = await fetch(artifactPath(conversationId, id, "latest"), {
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
        });
        const version = Number(response.headers.get("X-Nadi-Artifact-Version"));

        void response.body?.cancel().catch(() => {});

        return response.ok && positiveInteger(version) ? version : undefined;
    } catch {
        return undefined;
    }
}

function validReference(conversationId, id, version) {
    return (
        positiveInteger(conversationId) &&
        typeof id === "string" &&
        /^[a-z0-9-]{1,64}$/.test(id) &&
        (version === undefined || positiveInteger(version))
    );
}

export function openArtifact({ conversationId, id, version, artifact } = {}) {
    if (!validReference(conversationId, id, version)) {
        return false;
    }

    if (
        artifact &&
        (artifact.id !== id || (artifact.roomId ?? conversationId) !== conversationId)
    ) {
        return false;
    }

    const posted = artifact?.roomId !== undefined;
    const metadata = artifact ?? sessionArtifact(conversationId, id);
    const versions = artifactVersions(metadata);
    const chosen = version ?? versions.at(-1)?.version;

    if (posted && !versions.some((item) => item.version === chosen)) {
        return false;
    }

    const target = {
        conversationId,
        id,
        version: chosen,
        artifact: metadata,
        posted,
        opening: ++nextOpening,
        resolvedVersion: chosen === undefined ? readLatest(conversationId, id) : undefined,
    };

    openSheet({ type: "viewer", id, roomId: conversationId, target });

    return true;
}
