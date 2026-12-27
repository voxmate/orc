import {afterEach, beforeEach, expect, test, vi} from "vitest";

const phone = await vi.hoisted(async () => {
    const {FakeKeys} = await import("./fakeKeys");
    const none = () => undefined;
    const phone = {keys: new FakeKeys(), spoken: [] as string[], ticks: 0};
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => "9", setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {telemetry: {error: none}},
        settings: {getVoxmateSettings: async () => ({enableHapticFeedbackOnMenuOptions: false})},
        events: {subscribe: () => none},
        input: {
            ...phone.keys.calls,
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {
            sound: none,
            haptic: () => {
                phone.ticks++;
            },
            say: (text: any) => {
                phone.spoken.push(typeof text === "string" ? text : text.text);
                return Object.assign(Promise.resolve({interrupted: false}), {cancel: none});
            }
        },
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return phone;
});

import {Gesture, type UserInput} from "@voxmate/voxmate";
import {Activity, Orchestrator} from "./orc";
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

let heard: string[] = [];

const nameOf = (ui: UserInput) => ui.kind === "keyPress" ? ui.char : ui.kind === "gesture" ? Gesture[ui.gesture] : ui.kind;
const letter = (char: string) => ({kind: "keyPress", char, keyKind: 0, shift: false});
const swipe = (gesture: Gesture) => ({kind: "gesture", gesture, source: 0});

class Question extends Activity<void> {
    protected override async run(): Promise<void> {
        await this.sayInfo("Delete everything?");
        while (this.isActive)
            heard.push(nameOf(await this.get()));
    }
}

class Menu extends RollActivity<void> {
    protected override async run(): Promise<void> {
        const menu = this.roll();
        for (const name of ["First", "Second", "Third"])
            menu.add(name, async () => void heard.push(name));
        await menu.run();
    }
}

class Field extends Activity<void> {
    constructor() {
        super({takesText: true});
    }

    protected override async run(): Promise<void> {
        while (this.isActive)
            heard.push(nameOf(await this.get()));
    }
}

class LoadsAndOpensAField extends Activity<void> {
    protected override async run(): Promise<void> {
        await this.delay(1_000);
        await this.exec(new Field());
    }
}

async function openAfter(screen: new () => Activity<void>, ...typed: object[]) {
    for (const fields of typed)
        phone.keys.add(phone.keys.make(fields));
    void new TopActivityOrchestrator().start(screen).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
}

async function make(fields: object) {
    phone.keys.press(fields);
    await vi.advanceTimersByTimeAsync(100);
}

beforeEach(() => {
    vi.useFakeTimers();
    heard = [];
    phone.spoken.length = 0;
    phone.ticks = 0;
});

afterEach(async () => {
    while (Orchestrator.global) {
        Orchestrator.global.getTopActivity()?.end();
        await vi.advanceTimersByTimeAsync(100);
    }
    phone.keys.reset();
    vi.useRealTimers();
});

for (const gesture of [Gesture.Right, Gesture.DoubleRight, Gesture.DoubleTap]) {

    test(`letters and a ${Gesture[gesture]} typed ahead are never an answer to a question, and one after it is`, async () => {
        await openAfter(Question, letter("a"), letter("b"), swipe(gesture));
        expect([heard, phone.ticks]).toEqual([[], 1]);

        await make(swipe(gesture));
        expect(heard).toEqual([Gesture[gesture]]);
    });

    test(`letters and a ${Gesture[gesture]} typed ahead choose nothing in a menu`, async () => {
        await openAfter(Menu, letter("a"), swipe(gesture));
        expect([heard, phone.ticks]).toEqual([[], 1]);
        expect(phone.spoken).toContain("First");
    });
}

test("letters go with the tap that sends them into a screen that takes text, also if it opens later", async () => {
    await openAfter(LoadsAndOpensAField, letter("a"), letter("b"), swipe(Gesture.DoubleTap));
    expect([heard, phone.ticks]).toEqual([["a", "b", "DoubleTap"], 0]);
});

test("a swipe right without letters before it is no answer to a question that was not read yet", async () => {
    await openAfter(Question, swipe(Gesture.Right));
    expect(heard).toEqual([]);
});

test("letters that waited a long time do not get into a field that opens by itself", async () => {
    class OpensMuchLater extends Activity<void> {
        protected override async run(): Promise<void> {
            await this.delay(11_000);
            await this.exec(new Field());
        }
    }

    await openAfter(OpensMuchLater, letter("a"));
    await vi.advanceTimersByTimeAsync(10_000);
    await make(letter("b"));
    expect(heard).toEqual(["b"]);
});

test("a key that comes while a screen waits for one counts, however old it is by the voxlet's clock", async () => {
    await openAfter(Question);
    phone.keys.give(phone.keys.make({...swipe(Gesture.Right), origin: Date.now() - 60_000}));
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toEqual(["Right"]);
});

test("of two quick swipes that come together, a menu uses both", async () => {
    await openAfter(Menu);
    phone.keys.add(phone.keys.make(swipe(Gesture.Down)));
    await make(swipe(Gesture.Down));
    expect(phone.spoken.slice(-1)).toEqual(["Third"]);
});
