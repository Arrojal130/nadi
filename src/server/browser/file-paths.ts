import { posix, win32 } from "node:path";

/** Computer paths are POSIX even from Windows; a Host path arrives in the Host's own grammar. */
export function browserPaths(absolute: string): typeof posix {
    return /^(?:[a-z]:[\\/]|\\\\)/i.test(absolute) ? win32 : posix;
}
