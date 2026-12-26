import {beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {IWorldClip} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {ClipShelf, IClipRequest} from "./ClipShelf";
import {FakeWorld} from "./fakeWorld";

// Files arrive at once, except for those that a test holds back.
class FakePhone {

    readonly asked: string[] = [];
    private readonly held = new Map<string, ControllablePromise<void>>();

    hold(...names: string[]) {
        for (const name of names)
            this.held.set(name, new ControllablePromise<void>());
    }

    async deliver(name: string) {
        this.letGo(name).resolve();
        await settle();
    }

    async fail(name: string, reason: string) {
        this.letGo(name).reject(reason);
        await settle();
    }

    ensure(name: string, options?: { loadingSound?: boolean }): Promise<void> {
        this.asked.push(options?.loadingSound === false ? name : `${name} aloud`);
        return this.held.get(name) ?? Promise.resolve();
    }

    private letGo(name: string): ControllablePromise<void> {
        const file = this.held.get(name)!;
        this.held.delete(name);
        return file;
    }
}

let world: FakeWorld;
let phone: FakePhone;
let shelf: ClipShelf;

beforeEach(() => {
    vi.useFakeTimers();
    world = engine.world = new FakeWorld();
    phone = engine.assets = new FakePhone();
    shelf = new ClipShelf(({clipId}) => world.unloadClip(clipId));
});

async function settle() {
    await vi.advanceTimersByTimeAsync(0);
}

function files(...assets: string[]): IClipRequest[] {
    return assets.map(asset => ({asset}));
}

describe("loading", () => {

    test("asks for a file without a sound, and loads the clip once the file is there", async () => {
        phone.hold("a");
        const loading = shelf.load("phase", files("a"), false);
        await settle();
        expect(phone.asked).toEqual(["a"]);
        expect(world.called("loadClip")).toEqual([]);
        expect(() => shelf.clip("a")).toThrow("'a' is not loaded");

        await phone.deliver("a");
        await loading;
        expect(world.called("loadClip")).toEqual([["~a"]]);
        expect(shelf.clip("a")).toEqual({clipId: expect.any(Number), durationMs: 1000});
    });

    test("takes three files at a time, in the order given", async () => {
        phone.hold("a", "b", "c", "d", "e");
        void shelf.load("phase", files("a", "b", "c", "d", "e"), false);
        await settle();
        expect(phone.asked).toEqual(["a", "b", "c"]);

        await phone.deliver("b");
        expect(phone.asked).toEqual(["a", "b", "c", "d"]);
    });

    test("does nothing for what is loaded already", async () => {
        await shelf.load("phase", files("a", "b"), false);
        world.forget();
        await shelf.load("phase", files("a", "b"), true);
        expect(phone.asked).toEqual(["a", "b"]);
        expect(world.called("loadClip")).toEqual([]);
    });

    test("asks aloud for every missing file once the player waits, and still loads each only once", async () => {
        phone.hold("a", "b", "c", "d", "e");
        const quiet = shelf.load("phase", files("a", "b", "c", "d", "e"), false);
        await phone.deliver("a");

        phone.asked.length = 0;
        const awaited = shelf.load("phase", files("a", "b", "c", "d", "e"), true);
        expect(phone.asked).toEqual(["b aloud", "c aloud", "d aloud", "e aloud"]);

        for (const name of ["b", "c", "d", "e"])
            await phone.deliver(name);
        await Promise.all([quiet, awaited]);
        expect(world.called("loadClip")).toHaveLength(5);
    });

    test("what the player waits for goes ahead of the rest", async () => {
        phone.hold("a", "b", "c", "d");
        void shelf.load("phase", files("a", "b", "c", "d"), false);
        void shelf.load("conversation", files("answer"), true);
        await settle();
        expect(world.loaded).toEqual([]);

        await phone.deliver("a");
        expect(world.loaded).toEqual(["~a", "~answer"]);
        expect(phone.asked).toEqual(["a", "b", "c", "answer aloud", "answer aloud", "d"]);
    });
});

describe("a file that cannot be had", () => {

    test("is reported at once, while the others go on loading", async () => {
        phone.hold("a", "b");
        const loading = shelf.load("phase", files("a", "b", "c", "d"), false);
        const failure = expect(loading).rejects.toBe("unavailable");
        await settle();
        await phone.fail("a", "unavailable");
        await failure;
        expect(world.loaded).toEqual(["~c", "~d"]);

        await phone.deliver("b");
        expect(world.loaded).toEqual(["~c", "~d", "~b"]);
    });

    test("is reported at once to a player who waits, although three others are stuck on their way", async () => {
        phone.hold("a", "b", "c", "d", "e");
        const failure = expect(shelf.load("phase", files("a", "b", "c", "d", "e"), true)).rejects.toBe("offline");
        await settle();
        await phone.fail("d", "offline");
        await failure;

        const again = shelf.load("phase", files("a", "b", "c", "d", "e"), true);
        for (const name of ["a", "b", "c", "e"])
            await phone.deliver(name);
        await again;
        expect([...world.loaded].sort()).toEqual(["~a", "~b", "~c", "~d", "~e"]);
        expect(world.called("loadClip")).toHaveLength(5);
    });

    test("is all that is loaded when it is asked for again", async () => {
        phone.hold("b");
        const failure = expect(shelf.load("phase", files("a", "b", "c"), false)).rejects.toBe("offline");
        await settle();
        await phone.fail("b", "offline");
        await failure;

        world.forget();
        await shelf.load("phase", files("a", "b", "c"), false);
        expect(world.called("loadClip")).toEqual([["~b"]]);
    });

    test("is reported when the engine cannot load the clip either", async () => {
        world.failureOf = () => "unavailable";
        await expect(shelf.load("phase", files("a"), true)).rejects.toBe("unavailable");
    });
});

describe("owners", () => {

    test("share a clip, which stays until the last of them has dropped it", async () => {
        phone.hold("a");
        const both = [shelf.load("phase", files("a"), false), shelf.load("conversation", files("a"), false)];
        await phone.deliver("a");
        await Promise.all(both);
        expect(world.called("loadClip")).toHaveLength(1);

        shelf.drop("conversation");
        expect(world.loaded).toEqual(["~a"]);
        shelf.drop("phase");
        expect(world.loaded).toEqual([]);
    });

    test("who drop what is still loading leave nothing behind, and what was waiting is never fetched", async () => {
        phone.hold("a", "b", "c", "d");
        const loading = shelf.load("phase", files("a", "b", "c", "d"), false);
        await settle();
        shelf.drop("phase");

        for (const name of ["a", "b", "c"])
            await phone.deliver(name);
        await loading;
        expect(phone.asked).toEqual(["a", "b", "c"]);
        expect(world.loaded).toEqual([]);
    });

    test("are not told about trouble with what they have dropped", async () => {
        phone.hold("a");
        const loading = shelf.load("phase", files("a"), false);
        await settle();
        shelf.drop("phase");
        await phone.fail("a", "offline");
        await expect(loading).resolves.toBeUndefined();
    });

    test("who change their mind while it loads get the one that is on its way", async () => {
        phone.hold("a");
        const first = shelf.load("phase", files("a"), false);
        await settle();
        shelf.drop("phase");
        const second = shelf.load("phase", files("a"), false);

        await phone.deliver("a");
        await Promise.all([first, second]);
        expect(world.called("loadClip")).toHaveLength(1);
        expect(world.loaded).toEqual(["~a"]);
    });

    test("all lose everything with clear(), also what is on its way", async () => {
        phone.hold("b");
        void shelf.load("always", files("a"), false);
        void shelf.load("phase", files("b"), false);
        await settle();
        expect(world.loaded).toEqual(["~a"]);

        shelf.clear();
        expect(world.loaded).toEqual([]);
        await phone.deliver("b");
        expect(world.loaded).toEqual([]);
    });
});

describe("a live line", () => {

    test("takes the place of its file, which is left alone", async () => {
        const clip = world.addClip("live", 1300);
        await shelf.load("phase", [{asset: "a", live: async () => clip}], true);
        expect(shelf.clip("a")).toEqual(clip);
        expect(phone.asked).toEqual([]);

        shelf.drop("phase");
        expect(world.loaded).toEqual([]);
    });

    test("that cannot be made uses its file, asked for aloud if the player has begun to wait", async () => {
        const attempt = new ControllablePromise<IWorldClip | null>();
        const request: IClipRequest = {asset: "a", live: () => attempt};
        const quiet = shelf.load("phase", [request], false);
        const awaited = shelf.load("phase", [request], true);
        await settle();
        expect(phone.asked).toEqual([]);

        attempt.resolve(null);
        await Promise.all([quiet, awaited]);
        expect(phone.asked).toEqual(["a aloud"]);
        expect(world.loaded).toEqual(["~a"]);
    });
});
