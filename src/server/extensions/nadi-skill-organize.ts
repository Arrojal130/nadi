/**
 * Organize skills: sort a skills root into category folders with the classifier, preview the moves and link edits,
 * apply them as one git commit, and undo it. Owner-only routes and no tools; the engine is `nadi/skills/skill-organize.ts`.
 * Its browser module adds Settings → Skills (the skill folders and Organize tabs), so that page shows only while the
 * extension is on; folders already saved keep loading when it is off.
 */
import { defineExtension } from "@earendil-works/pi-durable";
import type { ExtensionWeb, NadiHost } from "../extension-runtime/host.ts";
import type { SkillSources } from "../nadi/skills/skills.ts";
import { OrganizeError, parseDraft, SkillOrganizer } from "../nadi/skills/skill-organize.ts";

export const SKILL_ORGANIZE_EXTENSION = "noid-skill-organize";

export default function nadiSkillOrganize(host: NadiHost, web: ExtensionWeb) {
    // The app's home folder (its `.agents/skills` is a root); a project's trust never matters for these roots.
    const home = () => host.samskara.ownerEnv().home;
    const sources = (): SkillSources => ({
        agentDir: host.agentDir,
        home: home(),
        settingsPaths: host.skillPaths(),
        defaultProjectTrust: "never",
    });
    const organizer = new SkillOrganizer({
        dataDir: host.dataDir,
        sources,
        folders: () => host.skillFolderSources(),
        catalogue: () => host.skills(home()),
        classify: (request, signal) => host.classify(request, signal),
    });

    /** An engine refusal goes to the owner as it is; anything else stays a 500. */
    const route = (
        method: "GET" | "POST" | "PUT",
        path: string,
        handle: Parameters<ExtensionWeb["route"]>[2],
    ) =>
        web.route(method, path, async (request) => {
            try {
                return await handle(request);
            } catch (error) {
                if (error instanceof OrganizeError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }
        });

    route("GET", "roots", () => organizer.roots());
    route("GET", "categories", ({ query }) => organizer.categories(query.get("root")));
    // With `root`, a path under a folder already in that root is checked on its new parts only.
    route("PUT", "categories", ({ body }) => organizer.saveCategories(body.categories, body.root));
    route("POST", "classify", ({ body, signal }) => {
        const only = Array.isArray(body.only)
            ? body.only.filter((each): each is string => typeof each === "string")
            : undefined;

        return organizer.classify(body.root, only, signal);
    });
    route("POST", "preview", ({ body }) => organizer.preview(body.root, parseDraft(body.draft)));
    route("POST", "apply", ({ body }) =>
        organizer.apply(body.root, parseDraft(body.draft), body.fingerprint),
    );
    route("POST", "undo", () => organizer.undo());
    web.client("nadi-skill-organize.js", { access: "owner" });

    return defineExtension({ name: SKILL_ORGANIZE_EXTENSION });
}
