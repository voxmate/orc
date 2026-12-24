import {beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {FakeWorld} from "./fakeWorld";
import {Hearing} from "./Hearing";
import {ISceneHost, ISpeakingLine, ScenePlayer} from "./ScenePlayer";
import {ILineSpec, ISceneSpec, ITimers, TUNING} from "./types";
import {WorldClock} from "./WorldClock";

const RECORDED_MS = 2000;

const timers: ITimers = {
    setTimeout(fn, ms) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
    }
};

class Village implements ISceneHost {

    readonly clock = new WorldClock();
    readonly timers = timers;
    readonly hearing = new Hearing(this.clock, timers, {
        threshold: TUNING.hearingThreshold,
        checkMs: TUNING.hearingCheckMs,
        playerId: "player",
        isMoving: id => world.getObjects().some(object => object.id === id && object.moving)
    });
    readonly clueShare = TUNING.clueShare;

    visible = false;
    readonly liveMs: { [line: string]: number } = {}; // where it differs from the recording
    readonly said: [line: string, at: number][] = [];
    readonly told: string[] = [];

    speak(line: ILineSpec): ISpeakingLine {
        const source = `voice:${line.id}`;
        const {clipId, durationMs} = world.addClip(line.recording, this.liveMs[line.id] ?? RECORDED_MS);
        world.disposeSource(source); // from the last time the scene was played
        world.createSource(source, clipId, {object: line.speaker, maxDistance: TUNING.voiceMaxDistance});
        this.said.push([line.id, this.clock.now()]);
        return {source, durationMs, done: world.playSource(source), stop: () => world.stopSource(source)};
    }

    recordedMs(): number {
        return RECORDED_MS;
    }

    isPlayerVisible(): boolean {
        return this.visible;
    }

    clueFound(clue: string, scene: string) {
        this.told.push(`found ${clue} in ${scene}`);
    }

    interrupted(scene: string) {
        this.told.push(`interrupted ${scene}`);
    }
}

function line(id: string, speaker: string = "smith"): ILineSpec {
    return {id, speaker, text: id, recording: `${id}.ogg`};
}

const CHAT: ISceneSpec = {
    id: "chat", at: 0, cast: {smith: "forge", isolde: "gate"},
    lines: [line("one"), line("two", "isolde"), line("three")]
};

const SECRET: ISceneSpec = {
    ...CHAT, id: "debt",
    requiresHidden: true,
    cover: [line("rain"), line("indeed", "isolde")],
    clue: {id: "ledger", line: "two"}
};

let world: FakeWorld;
let village: Village;

// The smith and Isolde stand side by side, and the player south of them.
beforeEach(() => {
    vi.useFakeTimers();
    world = engine.world = new FakeWorld();
    village = new Village();
    world.createObject("player", {y: -5});
    world.attachListener("player");
    world.createObject("smith");
    world.createObject("isolde", {x: 1});
});

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}

function play(scene: ISceneSpec) {
    const player = new ScenePlayer(scene, village);
    const over = vi.fn();
    void player.play().then(over);
    return {player, over};
}

// A walk that takes no time.
function jump(y: number) {
    village.hearing.motionChanged();
    world.put("player", 0, y);
    village.hearing.motionChanged();
}

function walk(heading: number) {
    void world.walkObject("player", {heading, speed: 3});
    village.hearing.motionChanged();
}

function checkedSources(): string[] {
    return world.called("querySource").map(([source]) => source);
}

