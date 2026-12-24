import {beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {IWorldSourceOptions, WorldMaterial} from "@voxmate/voxmate";
import {FakeWorld} from "./fakeWorld";
import {Hearing, IListening, ISpeaking} from "./Hearing";
import {ITimers, TUNING} from "./types";
import {WorldClock} from "./WorldClock";

const LINE_MS = 2000;

const timers: ITimers = {
    setTimeout(fn, ms) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
    }
};

let world: FakeWorld;
let clock: WorldClock;
let hearing: Hearing;

// The smith stands at the origin, and the player south of him.
beforeEach(() => {
    vi.useFakeTimers();
    world = engine.world = new FakeWorld();
    clock = new WorldClock();
    hearing = new Hearing(clock, timers, {
        threshold: TUNING.hearingThreshold,
        checkMs: TUNING.hearingCheckMs,
        playerId: "player",
        isMoving: id => world.getObjects().some(object => object.id === id && object.moving)
    });
    world.createObject("player", {y: -5});
    world.attachListener("player");
    world.createObject("smith");
});

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}

// Hearing only asks where the sound is, so the source does not have to play.
function speak(speaker: string = "smith", options: IWorldSourceOptions = {}): ISpeaking {
    const source = `voice:${speaker}`;
    world.disposeSource(source);
    const {clipId} = world.addClip(source, LINE_MS);
    world.createSource(source, clipId, {object: speaker, maxDistance: TUNING.voiceMaxDistance, ...options});
    return {source, speaker, durationMs: LINE_MS};
}

function isWithinHearing(speaking: ISpeaking): boolean {
    const onHeard = vi.fn();
    hearing.listen(speaking, onHeard).cancel();
    return onHeard.mock.calls.length > 0;
}

function walk(id: string, heading: number, speed: number) {
    void world.walkObject(id, {heading, speed});
    hearing.motionChanged();
}

function stand(id: string) {
    world.stopObject(id);
    hearing.motionChanged();
}

// A walk that takes no time.
function jump(id: string, x: number, y: number) {
    hearing.motionChanged();
    world.put(id, x, y);
    hearing.motionChanged();
}

function checks(): number {
    return world.called("querySource").length;
}

describe("the hearing distance", () => {

    test.each<[string, WorldMaterial | null, number, number]>([
        ["in the open", null, 9.9, 10.1],
        ["through glass", "glass", 5.4, 5.6],
        ["through wood", "wood", 4.4, 4.6],
        ["through brick", "brick", 1.9, 2.1],
        ["through concrete", "concrete", 1.1, 1.3]
    ])("%s", (_, material, near, far) => {
        if (material)
            world.addWall("wall", -20, -0.5, 20, -0.5, material);
        const speaking = speak();

        world.put("player", 0, -near);
        expect(isWithinHearing(speaking)).toBe(true);

        world.put("player", 0, -far);
        expect(isWithinHearing(speaking)).toBe(false);
    });

    test("10 meters in the open is still within hearing, because the voice does not fade out before", () => {
        world.put("player", 0, -10);
        expect(isWithinHearing(speak())).toBe(true);
    });

    test("does not depend on facing, ducking or the volume of the voice", () => {
        const speaking = speak("smith", {volume: 0.05});
        world.setSceneDucking(0.25);
        for (const facing of [0, 90, 180, 270]) {
            world.put("player", 0, -9.9, facing);
            expect(isWithinHearing(speaking)).toBe(true);
            world.put("player", 0, -10.1, facing);
            expect(isWithinHearing(speaking)).toBe(false);
        }
    });
});

describe("how much of a line was heard", () => {

    test("all of it from close by, and nothing from far away", async () => {
        const near = hearing.listen(speak());
        await pass(LINE_MS);
        expect(near.finish()).toBe(1);

        world.put("player", 0, -30);
        const far = hearing.listen(speak());
        await pass(LINE_MS);
        expect(far.finish()).toBe(0);
    });

    test("the part before the player walks out of hearing", async () => {
        world.put("player", 0, -9);
        const listening = hearing.listen(speak());
        await pass(1000);
        walk("player", 180, 3); // 9.75 m away at the first check, 10.5 m at the second
        await pass(1000);
        expect(listening.finish()).toBe(1250 / LINE_MS);
    });

    test("the part after the player has walked into hearing", async () => {
        world.put("player", 0, -12);
        const listening = hearing.listen(speak());
        walk("player", 0, 3); // 10.5 m away at the second check, 9.75 m at the third
        await pass(LINE_MS);
        expect(listening.finish()).toBe(1250 / LINE_MS);
    });

    test("the part before the speaker walks away from a player who stands still", async () => {
        world.put("player", 0, -9);
        const listening = hearing.listen(speak());
        walk("smith", 0, 3);
        await pass(LINE_MS);
        expect(listening.finish()).toBe(250 / LINE_MS);
    });

    test("every part, when the player leaves and comes back", async () => {
        const listening = hearing.listen(speak());
        await pass(500);
        jump("player", 0, -30);
        await pass(1000);
        jump("player", 0, -5);
        await pass(500);
        expect(listening.finish()).toBe(0.5);
    });

    test("the part after a door has opened", async () => {
        world.addWall("door", -1, -1, 1, -1, "brick");
        const listening = hearing.listen(speak());
        await pass(500);
        world.setWallEnabled("door", false);
        hearing.motionChanged();
        await pass(1500);
        expect(listening.finish()).toBe(0.75);
    });

    test("a menu in the middle of the line counts for nothing", async () => {
        const listening = hearing.listen(speak());
        await pass(1000);
        const release = clock.hold();
        await pass(40000);
        release();
        jump("player", 0, -30);
        await pass(1000);
        expect(listening.finish()).toBe(0.5);
    });

    test("a line that ends late is judged by its own length", async () => {
        const all = hearing.listen(speak());
        await pass(LINE_MS + 300);
        expect(all.finish()).toBe(1);

        const most = hearing.listen(speak());
        await pass(1700);
        jump("player", 0, -30);
        await pass(600);
        expect(most.finish()).toBe(0.85);
    });

    test("a line that ends early is judged by what was said of it", async () => {
        const all = hearing.listen(speak());
        await pass(LINE_MS - 100);
        expect(all.finish()).toBe(1);

        const half = hearing.listen(speak());
        await pass(950);
        jump("player", 0, -30);
        await pass(950);
        expect(half.finish()).toBe(0.5);
    });

    test("nothing of a line that is over before any time has passed", () => {
        expect(hearing.listen(speak()).finish()).toBe(0);
    });
});

