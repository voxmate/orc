import {beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const sounds: number[] = [];
    const voxmate = {
        audio: {
            sound(sound: number) {
                sounds.push(sound);
            }
        }
    };
    (globalThis as Record<string, unknown>)["voxmate"] = voxmate;
    return {sounds};
});

import {Actor, Sound} from "@voxmate/voxmate";
import {Rolodex, RolodexEntryBuilder} from "./rolodex";
import {IActivityDeclaration, IPickVisitOptions, PickVisitActivity} from "./pickers";

type Utterance = { kind: "say", text: any, actor: Actor | undefined } | { kind: "sound", sound: Sound };

type StubActivity = {
    transcript: Utterance[];
    say(text: any, options?: { actor?: Actor }): Promise<null>;
    sound(sound: Sound): void;
    asSayGroup(fn: () => Promise<void>): Promise<null>;
};

function stubActivity(): StubActivity {
    const transcript: Utterance[] = [];
    return {
        transcript,
        async say(text: any, options?: { actor?: Actor }) {
            transcript.push({kind: "say", text: text, actor: options?.actor});
            return null;
        },
        sound(sound: Sound) {
            transcript.push({kind: "sound", sound: sound});
        },
        async asSayGroup(fn: () => Promise<void>) {
            await fn();
            return null;
        }
    };
}

type Built = {
    items: IActivityDeclaration[];
    config: IPickVisitOptions<IActivityDeclaration>;
    activity: PickVisitActivity;
};

function build(dex: Rolodex, options: any = {}): Built {
    const activity = (dex as any).build(options) as PickVisitActivity;
    return {
        items: (activity as any).items,
        config: (activity as any).config,
        activity: activity
    };
}

// Entries carry no distinguishing data of their own — the activation closure passed to add()
// is the only stable identity a declaration exposes, so ring order is read off that.
function activationsOf(items: IActivityDeclaration[]): any[] {
    return items.map(item => (item.parameters ?? [])[1]);
}

function makeRolodex(names: string[]) {
    const activity = stubActivity();
    const dex = new Rolodex(activity as any);
    const activations: Record<string, () => Promise<string>> = {};
    const steps: Record<string, RolodexEntryBuilder> = {};
    for (const name of names) {
        activations[name] = async () => name;
        steps[name] = dex.add(name, activations[name]);
    }
    return {dex, activity, activations, steps, order: names.map(n => activations[n])};
}

function spoken(activity: StubActivity): any[] {
    return activity.transcript.filter(u => u.kind === "say").map(u => (u as any).text);
}

beforeEach(() => {
    hoisted.sounds.length = 0;
});

describe("Rolodex ring order", () => {

    test("builds the activity list in insertion order before any rotation", () => {
        const {dex, order} = makeRolodex(["a", "b", "c"]);
        const {items} = build(dex);
        expect(activationsOf(items)).toEqual(order);
    });

    test("rotation puts the focused entry first and wraps the rest around it", () => {
        const {dex, steps, activations} = makeRolodex(["a", "b", "c"]);
        dex.rotateIntoFocus(steps["b"]);
        const {items} = build(dex);
        expect(activationsOf(items)).toEqual([activations["b"], activations["c"], activations["a"]]);
    });

    test("rotation is relative to insertion order, not to the current ring", () => {
        const {dex, steps, activations} = makeRolodex(["a", "b", "c", "d"]);
        dex.rotateIntoFocus(steps["b"]);
        dex.rotateIntoFocus(steps["d"]);
        const {items} = build(dex);
        expect(activationsOf(items)).toEqual([
            activations["d"], activations["a"], activations["b"], activations["c"]
        ]);
    });

    test("re-rotating onto the entry already in focus is a no-op", () => {
        const {dex, steps, activations} = makeRolodex(["a", "b", "c"]);
        dex.rotateIntoFocus(steps["b"]);
        dex.rotateIntoFocus(steps["b"]);
        const {items} = build(dex);
        expect(activationsOf(items)).toEqual([activations["b"], activations["c"], activations["a"]]);
    });

    test("a single-entry ring rotates onto itself", () => {
        const {dex, steps} = makeRolodex(["only"]);
        dex.rotateIntoFocus(steps["only"]);
        expect(dex.size).toBe(1);
        expect(steps["only"].index).toBe(0);
        expect(dex.getStep(0)).toBe(steps["only"]);
        expect(dex.getStep(1)).toBeNull();
    });
});

