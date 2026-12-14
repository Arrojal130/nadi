// Settings → Skills: one page of this extension, with the owner's extra skill folders and Organize skills as its tabs.
// The pages themselves are the app's (`web/extensions/settings/skill-folders.js` also serves Edit bot → Skills → Folders).
import { SkillFoldersPage } from "/extensions/settings/skill-folders.js";
import { SkillOrganizePage } from "/extensions/settings/skill-organize.js";

export const nadiApi = 1;

export default function (nadi) {
    nadi.settingsPage({
        id: "skills",
        label: "Skills",
        icon: "folder",
        tabs: [
            {
                id: "folders",
                label: "Folders",
                info: "Extra folders Nadi loads skills from, after Pi's built-in places. Precedence: project, bot folders, built-in places, then global folders.",
                component: SkillFoldersPage,
            },
            {
                id: "organize",
                label: "Organize",
                info: "Sort a skills folder into categories up to 3 levels deep, check the moves, and commit them with git.",
                component: SkillOrganizePage,
            },
        ],
    });
}