describe("when it is checked", () => {

    test("only at the start and the end while nobody moves", async () => {
        const listening = hearing.listen(speak());
        expect(checks()).toBe(1);
        expect(vi.getTimerCount()).toBe(0);

        await pass(LINE_MS);
        expect(checks()).toBe(1);

        listening.finish();
        expect(checks()).toBe(2);
    });

    test.each(["player", "smith"])("4 times a second while the %s moves, and once when they stop", async walker => {
        const listening = hearing.listen(speak());
        walk(walker, 90, 1);
        world.forget();
        await pass(1000);
        expect(checks()).toBe(4);

        world.forget();
        stand(walker);
        expect(checks()).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
        listening.cancel();
    });

    test("no timer for somebody who is only passing by", () => {
        world.createObject("sorrel", {x: 3});
        const listening = hearing.listen(speak());
        walk("sorrel", 90, 1);
        expect(vi.getTimerCount()).toBe(0);
        listening.cancel();
    });

    test("no timer when nobody speaks, however much the player walks", () => {
        walk("player", 0, 3);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("no timer while the clock is held, and again 4 times a second after that", async () => {
        const listening = hearing.listen(speak());
        walk("player", 90, 1);
        await pass(600);

        world.pauseObject("player");
        const release = clock.hold();
        world.forget();
        expect(vi.getTimerCount()).toBe(0);
        await pass(40000);
        expect(checks()).toBe(0);

        world.resumeObject("player");
        release();
        await pass(1000);
        expect(checks()).toBe(4);
        listening.cancel();
    });

    test("tells the listener of each check that finds the line within hearing, the last one included", async () => {
        world.put("player", 0, -12);
        const onHeard = vi.fn();
        const listening = hearing.listen(speak(), onHeard);
        walk("player", 0, 3);
        await pass(500);
        expect(onHeard).not.toHaveBeenCalled();

        await pass(250);
        expect(onHeard).toHaveBeenCalledTimes(1);

        await pass(100);
        listening.finish();
        expect(onHeard).toHaveBeenCalledTimes(2);
    });

    test("ends with cancel()", async () => {
        const onHeard = vi.fn();
        const listening = hearing.listen(speak(), onHeard);
        walk("player", 90, 1);
        listening.cancel();
        onHeard.mockClear();
        expect(vi.getTimerCount()).toBe(0);

        stand("player");
        expect(onHeard).not.toHaveBeenCalled();
    });
});

describe("several lines at once", () => {

    beforeEach(() => {
        world.createObject("isolde", {x: 40});
    });

    test("each has its own share", async () => {
        const smith = hearing.listen(speak("smith"));
        await pass(1000);
        const isolde = hearing.listen(speak("isolde"));
        jump("player", 40, -5);
        await pass(1000);
        expect(smith.finish()).toBe(0.5);

        await pass(1000);
        expect(isolde.finish()).toBe(1);
    });

    test("share one timer, which goes on until the last line that needs it is over", async () => {
        const smith = hearing.listen(speak("smith"));
        const isolde = hearing.listen(speak("isolde"));
        walk("smith", 90, 1);
        expect(vi.getTimerCount()).toBe(1);

        isolde.finish();
        expect(vi.getTimerCount()).toBe(1);

        smith.finish();
        expect(vi.getTimerCount()).toBe(0);
    });

    test("one that is cancelled by what another sets off is not asked about any more", () => {
        world.put("player", 0, -30);
        let isolde: IListening | null = null;
        const smith = hearing.listen(speak("smith"), () => {
            isolde!.cancel();
            world.disposeSource("voice:isolde");
        });
        isolde = hearing.listen(speak("isolde"));

        world.put("player", 0, -5);
        expect(() => hearing.motionChanged()).not.toThrow();
        smith.cancel();
    });
});