describe("Rolodex step addressing", () => {

    test("getStep reads ring-relative positions after rotation", () => {
        const {dex, steps} = makeRolodex(["a", "b", "c"]);
        dex.rotateIntoFocus(steps["b"]);
        expect(dex.getStep(0)).toBe(steps["b"]);
        expect(dex.getStep(1)).toBe(steps["c"]);
        expect(dex.getStep(2)).toBe(steps["a"]);
    });

    test("getStep returns null outside the ring, including for -1", () => {
        const {dex, steps} = makeRolodex(["a", "b", "c"]);
        expect(dex.getStep(3)).toBeNull();
        expect(dex.getStep(-1)).toBeNull();
        dex.rotateIntoFocus(steps["c"]);
        expect(dex.getStep(3)).toBeNull();
        expect(dex.getStep(-1)).toBeNull();
    });

    test("getStep on an empty rolodex is null at 0 and at -1", () => {
        const activity = stubActivity();
        const dex = new Rolodex(activity as any);
        expect(dex.size).toBe(0);
        expect(dex.getStep(0)).toBeNull();
        expect(dex.getStep(-1)).toBeNull();
    });

    test("builder index follows the ring", () => {
        const {dex, steps} = makeRolodex(["a", "b", "c"]);
        expect([steps["a"].index, steps["b"].index, steps["c"].index]).toEqual([0, 1, 2]);
        dex.rotateIntoFocus(steps["b"]);
        expect([steps["b"].index, steps["c"].index, steps["a"].index]).toEqual([0, 1, 2]);
    });

    test("the player continuation-sentinel layout survives rotation onto the last duration", () => {
        const names = ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "unwind", "wrap"];
        const {dex, steps} = makeRolodex(names);
        dex.rotateIntoFocus(steps["d9"]);
        expect(dex.getStep(0)).toBe(steps["d9"]);
        expect(dex.getStep(1)).toBe(steps["unwind"]);
        expect(dex.getStep(2)).toBe(steps["wrap"]);
        expect(dex.getStep(dex.size - 1)).toBe(steps["d8"]);
    });
});

describe("Rolodex focus", () => {

    test("first() rotates and first(false) leaves the ring alone", () => {
        const {dex, steps, activations} = makeRolodex(["a", "b", "c"]);
        expect(steps["b"].first()).toBe(steps["b"]);
        expect(activationsOf(build(dex).items)).toEqual([activations["b"], activations["c"], activations["a"]]);
        expect(steps["c"].first(false)).toBe(steps["c"]);
        expect(activationsOf(build(dex).items)).toEqual([activations["b"], activations["c"], activations["a"]]);
    });

    test("rotating onto nothing is rejected", () => {
        const {dex} = makeRolodex(["a"]);
        expect(() => dex.rotateIntoFocus(null)).toThrow("invalid option");
    });

    test("rotating onto a foreign entry is rejected", () => {
        const {dex} = makeRolodex(["a", "b"]);
        const {steps: foreign} = makeRolodex(["x"]);
        expect(() => dex.rotateIntoFocus(foreign["x"])).toThrow("Element not member of this Rolodex");
    });

    test("rotating an empty rolodex is rejected", () => {
        const activity = stubActivity();
        const dex = new Rolodex(activity as any);
        const {steps: foreign} = makeRolodex(["x"]);
        expect(() => dex.rotateIntoFocus(foreign["x"])).toThrow("Element not member of this Rolodex");
    });
});

describe("Rolodex goto tokens", () => {

    function thrownBy(fn: () => void): any {
        try {
            fn();
        } catch (e) {
            return e;
        }
        return null;
    }

    test("builder goto carries the ring-relative index", () => {
        const {dex, steps} = makeRolodex(["a", "b", "c"]);
        expect(thrownBy(() => steps["c"].goto()).index).toBe(2);
        dex.rotateIntoFocus(steps["b"]);
        expect(thrownBy(() => steps["b"].goto()).index).toBe(0);
        expect(thrownBy(() => steps["a"].goto()).index).toBe(2);
    });

    test("goto tokens are tagged with the rolodex id", () => {
        const {dex, steps} = makeRolodex(["a"]);
        expect(thrownBy(() => steps["a"].goto()).id).toBe(dex.id);
    });

    test("rolodex goto addresses ring positions and wraps", () => {
        const {dex, steps} = makeRolodex(["a", "b", "c"]);
        expect(thrownBy(() => dex.goto(1)).index).toBe(1);
        expect(thrownBy(() => dex.goto(5)).index).toBe(2);
        dex.rotateIntoFocus(steps["c"]);
        expect(thrownBy(() => dex.goto(1)).index).toBe(1);
    });

    test("next() advances one ring position and wraps at the end", () => {
        const {dex, steps} = makeRolodex(["a", "b", "c"]);
        expect(thrownBy(() => steps["a"].next()).index).toBe(1);
        expect(thrownBy(() => steps["c"].next()).index).toBe(0);
        dex.rotateIntoFocus(steps["b"]);
        expect(thrownBy(() => steps["a"].next()).index).toBe(0);
    });

    test("next() on a one-entry rolodex does nothing", () => {
        const {steps} = makeRolodex(["only"]);
        expect(() => steps["only"].next()).not.toThrow();
    });
});

