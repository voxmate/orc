import { describe, expect, test, vi } from "vitest";

vi.mock("@voxmate/voxmate", async () => {
    const actual = await vi.importActual<typeof import("@voxmate/voxmate")>("@voxmate/voxmate");
    const mockVoxmate = {
        system: {
            reflection: {
                getVoxletManifest: () => ({ name: "GitHub Helper" }),
            },
        },
        audio: {
            sound: vi.fn(),
        },
    };
    return {
        ...actual,
        voxmate: mockVoxmate,
        default: mockVoxmate,
    };
});

import { isPermissionDenied, isSecretPermissionDenied, permissionDeniedSentence } from "./orc";
import { Rolodex } from "./rolodex";

describe("secret permission denials and DoubleRight in ORC", () => {
    test("recognizes secret PermissionDeniedError and formats host-specific sentence", () => {
        const err = Object.assign(new Error("permission denied: secret:github-token@api.github.com"), {
            name: "PermissionDeniedError",
            permission: "secret:github-token@api.github.com",
        });

        expect(isPermissionDenied(err)).toBe(true);
        expect(isSecretPermissionDenied(err)).toBe(true);
        expect(permissionDeniedSentence(err)).toBe(
            "GitHub Helper can't use your github-token secret for api.github.com because you didn't allow it."
        );
    });

    test("RolodexEntryBuilder.onDoubleRight attaches doubleRight activity thunk", () => {
        const rolodex = new Rolodex({} as any);
        const called = vi.fn();
        const entry = rolodex.add("Weather", async () => {}).onDoubleRight(async () => {
            called();
        });
        expect(typeof entry.declaration.doubleRight).toBe("function");
    });
});
