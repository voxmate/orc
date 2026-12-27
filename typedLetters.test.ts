import {afterEach, beforeEach, expect, test, vi} from "vitest";

const hoisted = await vi.hoisted(async () => {
    const {FakeKeys} = await import("./fakeKeys");
    const none = () => undefined;
    const keys = new FakeKeys();
    const engine = {
        keys,
        deliver: (ui: any) => void keys.give(ui),
        say: none as (text: any) => any,
        press: (char: string) => keys.make({kind: "keyPress", char, keyKind: 0, shift: false}),
        swipe: (gesture: number) => keys.make({kind: "gesture", gesture, source: 0})
    };
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => null, setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {telemetry: {error: none}},
        settings: {getVoxmateSettings: async () => ({})},
        events: {subscribe: () => none},
        input: {
            ...keys.calls,
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {sound: none, haptic: none, say: (text: any) => engine.say(text)},
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return engine;
});

import {Gesture} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity, Orchestrator} from "./orc";
import {flushMicrotasks} from "./testHelpers";

let typed = "";
let interruptWith: (ui: any) => void = () => undefined;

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

class Field extends Activity<void> {
    protected override async run(): Promise<void> {
        while (this.isActive) {
            const ui = await this.get();
            if (ui.kind === "keyPress")
                typed += ui.char;
        }
    }
}

class FieldWithHint extends Field {
    override async hint() {
        return "Type something";
    }
}

class FieldThatSpeaksFirst extends FieldWithHint {
    protected override async run(): Promise<void> {
        const ui = await this.sayInfo("Field");
        if (ui?.kind === "keyPress")
            typed += ui.char;
        await super.run();
    }
}

class FieldAfterRemark extends Field {
    protected override async run(): Promise<void> {
        await this.exec(new class extends Activity<void> {
            protected override async run(): Promise<void> {
                await this.sayInfo("Copied", {forwardInterrupt: true});
            }
        });
        await super.run();
    }
}

async function settle() {
    for (let i = 0; i < 10; ++i)
        await flushMicrotasks();
}

async function open(activity: new () => Activity<void>) {
    void new TopActivityOrchestrator().start(activity).catch(() => undefined);
    await settle();
}

beforeEach(() => {
    typed = "";
    hoisted.say = () => {
        const playing = new ControllablePromise<any>();
        interruptWith = ui => {
            hoisted.keys.add(ui);
            playing.resolve({interrupted: true, interruptionInput: ui});
            hoisted.keys.tell();
        };
        return Object.assign(playing, {cancel: () => undefined});
    };
});

afterEach(async () => {
    while (Orchestrator.global) {
        Orchestrator.global.getTopActivity()?.end();
        await settle();
    }
    hoisted.keys.reset();
});

for (const field of [FieldWithHint, FieldAfterRemark]) {

    test(`letters typed over a sentence stay in order (${field.name})`, async () => {
        await open(field);
        const [e, l, secondL, o] = [..."ello"].map(hoisted.press);

        interruptWith(e);
        hoisted.deliver(l);
        await settle();
        hoisted.deliver(secondL);
        hoisted.deliver(o);
        await settle();
        expect(typed).toBe("ello");
    });
}

test("a letter that waits goes before the one that interrupts the next sentence", async () => {
    await open(FieldThatSpeaksFirst);
    interruptWith(hoisted.press("a"));
    await settle();

    interruptWith(hoisted.press("b"));
    await settle();
    expect(typed).toBe("ab");
});

test("a letter that interrupts a sentence does not overtake those that wait", async () => {
    await open(FieldWithHint);
    const [a, b, c] = [..."abc"].map(hoisted.press);
    hoisted.deliver(a);
    hoisted.deliver(b);
    interruptWith(c);
    await settle();
    expect(typed).toBe("abc");
});

test("a swipe that interrupts a sentence does not overtake a letter that waits", async () => {
    hoisted.deliver(hoisted.press("a"));
    const heard: string[] = [];
    const hear = (ui: any) => ui && heard.push(ui.kind === "keyPress" ? ui.char : "swipe");
    await open(class extends Activity<void> {
        protected override async run(): Promise<void> {
            hear(await this.sayInfo("Field"));
            while (this.isActive)
                hear(await this.get());
        }
    });
    expect(heard).toEqual([]);

    interruptWith(hoisted.swipe(Gesture.Down));
    await settle();
    expect(heard).toEqual(["a", "swipe"]);
});

for (const [closesWith, make] of [["a swipe", () => hoisted.swipe(Gesture.Down)], ["a letter", () => hoisted.press("a")]] as const)
    test(`a voxlet that closes with ${closesWith} leaves everything after it unread`, async () => {
        await open(class extends Activity<void> {
            protected override async run(): Promise<void> {
                await this.get();
            }
        });
        hoisted.deliver(make());
        const next = hoisted.press("b");
        hoisted.deliver(next);
        await settle();
        expect(hoisted.keys.unread).toEqual([next]);
    });

test("somebody who is already typing gets no hint", async () => {
    const said = vi.fn(hoisted.say);
    hoisted.say = said;
    const letters = [..."ab"].map(hoisted.press);
    await open(class extends Activity<void> {
        protected override async run(): Promise<void> {
            letters.forEach(hoisted.deliver);
            await this.exec(new FieldWithHint());
        }
    });

    expect(said).not.toHaveBeenCalled();
    expect(typed).toBe("ab");
});

test("somebody who has already sent a field gets no hint, and the tap counts", async () => {
    const said = vi.fn(hoisted.say);
    hoisted.say = said;
    let taken: unknown;
    const tap = hoisted.swipe(Gesture.DoubleTap);
    await open(class extends Activity<void> {
        protected override async run(): Promise<void> {
            const field = new class extends Activity<void> {
                constructor() {
                    super({takesText: true});
                }

                override async hint() {
                    return "Type something";
                }

                protected override async run(): Promise<void> {
                    taken = await this.get();
                }
            };
            hoisted.deliver(tap);
            await this.exec(field);
        }
    });

    expect(said).not.toHaveBeenCalled();
    expect(taken).toMatchObject({gesture: Gesture.DoubleTap});
});

test("a tap that arrives while the hint is read counts, and the rest of the hint is left out", async () => {
    vi.useFakeTimers();
    const said: string[] = [];
    let endLine = () => undefined as void;
    hoisted.say = text => {
        said.push(typeof text === "string" ? text : text.text);
        const playing = new ControllablePromise<any>();
        endLine = () => playing.resolve({interrupted: false});
        return Object.assign(playing, {cancel: () => undefined});
    };
    let taken: unknown;
    await open(class extends Activity<void> {
        constructor() {
            super({takesText: true});
        }

        override async hint() {
            return ["Type something", "Tap to send it"];
        }

        protected override async run(): Promise<void> {
            taken = await this.get();
        }
    });
    expect(said).toEqual(["Type something"]);

    hoisted.deliver(hoisted.swipe(Gesture.DoubleTap));
    await vi.advanceTimersByTimeAsync(10_000);
    endLine();
    await settle();
    expect(said).toEqual(["Type something"]);
    expect(taken).toMatchObject({gesture: Gesture.DoubleTap});
    vi.useRealTimers();
});

test("a letter typed over the hint goes before the next one", async () => {
    await open(FieldWithHint);
    interruptWith(hoisted.press("a"));
    await settle();

    hoisted.deliver(hoisted.press("b"));
    await settle();
    expect(typed).toBe("ab");
});
