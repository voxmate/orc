import {voxmate} from "@voxmate/voxmate";

const USER_DOOR_BASE = "https://platform.voxmate.com/user/voxlet/";

export class NotifyPrefsError extends Error {
    constructor(override readonly message: string) {
        super(message);
    }
}

export async function getNotifyAllowed(): Promise<boolean> {
    const result = await door<{ state?: { allowed?: boolean } }>("getNotifyState", {}, true);
    return result.state?.allowed !== false;
}

export async function setNotifyAllowed(allowed: boolean): Promise<void> {
    await door("setNotifyAllowed", {allowed: allowed});
}

async function door<T>(verb: string, payload: object, safeToRepeat: boolean = false): Promise<T> {
    const ident = voxmate.system.reflection.getVoxletManifest().ident;
    const response = await voxmate.http.request(
        USER_DOOR_BASE + verb, "POST", JSON.stringify({ident: ident, ...payload}), {}, {safeToRepeat});
    if (response.code < 200 || response.code >= 300 || !response.isValidJson)
        throw new NotifyPrefsError(`notify prefs ${verb} failed with status ${response.code}`);
    return JSON.parse(response.content!) as T;
}
