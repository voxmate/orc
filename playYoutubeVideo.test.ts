import {expect, test, vi} from "vitest";

vi.mock("@voxmate/voxmate", async () => {
    const actual = await vi.importActual<typeof import("@voxmate/voxmate")>("@voxmate/voxmate");
    return {...actual, voxmate: {}, default: {}};
});

import {RollActivity} from "./RollActivity";

class VideoActivity extends RollActivity {
    readonly said: string[] = [];
    readonly visited: string[] = [];

    override async sayDynamicInfo(text: any): Promise<any> {
        this.said.push(text);
        return {kind: "gesture"};
    }

    protected override async goto(ident: string): Promise<any> {
        this.visited.push(ident);
        return {};
    }
}

test("a YouTube video is explained instead of opened", async () => {
    const activity: VideoActivity = Object.assign(Object.create(VideoActivity.prototype), {said: [], visited: []});

    expect(await activity.playYoutubeVideo("VSqdBotRGG8")).toBeUndefined();

    expect(activity.said).toEqual(["Voxmate can't play YouTube videos right now."]);
    expect(activity.visited).toEqual([]);
});
