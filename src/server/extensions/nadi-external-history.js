// External history: Settings → External history (the sources, a page of this extension) and its section in
// Edit bot → Extensions (which sources this bot may search and read).
import { ExternalHistoryPage } from "/sessions/context/external-history.js";

export const nadiApi = 1;

export default function (nadi) {
    const { html, useEffect, useState, ChipSet } = nadi;

    /** A grant counts only while its source still points where it did when the owner granted it. */
    const granted = (sources, grants) => {
        const digests = new Map(sources.map(({ id, pathDigest }) => [id, pathDigest]));

        return grants
            .filter(({ sourceId, pathDigest }) => digests.get(sourceId) === pathDigest)
            .map(({ sourceId }) => sourceId);
    };

    function Sources({ bot, onSave }) {
        const [data, setData] = useState(null);
        const [picked, setPicked] = useState([]);
        const [error, setError] = useState(null);
        const grantsUrl = `bots/${encodeURIComponent(bot.id)}/grants`;

        const load = () =>
            Promise.all([nadi.api("sources"), nadi.api(grantsUrl)]).then(
                ([{ sources }, { grants }]) => {
                    setData({ sources, grants });
                    setPicked(granted(sources, grants));
                    onSave(null);
                },
                (failure) => setError(failure.message),
            );

        useEffect(() => {
            void load();
        }, [bot.id]);

        if (error) {
            return html`<p class="warn small">${error}</p>`;
        }

        if (!data) {
            return null;
        }

        const { sources, grants } = data;
        const saved = new Map(grants.map((grant) => [grant.sourceId, grant]));

        const change = (keys, on) => {
            const next = on
                ? [...new Set([...picked, ...keys])]
                : picked.filter((id) => !keys.includes(id));
            const digests = new Map(sources.map(({ id, pathDigest }) => [id, pathDigest]));

            setPicked(next);
            onSave(async () => {
                const body = {
                    grants: next.map((sourceId) => ({
                        sourceId,
                        pathDigest: digests.get(sourceId),
                    })),
                };

                await nadi.api(grantsUrl, body, { method: "PUT" });
                await load();
            });
        };

        const items = sources.map((source) => {
            const grant = saved.get(source.id);
            const repointed = grant !== undefined && grant.pathDigest !== source.pathDigest;

            return {
                key: source.id,
                label: source.label ?? source.id,
                on: picked.includes(source.id),
                tone:
                    repointed || source.harness === "gemini-jsonl"
                        ? "warn"
                        : source.enabled
                          ? undefined
                          : "dim",
                note: repointed
                    ? "Repointed"
                    : !source.enabled
                      ? "Off"
                      : source.harness === "gemini-jsonl"
                        ? "Partial"
                        : undefined,
                title: `${source.harness}${source.harness === "gemini-jsonl" ? " · partial: transcript.jsonl only" : ""}${repointed ? " · its folder changed: pick it again to grant the new one" : ""}`,
            };
        });

        return html`<${ChipSet}
            title="Sources"
            info="Past sessions of other harnesses this bot may search and read. It also needs the External history tools (Tools tab). Add sources in Settings → External history."
            items=${items}
            onChange=${change}
            empty="No sources yet: add them in Settings → External history."
        />`;
    }

    nadi.settingsPage({
        id: "history",
        label: "External history",
        icon: "clock",
        about: "On-demand read-only session sources across Hermes, Pi, Claude, Gemini, and Codex.",
        component: ExternalHistoryPage,
    });
    nadi.botSection({ id: "sources", title: "External history", component: Sources });
}
