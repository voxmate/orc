import {beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {FakeWorld} from "./fakeWorld";
import {WorldClock} from "./WorldClock";

beforeEach(() => {
    vi.useFakeTimers();
    engine.world = new FakeWorld();
});

function pass(ms: number) {
    vi.advanceTimersByTime(ms);
}

describe("world time", () => {

    test("starts at 0 however long the voxlet has been open, and follows scene time", () => {
        pass(7000);
        const clock = new WorldClock();
        expect(clock.now()).toBe(0);

        pass(1500);
        expect(clock.now()).toBe(1500);
    });

    test("stands still with scene time while another voxlet is open", () => {
        let scene = 4000;
        const clock = new WorldClock(() => scene);
        scene += 95000;
        expect(clock.now()).toBe(95000);

        pass(30000);
        expect(clock.now()).toBe(95000);

        scene += 10;
        expect(clock.now()).toBe(95010);
    });
});

describe("holding", () => {

    test("a menu in the middle of a scene takes no world time", () => {
        const clock = new WorldClock();
        pass(12000);
        const release = clock.hold();
        expect(clock.held).toBe(true);

        pass(40000);
        expect(clock.now()).toBe(12000);

        release();
        expect(clock.held).toBe(false);
        expect(clock.now()).toBe(12000);

        pass(500);
        expect(clock.now()).toBe(12500);
    });

    test("time runs again when the last of several holds is released, in any order", () => {
        const clock = new WorldClock();
        pass(1000);
        const releaseMenu = clock.hold();
        pass(1000);
        const releaseHelp = clock.hold();
        pass(1000);

        releaseMenu();
        pass(1000);
        expect(clock.held).toBe(true);
        expect(clock.now()).toBe(1000);

        releaseHelp();
        pass(1000);
        expect(clock.held).toBe(false);
        expect(clock.now()).toBe(2000);
    });

    test("releasing twice does not let go of somebody else's hold", () => {
        const clock = new WorldClock();
        const releaseMenu = clock.hold();
        const releaseHelp = clock.hold();

        releaseMenu();
        releaseMenu();
        expect(clock.held).toBe(true);

        releaseHelp();
        expect(clock.held).toBe(false);
    });

    test("releasing twice takes back no time that has passed since", () => {
        const clock = new WorldClock();
        const release = clock.hold();
        release();
        pass(3000);
        release();
        expect(clock.now()).toBe(3000);
    });
});

describe("skipping", () => {

    test("time runs on from where it was moved to", () => {
        const clock = new WorldClock();
        pass(20000);
        clock.skipTo(90000);
        expect(clock.now()).toBe(90000);

        pass(250);
        expect(clock.now()).toBe(90250);
    });

    test("a held clock can be moved and stays held", () => {
        const clock = new WorldClock();
        pass(20000);
        const release = clock.hold();
        pass(5000);
        clock.skipTo(90000);
        pass(5000);
        expect(clock.held).toBe(true);
        expect(clock.now()).toBe(90000);

        release();
        pass(100);
        expect(clock.now()).toBe(90100);
    });

    test("time never goes back", () => {
        const clock = new WorldClock();
        pass(20000);
        clock.skipTo(15000);
        expect(clock.now()).toBe(20000);
    });
});

describe("telling others", () => {

    test("a handler hears of holds, releases and skips, and finds the clock already changed", () => {
        const clock = new WorldClock();
        const seen: [held: boolean, now: number][] = [];
        clock.onChange(() => seen.push([clock.held, clock.now()]));

        pass(1000);
        const release = clock.hold();
        pass(1000);
        release();
        clock.skipTo(5000);

        expect(seen).toEqual([[true, 1000], [false, 1000], [false, 5000]]);
    });

    test("holds within a hold, and skips that go nowhere, are not worth telling", () => {
        const clock = new WorldClock();
        pass(1000);
        const release = clock.hold();
        const handler = vi.fn();
        clock.onChange(handler);

        clock.hold()();
        clock.skipTo(500);
        expect(handler).not.toHaveBeenCalled();

        release();
        expect(handler).toHaveBeenCalledTimes(1);
    });

    test("a handler that is removed hears nothing more", () => {
        const clock = new WorldClock();
        const removed = vi.fn();
        const kept = vi.fn();
        const remove = clock.onChange(removed);
        clock.onChange(kept);

        remove();
        clock.skipTo(1000);

        expect(removed).not.toHaveBeenCalled();
        expect(kept).toHaveBeenCalledTimes(1);
    });
});
