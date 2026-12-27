import {afterEach, beforeEach, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const none = () => undefined;
    const engine = {
        lastSequence: 0,
        returning: [] as any[],
        deliver: none as (ui: any) => void,
        say: none as (text: any) => any,
        press: (char: string) => ({
            kind: "keyPress", char, keyKind: 0, shift: false, isInterrupt: false, sequence: ++engine.lastSequence, origin: Date.now()
        })
    };
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => null, setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {telemetry: {error: none}},
        settings: {getVoxmateSettings: async () => ({})},
        events: {subscribe: () => none},
        input: {
            subscribe: (handler: (ui: any) => void) => {
                engine.deliver = handler;
                return none;
            },
            rejectKey: (char: string) => {
                const returning = engine.press(char);
                engine.returning.push(returning);
                return returning.sequence;
            },
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {sound: none, haptic: none, say: (text: any) => engine.say(text)},
        task: {hold: () => none}
    };
    return engine;
});

import {Gesture, type UserInput} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity, Orchestrator} from "./orc";
import {flushMicrotasks} from "./testHelpers";

let typed = "";
let interruptWith: (ui: any) => void = () => undefined;
let cutShort: (ui: any) => void = () => undefined;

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

async function bringBack() {
    hoisted.returning.splice(0).forEach(ui => hoisted.deliver(ui));
    await settle();
}

async function open(activity: new () => Activity<void>) {
    void new TopActivityOrchestrator().start(activity).catch(() => undefined);
    await settle();
}

beforeEach(() => {
    typed = "";
    hoisted.returning.length = 0;
    hoisted.say = () => {
        const playing = new ControllablePromise<any>();
        interruptWith = ui => {
            playing.resolve({interrupted: true, interruptionInput: {...ui, isInterrupt: true}});
            hoisted.deliver({...ui, isInterrupt: true});
        };
        cutShort = ui => playing.resolve({interrupted: true, interruptionInput: {...ui, isInterrupt: true}});
        return Object.assign(playing, {cancel: () => undefined});
    };
});

afterEach(async () => {
    while (Orchestrator.global) {
        Orchestrator.global.getTopActivity()?.end();
        await settle();
    }
});

for (const field of [FieldWithHint, FieldAfterRemark]) {

    test(`letters typed over a sentence stay in order, however late the first one returns (${field.name})`, async () => {
        await open(field);
        const [e, l, secondL, o] = [..."ello"].map(hoisted.press);

        hoisted.deliver(l);
        interruptWith(e);
        await settle();
        hoisted.deliver(secondL);
        hoisted.deliver(o);
        await settle();
        expect(typed).toBe("");

        await bringBack();
        expect(typed).toBe("ello");
    });
}

test("a letter that waits goes before the one that interrupts the next sentence", async () => {
    await open(FieldThatSpeaksFirst);
    interruptWith(hoisted.press("a"));
    await settle();
    await bringBack();

    interruptWith(hoisted.press("b"));
    await settle();
    expect(typed).toBe("ab");
});

test("a letter that interrupts a sentence does not overtake those still on their way", async () => {
    await open(FieldWithHint);
    const [a, b, c] = [..."abc"].map(hoisted.press);
    cutShort(c);
    await settle();
    await bringBack();
    for (const ui of [a, b, {...c, isInterrupt: true}]) {
        hoisted.deliver(ui);
        await settle();
    }
    await bringBack();
    expect(typed).toBe("abc");
});

test.each([["soon", 0], ["late", 1_000]])("a swipe that interrupts a sentence does not overtake a letter that arrives %s", async (_, delayMs) => {
    vi.useFakeTimers();
    const heard: string[] = [];
    const hear = (ui: any) => ui && heard.push(ui.kind === "keyPress" ? ui.char : "swipe");
    await open(class extends Activity<void> {
        protected override async run(): Promise<void> {
            hear(await this.sayInfo("Field"));
            while (this.isActive)
                hear(await this.get());
        }
    });
    const letter = hoisted.press("a");
    const swipe = {...hoisted.press(""), kind: "gesture", gesture: Gesture.Down};
    cutShort(swipe);
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(heard).toEqual([]);

    hoisted.deliver(letter);
    hoisted.deliver({...swipe, isInterrupt: true});
    await settle();
    expect(heard).toEqual(["a", "swipe"]);
    vi.useRealTimers();
});

