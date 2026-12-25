import {beforeEach, describe, expect, test, vi} from "vitest";

const sdk = vi.hoisted(() => ({
    permissions: {request: vi.fn()},
    system: {
        copyToClipboard: vi.fn(),
        telemetry: {error: vi.fn()},
        reflection: {getVoxletManifest: () => ({name: "News"})},
    },
}));

vi.mock("@voxmate/voxmate", async () => {
    const actual = await vi.importActual<typeof import("@voxmate/voxmate")>("@voxmate/voxmate");
    return {...actual, voxmate: sdk, default: sdk};
});

import {RollActivity} from "./RollActivity";

class CopyActivity extends RollActivity {
    said: string[] = [];

    copy() {
        return this.attemptGatedAction(() => {
            sdk.system.copyToClipboard();
        }, "clipboard");
    }

    override sound(): any {
    }

    override async wrap<T>(promise: Promise<T>): Promise<T> {
        return await promise;
    }

    override async sayDynamicInfo(text: any): Promise<any> {
        this.said.push(text);
    }
}

function makeActivity(): CopyActivity {
    return Object.assign(Object.create(CopyActivity.prototype), {said: []});
}

describe("an action that needs a permission", () => {

    beforeEach(() => vi.clearAllMocks());

    test("runs after a yes", async () => {
        sdk.permissions.request.mockResolvedValue(true);
        const activity = makeActivity();

        expect(await activity.copy()).toBe(true);

        expect(sdk.permissions.request).toHaveBeenCalledExactlyOnceWith("clipboard");
        expect(sdk.system.copyToClipboard).toHaveBeenCalledOnce();
        expect(activity.said).toEqual([]);
    });

    test("doesn't run after a no, and says so and how to be asked again", async () => {
        sdk.permissions.request.mockResolvedValue(false);
        const activity = makeActivity();

        expect(await activity.copy()).toBe(false);

        expect(sdk.system.copyToClipboard).not.toHaveBeenCalled();
        expect(activity.said).toEqual(["News can't use the clipboard because you didn't allow it. Open News again to be asked again."]);
    });

    test("doesn't run when the voxlet never declared the permission", async () => {
        sdk.permissions.request.mockRejectedValue({name: "PermissionDeniedError", permission: "clipboard"});
        const activity = makeActivity();

        expect(await activity.copy()).toBe(false);

        expect(sdk.system.copyToClipboard).not.toHaveBeenCalled();
        expect(activity.said).toEqual(["News can't use the clipboard because you didn't allow it."]);
    });
});