describe("Rolodex built picker", () => {

    test("an empty rolodex builds the end-of-content activity, not a picker", async () => {
        const activity = stubActivity();
        const dex = new Rolodex(activity as any);
        const built = (dex as any).build({});
        expect(built).not.toBeInstanceOf(PickVisitActivity);
        await (built as any).run();
        expect(hoisted.sounds).toEqual([Sound.EndContent]);
    });

    test("sayGroup announces the entry sitting at the given ring index", async () => {
        const {dex, activity, steps} = makeRolodex(["a", "b", "c"]);
        dex.rotateIntoFocus(steps["b"]);
        const {items, config} = build(dex);
        await config.sayGroup!(items[1], 1);
        await config.sayGroup!(items[2], 2);
        expect(spoken(activity)).toEqual(["c", "a"]);
    });

    test("sayGroup speaks a plain-string name with the rolodex actor", async () => {
        const activity = stubActivity();
        const dex = new Rolodex(activity as any);
        dex.setActor(Actor.Informational);
        dex.add("plain name");
        const {items, config} = build(dex);
        await config.sayGroup!(items[0], 0);
        expect(activity.transcript).toEqual([{kind: "say", text: "plain name", actor: Actor.Informational}]);
    });

    test("sayGroup plays the expand hint an expanded entry carries", async () => {
        const activity = stubActivity();
        const dex = new Rolodex(activity as any);
        dex.add("expandable", async () => 1).expand(async () => 2);
        const {items, config} = build(dex);
        await config.sayGroup!(items[0], 0);
        expect(activity.transcript).toContainEqual({kind: "sound", sound: Sound.ExpandHint});
        expect(items[0].expandedActivity).toBeTruthy();
        expect(items[0].expandedParameters![0]).toBe(dex.id);
    });

    test("sayGroup skips the utterance when a name function yields nothing", async () => {
        const activity = stubActivity();
        const dex = new Rolodex(activity as any);
        dex.add(async () => null as any);
        dex.add(async () => undefined as any);
        dex.add(async () => "spoken");
        const {items, config} = build(dex);
        await config.sayGroup!(items[0], 0);
        await config.sayGroup!(items[1], 1);
        await config.sayGroup!(items[2], 2);
        expect(spoken(activity)).toEqual(["spoken"]);
    });

    test("isItemHidden resolves each entry's own condition after rotation", async () => {
        const {dex, activity, steps} = makeRolodex(["a", "b", "c"]);
        steps["a"].showWhen(async function () {
            return this !== activity as any;
        });
        steps["c"].showWhen(async () => false);
        dex.rotateIntoFocus(steps["b"]);
        const {items, config} = build(dex);
        expect(await config.isItemHidden!(items[0])).toBe(false);
        expect(await config.isItemHidden!(items[1])).toBe(true);
        expect(await config.isItemHidden!(items[2])).toBe(true);
    });

    test("paginateItems numbers the focused entry 1", async () => {
        const {dex, activity, steps} = makeRolodex(["a", "b", "c"]);
        dex.rotateIntoFocus(steps["b"]);
        const {items, config} = build(dex, {paginateItems: true});
        expect((config as any).infoPrompt(items[0], 0)).toBe("1");
        expect((config as any).infoPrompt(items[2], 2)).toBe("3");
        await config.sayGroup!(items[0], 0);
        expect(spoken(activity)).toEqual(["b"]);
    });

    test("the built config carries the rolodex break key, title, and a harmless move notification", () => {
        const {dex} = makeRolodex(["a"]);
        dex.setTitle("Menu", Actor.Informational);
        const {config} = build(dex);
        expect(config.breakKey).toBe(dex.id);
        expect(config.title).toEqual({title: "Menu", actor: Actor.Informational});
        expect(() => (config as any).notifyMove?.(0, null)).not.toThrow();
    });
});