test("what was typed before another voxlet opened never lands in the next field", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    await open(FieldWithHint);
    const [a, b] = [..."ab"].map(hoisted.press);
    interruptWith(a);
    await settle();

    vi.setSystemTime(20_000);
    Orchestrator.global!.forgetInputFromBefore();
    hoisted.deliver(b);
    await bringBack();
    hoisted.deliver(hoisted.press("c"));
    await settle();
    expect(typed).toBe("c");

    vi.setSystemTime(5_000);
    hoisted.deliver(hoisted.press("d"));
    await settle();
    expect(typed).toBe("cd");
    vi.useRealTimers();
});

test("what was typed after another voxlet had closed is kept, however late that is known", async () => {
    const [before, after, later] = [..."abc"].map(hoisted.press);
    const isInFrontAgain = new ControllablePromise<void>();
    await open(class extends Field {
        protected override async run(): Promise<void> {
            await this.race(isInFrontAgain);
            this.orchestrator.forgetInputFromBefore(after.sequence);
            await super.run();
        }
    });
    hoisted.deliver(before);
    hoisted.deliver(after);
    await settle();
    isInFrontAgain.resolve();
    hoisted.deliver(later);
    await settle();

    expect(typed).toBe("bc");
});

for (const [closesWith, reported] of [["a swipe", true], ["a letter", false]] as const) {
    test(`a voxlet that closes with ${closesWith} ${reported ? "tells" : "doesn't tell"} which input was its last`, async () => {
        const stop = vi.fn();
        const input = (globalThis as any).voxmate.input;
        const subscribe = input.subscribe;
        input.subscribe = (handler: (ui: any) => void) => (subscribe(handler), stop);
        await open(class extends Activity<void> {
            protected override async run(): Promise<void> {
                await this.get();
            }
        });
        input.subscribe = subscribe;
        const last = {...hoisted.press("a"), ...(reported ? {kind: "gesture", gesture: 99} : {})};
        hoisted.deliver(last);
        hoisted.deliver(hoisted.press("b"));
        await settle();
        expect(stop.mock.calls).toEqual([[reported ? last.sequence : undefined]]);
    });
}

test("somebody who is already typing gets no hint", async () => {
    const said = vi.fn(hoisted.say);
    hoisted.say = said;
    const letters = [..."ab"].map(hoisted.press);
    await open(class extends Activity<void> {
        protected override async run(): Promise<void> {
            const field = new FieldWithHint();
            letters.forEach(ui => field.input(ui));
            await this.exec(field);
        }
    });

    expect(said).not.toHaveBeenCalled();
    expect(typed).toBe("ab");
});

test("somebody who has already sent a field gets no hint, and the tap counts", async () => {
    const said = vi.fn(hoisted.say);
    hoisted.say = said;
    let taken: unknown;
    const tap = {kind: "gesture", gesture: Gesture.DoubleTap, source: 0, isInterrupt: false, sequence: ++hoisted.lastSequence, origin: Date.now()};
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
            field.input(tap as UserInput);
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

    hoisted.deliver({...hoisted.press(""), kind: "gesture", gesture: Gesture.DoubleTap});
    await vi.advanceTimersByTimeAsync(10_000);
    endLine();
    await settle();
    expect(said).toEqual(["Type something"]);
    expect(taken).toMatchObject({gesture: Gesture.DoubleTap});
    vi.useRealTimers();
});

test("the next letter brings back one that the engine never returned", async () => {
    await open(FieldWithHint);
    interruptWith(hoisted.press("a"));
    await settle();

    hoisted.deliver(hoisted.press("b"));
    await settle();
    expect(typed).toBe("ab");
});
