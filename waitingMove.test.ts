import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = await vi.hoisted(async () => {
    const {FakeKeys} = await import("./fakeKeys");
    const keys = new FakeKeys();
    const device: { keys: typeof keys, say: (text: any) => any } = {
        keys,
        say: () => undefined
    };
    const none = () => undefined;
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => null, setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {telemetry: {error: none}},
        settings: {getVoxmateSettings: async () => ({enableHapticFeedbackOnMenuOptions: false})},
        events: {subscribe: () => none},
        input: {
            ...keys.calls,
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {sound: none, haptic: none, say: (text: any) => device.say(text)},
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return device;
});

import {Gesture, UserInput, UserInputSource} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {INPUT_REPLAY_TTL_MS} from "./InputChannel";
import {Orchestrator} from "./orc";
import {RollActivity} from "./RollActivity";
import {flushMicrotasks} from "./testHelpers";

const spoken: string[] = [];
let chosen: string[] = [];
let finishSpeaking: () => void = () => undefined;

class TopActivityOrchestrator extends Orchestrator {
    override getContext(): any {
        return {activity: this.getTopActivity()};
    }
}

class TitledMenu extends RollActivity<void> {
    protected override async run(): Promise<void> {
        await this.sayInfo("Title");
        const menu = this.roll();
        for (const name of ["First", "Second", "Third"])
            menu.add(name, async () => {
                chosen.push(name);
                menu.unwind();
            });
        await menu.run();
    }
}

function swipe(gesture: Gesture, origin: number = Date.now()): UserInput {
    return hoisted.keys.make({kind: "gesture", gesture, source: UserInputSource.Touch, origin});
}

async function settle() {
    for (let i = 0; i < 10; ++i)
        await flushMicrotasks();
}

async function openMenuWith(waiting: UserInput) {
    void new TopActivityOrchestrator().start(TitledMenu).catch(() => undefined);
    await settle();
    expect(spoken).toEqual(["Title"]);
    finishSpeaking();
    await flushMicrotasks(1);
    hoisted.keys.give(waiting);
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    spoken.length = 0;
    chosen = [];
    hoisted.say = (text: any) => {
        spoken.push(typeof text === "string" ? text : text.text);
        const playing = new ControllablePromise<any>();
        finishSpeaking = () => playing.resolve({interrupted: false});
        return Object.assign(playing, {cancel: () => undefined});
    };
});

afterEach(async () => {
    hoisted.keys.give(swipe(Gesture.DoubleLeft));
    await settle();
    hoisted.keys.give(swipe(Gesture.DoubleLeft));
    await settle();
    hoisted.keys.reset();
    vi.useRealTimers();
});

describe("a swipe that lands after a title ends and before its menu opens", () => {

    test("a down moves the menu instead of vanishing", async () => {
        await openMenuWith(swipe(Gesture.Down));

        expect(spoken).toEqual(["Title", "Second"]);
    });

    test("an up moves the menu the other way", async () => {
        await openMenuWith(swipe(Gesture.Up));

        expect(spoken).toEqual(["Title", "Third"]);
    });

    test("it moves the menu once", async () => {
        await openMenuWith(swipe(Gesture.Down));
        finishSpeaking();
        await settle();

        expect(spoken).toEqual(["Title", "Second"]);
    });

    test("a right never chooses an item that was not read out", async () => {
        await openMenuWith(swipe(Gesture.Right));
        finishSpeaking();
        await settle();

        expect(spoken).toEqual(["Title", "First"]);
        expect(chosen).toEqual([]);
    });

    test("a swipe older than the replay window is dropped", async () => {
        await openMenuWith(swipe(Gesture.Down, Date.now() - INPUT_REPLAY_TTL_MS));

        expect(spoken).toEqual(["Title", "First"]);
    });
});
