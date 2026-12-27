import {afterEach, beforeEach, expect, test, vi} from "vitest";

const hoisted = await vi.hoisted(async () => {
    const {FakeKeys} = await import("./fakeKeys");
    const none = () => undefined;
    const keys = new FakeKeys();
    const engine = {
        keys,
        playing: null as any,
        spoken: [] as string[],
        lengthOfALine: 0,
        closeField: none as (handedOver: any[]) => void,
        swipe: (gesture: number) => keys.make({kind: "gesture", gesture, source: 0}),
        deliver: (ui: any) => {
            keys.add(ui);
            const playing = engine.playing;
            engine.playing = null;
            playing?.resolve({interrupted: true, interruptionInput: ui});
            keys.tell();
        }
    };
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => null, setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {
            telemetry: {error: none},
            goto: () => {
                keys.leave();
                keys.goOnInAnother();
                let finish: any;
                const closing: any = new Promise(resolve => finish = resolve);
                engine.closeField = handedOver => {
                    keys.comeBack(handedOver);
                    finish({timeTaken: 1, code: 0, data: "bob"});
                };
                closing.cancel = none;
                return closing;
            }
        },
        settings: {getVoxmateSettings: async () => ({enableHapticFeedbackOnMenuOptions: false})},
        events: {subscribe: () => none},
        input: {
            ...keys.calls,
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {
            sound: none, haptic: none, say: (text: any) => {
                engine.spoken.push(typeof text === "string" ? text : text.text);
                let finish: any;
                const promise: any = new Promise(resolve => finish = resolve);
                const playing = {resolve: finish};
                engine.playing = playing;
                setTimeout(() => {
                    if (engine.playing !== playing) return;
                    engine.playing = null;
                    finish({interrupted: false});
                }, engine.lengthOfALine);
                promise.cancel = none;
                return promise;
            }
        },
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return engine;
});

import {Gesture} from "@voxmate/voxmate";
import {Orchestrator} from "./orc";
import {RollActivity} from "./RollActivity";

class TopActivityOrchestrator extends Orchestrator {
    private turn: any;

    override getContext(): any {
        return {activity: this.getTopActivity(), turn: this.turn};
    }

    override async wrap(context: any, fn: () => any): Promise<any> {
        const previous = this.turn;
        this.turn = context.turn;
        try {
            return await fn();
        } finally {
            this.turn = previous;
        }
    }
}

let fetchTheSecret: () => Promise<string>;

class Cards extends RollActivity<void> {
    protected override async run(): Promise<void> {
        await this.sayInfo("Your turn", {forwardInterrupt: true});
        const menu = this.roll();
        menu.add("First").reveals(fetchTheSecret);
        for (const name of ["Second", "Third", "Fourth", "Fifth"]) menu.add(name);
        await menu.run();
    }
}

class Fields extends RollActivity<void> {
    protected override async run(): Promise<void> {
        const menu = this.roll();
        for (const name of ["First", "Second", "Third", "Fourth"])
            menu.add(name, async () => void await this.editField());
        await menu.run({throwRejectedInput: true});
    }
}

async function open(activity: new () => RollActivity<void> = Cards) {
    void new TopActivityOrchestrator().start(activity).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
}

async function swipe(gesture: Gesture) {
    hoisted.spoken.length = 0;
    hoisted.deliver(hoisted.swipe(gesture));
    await vi.advanceTimersByTimeAsync(300);
    return hoisted.spoken;
}

beforeEach(() => {
    vi.useFakeTimers();
    hoisted.spoken.length = 0;
    hoisted.lengthOfALine = 2_000;
    fetchTheSecret = async () => "aB3";
});

afterEach(async () => {
    while (Orchestrator.global) {
        Orchestrator.global.getTopActivity()?.end();
        await vi.advanceTimersByTimeAsync(100);
    }
    hoisted.keys.reset();
    vi.useRealTimers();
});

test.each([
    ["down", Gesture.Down, "Second"],
    ["up", Gesture.Up, "Fifth"],
    ["two down", Gesture.DoubleDown, "Third"],
    ["right", Gesture.Right, "aB3"],
    ["double tap", Gesture.DoubleTap, "aB3"]
])("a swipe during a reading counts at once, and the name isn't repeated: %s", async (_, gesture, next) => {
    await open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await swipe(Gesture.Right)).toEqual(["aB3"]);
    expect(await swipe(gesture)).toEqual([next]);
});

test("a swipe right over the line before a menu never chooses a row that wasn't read out", async () => {
    hoisted.lengthOfALine = 800;
    await open();
    expect(await swipe(Gesture.Right)).toEqual(["First"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hoisted.spoken).not.toContain("aB3");
});

test("a swipe down over the line before a menu starts it one row on", async () => {
    await open();
    expect(await swipe(Gesture.Down)).toEqual(["Second"]);
});

test("a swipe down while a secret is being fetched goes on at once, and nothing is read", async () => {
    fetchTheSecret = () => new Promise(resolve => setTimeout(() => resolve("aB3"), 4_000));
    await open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await swipe(Gesture.Right)).toEqual([]);
    expect(await swipe(Gesture.Down)).toEqual(["Second"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hoisted.spoken).toEqual(["Second"]);
});

test("swipes made while a field closed all count, and the place before them isn't read again", async () => {
    await open(Fields);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await swipe(Gesture.Right)).toEqual([]);

    const madeMeanwhile = [Gesture.Down, Gesture.Down].map(hoisted.swipe);
    await vi.advanceTimersByTimeAsync(10_000);
    hoisted.closeField(madeMeanwhile);
    await vi.advanceTimersByTimeAsync(300);

    expect(hoisted.spoken).toEqual(["Third"]);
});

class SaysNothing extends RollActivity<void> {
    protected override async run(): Promise<void> {
        await this.sayInfo("Opening");
        await this.goto("somewhere");
        while (this.isActive) {
            const ui = await this.get();
            await this.sayInfo(ui.kind === "gesture" && ui.gesture === Gesture.Poke ? "Here" : "Something else");
        }
    }
}

async function closeWithASign(arrivesAfterMs: number) {
    const sign = hoisted.swipe(Gesture.Poke);
    hoisted.spoken.length = 0;
    hoisted.closeField([]);
    await vi.advanceTimersByTimeAsync(arrivesAfterMs);
    hoisted.keys.give(sign);
    await vi.advanceTimersByTimeAsync(500);
    return [...hoisted.spoken];
}

test.each([0, 1, 50, 300])("a list reads itself once after a field, also if the sign arrives %i ms later", async arrivesAfterMs => {
    hoisted.lengthOfALine = 100;
    await open(Fields);
    await swipe(Gesture.Right);

    expect(await closeWithASign(arrivesAfterMs)).toEqual(["First"]);
});

test("a screen that says nothing by itself still gets the sign", async () => {
    hoisted.lengthOfALine = 100;
    await open(SaysNothing);

    expect(await closeWithASign(50)).toEqual(["Here"]);
});

test("a sign for something that it didn't open makes a list read itself again", async () => {
    hoisted.lengthOfALine = 100;
    await open(Fields);
    await swipe(Gesture.Right);
    await closeWithASign(50);
    hoisted.spoken.length = 0;
    hoisted.keys.give(hoisted.swipe(Gesture.Poke));
    await vi.advanceTimersByTimeAsync(500);

    expect(hoisted.spoken).toEqual(["First"]);
});