describe("the order and time of lines", () => {

    test("each line follows the one before after a short pause, and the scene ends with the last", async () => {
        const {over} = play(CHAT);
        await pass(6699);
        expect(village.said).toEqual([["one", 0], ["two", 2350], ["three", 4700]]);
        expect(over).not.toHaveBeenCalled();

        await pass(1);
        expect(over).toHaveBeenCalledTimes(1);
        expect(village.told).toEqual([]);
        expect(checkedSources()).toEqual([]);
    });

    test("a scene can set its own pause", async () => {
        play({...CHAT, pauseMs: 1000});
        await pass(8000);
        expect(village.said).toEqual([["one", 0], ["two", 3000], ["three", 6000]]);
    });

    test("times count from when the scene starts", async () => {
        await pass(5000);
        play(CHAT);
        await pass(6700);
        expect(village.said).toEqual([["one", 5000], ["two", 7350], ["three", 9700]]);
    });

    test("a live line that is shorter than its recording does not pull the next one forward", async () => {
        village.liveMs.one = 500;
        play(CHAT);
        await pass(6700);
        expect(village.said).toEqual([["one", 0], ["two", 2350], ["three", 4700]]);
    });

    test("a longer live line pushes the next one back, and they never overlap", async () => {
        village.liveMs.one = 3000;
        const {over} = play(CHAT);
        await pass(6999);
        expect(village.said).toEqual([["one", 0], ["two", 3000], ["three", 5000]]);
        expect(over).not.toHaveBeenCalled();

        await pass(1);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("the pauses make up for a line that was a little longer", async () => {
        village.liveMs.one = 2500;
        play(CHAT);
        await pass(6700);
        expect(village.said).toEqual([["one", 0], ["two", 2500], ["three", 4700]]);
    });
});

describe("when the world is paused", () => {

    test("a line in the middle goes on from where it was, and the rest keeps its world time", async () => {
        const {over} = play(CHAT);
        await pass(1000);
        world.pauseObject("smith");
        const release = village.clock.hold();
        await pass(40000);
        world.resumeObject("smith");
        release();

        await pass(5700);
        expect(village.said).toEqual([["one", 0], ["two", 2350], ["three", 4700]]);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("the pause between two lines waits as well", async () => {
        play(CHAT);
        await pass(2100);
        const release = village.clock.hold();
        expect(vi.getTimerCount()).toBe(0);
        await pass(40000);
        expect(village.said).toEqual([["one", 0]]);

        release();
        await pass(249);
        expect(village.said).toEqual([["one", 0]]);
        await pass(1);
        expect(village.said).toEqual([["one", 0], ["two", 2350]]);
        await pass(4350);
    });

    test("a line that is overdue still does not start until the world goes on", async () => {
        village.liveMs.one = 3000;
        const {player} = play(CHAT);
        await pass(2900);
        const release = village.clock.hold();
        await pass(500);
        expect(world.isPlaying("voice:one")).toBe(false);
        expect(village.said).toEqual([["one", 0]]);

        release();
        await pass(0);
        expect(village.said).toEqual([["one", 0], ["two", 2900]]);
        player.stop();
    });
});

describe("overhearing a secret unseen", () => {

    test("the clue unlocks through a window as its line ends, and the scene plays on to its end", async () => {
        world.addWall("house", -20, -1, 20, -1, "glass");
        const {over} = play(SECRET);
        await pass(4349);
        expect(village.told).toEqual([]);

        await pass(1);
        expect(village.told).toEqual(["found ledger in debt"]);

        await pass(2350);
        expect(village.said.map(([id]) => id)).toEqual(["one", "two", "three"]);
        expect(village.told).toEqual(["found ledger in debt"]);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("80% of the key line is enough, and less is not", async () => {
        play(SECRET);
        await pass(2350 + 1600);
        jump(-30);
        await pass(2750);
        expect(village.told).toEqual(["found ledger in debt"]);

        village.told.length = 0;
        world.put("player", 0, -5);
        play(SECRET);
        await pass(2350 + 1599);
        jump(-30);
        await pass(2751);
        expect(village.told).toEqual([]);
    });

    test("a player who leaves halfway through can come back for it the next day", async () => {
        play(SECRET);
        await pass(2350 + 1000);
        jump(-30);
        await pass(3350);
        expect(village.said).toHaveLength(3);
        expect(village.told).toEqual([]);

        world.put("player", 0, -5);
        play(SECRET);
        await pass(6700);
        expect(village.told).toEqual(["found ledger in debt"]);
    });

    test("only the key line is listened to, even while the player walks", async () => {
        walk(90);
        play(SECRET);
        await pass(6700);
        expect(new Set(checkedSources())).toEqual(new Set(["voice:two"]));
        expect(vi.getTimerCount()).toBe(0);
    });

    test("somebody who hears every line but the key line learns nothing", async () => {
        play(SECRET);
        await pass(2200);
        jump(-30);
        await pass(2300);
        jump(-5);
        await pass(2200);
        expect(village.told).toEqual([]);
    });
});

describe("a visible player near a secret", () => {

    beforeEach(() => {
        village.visible = true;
    });

    test("standing there from the start hears nothing but the cover", async () => {
        const {over} = play(SECRET);
        await pass(0);
        expect(world.isPlaying("voice:one")).toBe(false);
        expect(world.isPlaying("voice:rain")).toBe(true);

        await pass(4350);
        expect(village.said).toEqual([["one", 0], ["rain", 0], ["indeed", 2350]]);
        expect(village.told).toEqual(["interrupted debt"]);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("coming within hearing behind a wall breaks the scene off in the middle of a line", async () => {
        world.addWall("house", -20, -1, 20, -1, "wood");
        world.put("player", 0, -6.2);
        play(SECRET);
        walk(0); // 4.7 m away at the second check, 3.95 m at the third
        await pass(749);
        expect(world.isPlaying("voice:one")).toBe(true);
        expect(village.told).toEqual([]);

        await pass(1);
        expect(world.isPlaying("voice:one")).toBe(false);
        expect(village.told).toEqual(["interrupted debt"]);

        world.forget();
        await pass(4350);
        expect(village.said).toEqual([["one", 0], ["rain", 750], ["indeed", 3100]]);
        expect(village.told).toEqual(["interrupted debt"]);
        expect(checkedSources()).toEqual([]);
    });

    test("the key line itself is cut short as well, and its clue stays hidden", async () => {
        world.put("player", 0, -30);
        play(SECRET);
        await pass(2350 + 1900);
        jump(-5);
        await pass(4350);
        expect(village.said).toEqual([["one", 0], ["two", 2350], ["rain", 4250], ["indeed", 6600]]);
        expect(village.told).toEqual(["interrupted debt"]);
    });

    test("somebody noticed only as a line ends still breaks the scene off", async () => {
        village.liveMs.one = 1900;
        world.put("player", 0, -15.5);
        play(SECRET);
        walk(0); // 10.25 m away at the last check before the end, 9.8 m at the end
        await pass(1900);
        expect(village.said).toEqual([["one", 0], ["rain", 1900]]);
        expect(village.told).toEqual(["interrupted debt"]);
        await pass(4350);
    });

    test("out of hearing the scene plays to its end, with every line watched and no clue found", async () => {
        world.put("player", 0, -30);
        const {over} = play(SECRET);
        await pass(6700);
        expect(village.said.map(([id]) => id)).toEqual(["one", "two", "three"]);
        expect(new Set(checkedSources())).toEqual(new Set(["voice:one", "voice:two", "voice:three"]));
        expect(village.told).toEqual([]);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("a scene without cover just ends", async () => {
        const {over} = play({...SECRET, cover: undefined});
        await pass(0);
        expect(village.said).toEqual([["one", 0]]);
        expect(village.told).toEqual(["interrupted debt"]);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("whether the player can be seen is read at each check", async () => {
        village.visible = false;
        play(SECRET);
        await pass(3000);
        village.visible = true;
        expect(village.told).toEqual([]);

        village.hearing.motionChanged();
        expect(village.told).toEqual(["interrupted debt"]);
        await pass(4350);
        expect(village.told).toEqual(["interrupted debt"]);
    });
});

describe("a clue in a scene that is no secret", () => {

    const NEWS: ISceneSpec = {...SECRET, id: "news", requiresHidden: false};

    test.each([true, false])("unlocks for anyone who hears its line (visible: %s)", async visible => {
        village.visible = visible;
        play(NEWS);
        await pass(6700);
        expect(village.said.map(([id]) => id)).toEqual(["one", "two", "three"]);
        expect(village.told).toEqual(["found ledger in news"]);
    });

    test("but not for somebody who is too far away", async () => {
        village.visible = true;
        world.put("player", 0, -30);
        play(NEWS);
        await pass(6700);
        expect(village.told).toEqual([]);
    });
});

describe("stopping", () => {

    test("silences the line at once and starts no other", async () => {
        const {player, over} = play(CHAT);
        await pass(1000);
        player.stop();
        expect(world.isPlaying("voice:one")).toBe(false);

        await pass(0);
        expect(over).toHaveBeenCalledTimes(1);
        await pass(10000);
        expect(village.said).toEqual([["one", 0]]);
    });

    test.each([true, false])("ends the pause between two lines (clock held: %s)", async held => {
        const {player, over} = play(CHAT);
        await pass(2100);
        if (held)
            village.clock.hold();
        await pass(0);
        player.stop();
        expect(vi.getTimerCount()).toBe(0);

        await pass(10000);
        expect(over).toHaveBeenCalledTimes(1);
        expect(village.said).toEqual([["one", 0]]);
    });

    test("also ends the cover", async () => {
        village.visible = true;
        const {player, over} = play(SECRET);
        await pass(1000);
        player.stop();
        await pass(10000);
        expect(village.said).toEqual([["one", 0], ["rain", 0]]);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("in the key line gives up on the clue, and its source can go at once", async () => {
        const {player} = play(SECRET);
        await pass(2350 + 1900);
        player.stop();
        world.disposeSource("voice:two");
        expect(() => village.hearing.motionChanged()).not.toThrow();

        await pass(10000);
        expect(village.told).toEqual([]);
    });

    test("the game can stop the scene as it breaks off, and hears no cover", async () => {
        village.visible = true;
        world.put("player", 0, -30);
        const {player, over} = play(SECRET);
        vi.spyOn(village, "interrupted").mockImplementation(() => player.stop());
        await pass(1000);
        jump(-5);
        await pass(10000);
        expect(village.said).toEqual([["one", 0]]);
        expect(over).toHaveBeenCalledTimes(1);
    });

    test("a line stopped by somebody else ends the scene quietly", async () => {
        const {over} = play(SECRET);
        await pass(3000);
        walk(90);
        world.stopSource("voice:two");
        await pass(0);
        expect(over).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);

        await pass(10000);
        expect(village.said).toHaveLength(2);
        expect(village.told).toEqual([]);
    });
});

test("an engine failure reaches whoever plays the scene, and leaves nothing running", async () => {
    walk(90);
    vi.spyOn(village, "speak").mockReturnValue({
        source: "voice:one", durationMs: RECORDED_MS, done: Promise.reject("the world has stopped"), stop() {}
    });
    world.createSource("voice:one", world.addClip("one.ogg", RECORDED_MS).clipId, {object: "smith"});
    await expect(new ScenePlayer({...SECRET, clue: {id: "ledger", line: "one"}}, village).play())
        .rejects.toBe("the world has stopped");
    expect(vi.getTimerCount()).toBe(0);
});

test("two scenes at once in different places do not disturb each other", async () => {
    village.visible = true;
    world.createObject("sorrel", {x: 60});
    play(SECRET);
    const elsewhere = play({
        ...SECRET, id: "poison",
        lines: [line("herbs", "sorrel"), line("dose", "sorrel")],
        cover: [line("tea", "sorrel")]
    });
    await pass(4350);
    expect(village.told).toEqual(["interrupted debt"]);
    expect(village.said.map(([id]) => id).sort()).toEqual(["dose", "herbs", "indeed", "one", "rain"]);
    expect(elsewhere.over).toHaveBeenCalledTimes(1);
});
