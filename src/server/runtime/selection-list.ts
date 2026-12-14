export function isLocalToolName(value: unknown): value is string {
    return typeof value === "string" && /^[\w.-]{1,128}$/.test(value) && !value.startsWith("mcp__");
}

export function csvOrList(value: unknown): unknown {
    return typeof value === "string" && value.trim() !== ""
        ? value.split(",").map((name) => name.trim())
        : value;
}
