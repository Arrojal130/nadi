/** Exact-name skill selections, shared by file defaults, owner saves and frozen sessions. */
import { HttpError } from "../../runtime/errors.ts";
import { fitsSkillList, type SkillList } from "./skills.ts";
import { csvOrList } from "../../runtime/selection-list.ts";
import { limitRow } from "../../runtime/limits.ts";

export type SkillFields = { skills?: string[]; excludeSkills?: string[]; preloadSkills?: string[] };

export function parseSkillsField(value: unknown, field = "skills"): string[] {
    const names = csvOrList(value);

    if (
        !Array.isArray(names) ||
        !names.every(
            (name) => typeof name === "string" && name !== "" && !/[/\\*\s]|\.\./.test(name),
        )
    ) {
        throw new HttpError(
            400,
            `${field} must be a YAML list or comma-separated exact skill names (no paths, wildcards or whitespace). Use [] for none.`,
        );
    }

    return [...new Set<string>(names)];
}

export function skillSelection(file?: SkillFields): SkillList {
    const deny = file?.excludeSkills;
    const allow = file?.skills;

    if (deny === undefined) {
        return allow;
    }

    return allow === undefined ? { exclude: deny } : allow.filter((name) => !deny.includes(name));
}

export function intersectSkills(a: SkillList, b: SkillList): SkillList {
    if (a === undefined || b === undefined) {
        return a ?? b;
    }

    if (!("exclude" in a)) {
        return a.filter((name) => fitsSkillList([name], b));
    }

    if (!("exclude" in b)) {
        return b.filter((name) => fitsSkillList([name], a));
    }

    return { exclude: [...new Set([...a.exclude, ...b.exclude])] };
}

export function skillSettingsView(file?: SkillFields) {
    const selected = skillSelection(file);

    return {
        mode: skillMode(selected),
        skills: selected !== undefined && !("exclude" in selected) ? selected : null,
        excludeSkills: file?.excludeSkills ?? [],
        preloadSkills: file?.preloadSkills ?? [],
    };
}

function skillMode(selected: SkillList) {
    if (selected === undefined) {
        return "all";
    }

    return "exclude" in selected ? "deny" : "allow";
}

export function requestedSkills(
    value: unknown,
    maxPreload: number = limitRow("skillPreloadCount").default,
): SkillFields {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new HttpError(400, "Send a skill mode, its list and the preload list.");
    }

    const { mode, skills, excludeSkills, preloadSkills } = value as Record<string, unknown>;
    const preload = parseSkillsField(preloadSkills, "preloadSkills");

    if (preload.length > maxPreload) {
        throw new HttpError(400, `Exceeds ${maxPreload}-skill preload limit.`);
    }

    if (mode === "all") {
        return { preloadSkills: preload };
    }

    if (mode === "allow") {
        return {
            skills: [...new Set([...parseSkillsField(skills), ...preload])],
            preloadSkills: preload,
        };
    }

    if (mode === "deny") {
        const denied = parseSkillsField(excludeSkills, "excludeSkills");

        return {
            excludeSkills: denied.filter((name) => !preload.includes(name)),
            preloadSkills: preload,
        };
    }

    throw new HttpError(400, "Skill mode must be all, allow or deny.");
}
