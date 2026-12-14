/**
 * Tools page: Settings → Tools, with the owner's tool groups and tool templates as its tabs. No routes and no tools;
 * the groups and templates themselves are the app's (`/api/tool-groups`, `/api/tool-templates`), so turning this
 * extension off hides the page only and every bot keeps its groups and templates.
 */
import type { ExtensionWeb, NadiHost } from "../extension-runtime/host.ts";

export default function nadiToolsUi(_host: NadiHost, web: ExtensionWeb) {
    web.client("nadi-tools-ui.js", { access: "owner" });
}
