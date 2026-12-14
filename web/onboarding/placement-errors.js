// Submit rejections carry only the server message, not a placement-specific code.
export function isOmMoveError(message) {
    return typeof message === "string" && message.startsWith("Om is waiting to move to ");
}
