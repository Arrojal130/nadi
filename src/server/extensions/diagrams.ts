/** Mermaid diagrams and inline math render with local browser libraries. */
import type { ExtensionWeb, NadiHost } from "../extension-runtime/host.ts";

export default function (_host: NadiHost, web: ExtensionWeb): void {
    web.client("diagrams", { access: "view" });
}
