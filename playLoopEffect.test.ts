import {beforeEach, describe, expect, test, vi} from "vitest";

const player = vi.hoisted(() => ({
    init: vi.fn(async (..._args: unknown[]) => "player-1"),
    prep: vi.fn(async () => false),
}));

vi.mock("@voxmate/voxmate", async () => {
    const actual = await vi.importActual<typeof import("@voxmate/voxmate")>("@voxmate/voxmate");
    const voxmate = {audio: {player}};
    return {...actual, voxmate, default: voxmate};
});

import {RollActivity} from "./RollActivity";

class LoopingActivity extends RollActivity {
    override wrap(promise: any): any {
        return promise;
    }
}

function loopOf(resource: string) {
    const activity: LoopingActivity = Object.create(LoopingActivity.prototype);
    return activity.playLoopEffect(resource, 10);
}

describe("playLoopEffect", () => {
    beforeEach(() => {
        player.init.mockClear();
    });

    test("loads a voxlet's own asset without streaming it", async () => {
        await loopOf("~loops/village.wav");
        expect(player.init).toHaveBeenCalledWith("~loops/village.wav", false, true, true);
    });

    test("streams everything else", async () => {
        await loopOf("https://example.com/rain.mp3");
        expect(player.init).toHaveBeenCalledWith("https://example.com/rain.mp3", true, true, true);
    });
});
