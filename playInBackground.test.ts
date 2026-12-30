import {beforeEach, describe, expect, test, vi} from "vitest";

const player = vi.hoisted(() => ({
    init: vi.fn(async (..._args: unknown[]) => "player-1"),
    prep: vi.fn(async () => true),
    setVolume: vi.fn(async () => undefined),
    setPosition: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
}));

vi.mock("@voxmate/voxmate", async () => {
    const actual = await vi.importActual<typeof import("@voxmate/voxmate")>("@voxmate/voxmate");
    const voxmate = {audio: {player}};
    return {...actual, voxmate, default: voxmate};
});

import {RollActivity} from "./RollActivity";

function listener(): RollActivity {
    return Object.assign(Object.create(RollActivity.prototype), {
        wrap: (promise: unknown) => promise,
        race: (...promises: Promise<unknown>[]) => Promise.race(promises),
        haltIfEnded: async () => undefined,
        onEnd: () => undefined,
        tapInput: () => () => undefined,
    });
}

const cannotBeLoaded = () => player.init.mockRejectedValueOnce(new Error("offline"));
const cannotBePrepared = () => player.prep.mockResolvedValueOnce(false);

describe("playInBackground", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    for (const [what, happens] of Object.entries({"can't be loaded": cannotBeLoaded, "can't be prepared": cannotBePrepared})) {
        test(`a sound that ${what} is silent, and can be awaited and stopped`, async () => {
            happens();
            const controller = await listener().playInBackground("~/chime.mp3");
            expect(controller).toBeDefined();
            expect(controller.unableToStartPlayback).toBe(true);
            await controller.done();
            await controller.stop();
            expect(player.play).not.toHaveBeenCalled();
        });

        test(`playInForeground goes on at once without a sound that ${what}`, async () => {
            happens();
            expect(await listener().playInForeground("~/chime.mp3")).toBeNull();
            expect(player.play).not.toHaveBeenCalled();
        });
    }

    test("a sound that is there is played to its end and given back", async () => {
        const controller = await listener().playInBackground("~/chime.mp3", {volume: 15});
        expect(controller.unableToStartPlayback).toBe(false);
        await controller.done();
        expect(player.play).toHaveBeenCalledWith("player-1");
        expect(player.dispose).toHaveBeenCalledWith("player-1");
    });
});
