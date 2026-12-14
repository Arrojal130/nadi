// Settings → Tools: one page of this extension, with tool groups and tool templates as its tabs.
// The pages themselves are the app's (`web/extensions/settings/tool-groups.js` and `tool-templates.js`).
import { ToolGroupsPage } from "/extensions/settings/tool-groups.js";
import { ToolTemplatesPage } from "/extensions/settings/tool-templates.js";

export const nadiApi = 1;

export default function (nadi) {
    nadi.settingsPage({
        id: "tools",
        label: "Tools",
        icon: "grid",
        tabs: [
            {
                id: "groups",
                label: "Groups",
                info: "Reusable sets of local working tools that bots can reference.",
                component: ToolGroupsPage,
            },
            {
                id: "templates",
                label: "Templates",
                info: "Base tool policies bots can follow live or compare against; preview shows affected followers before Save.",
                component: ToolTemplatesPage,
            },
        ],
    });
}
