import {afterEach, beforeEach, expect, test, vi} from "vitest";

const phone = await vi.hoisted(async () => {
    const {FakeKeys} = await import("./fakeKeys");
    const none = () => undefined;
    const phone = {keys: new FakeKeys(), spoken: [] as string[], ticks: 0, isSlow: false};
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
                if (!phone.isSlow) return Object.assign(Promise.resolve({interrupted: false}), {cancel: none});
                let cancel = none as () => void;
                const line = new Promise((_, reject) => cancel = () => reject("cancelled"));
                return Object.assign(line, {cancel});
            }
        },
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return phone;
});

import {Gesture, type UserInput, VoiceInputMode} from "@voxmate/voxmate";
import {Activity, Orchestrator} from "./orc";
import {RollActivity} from "./RollActivity";
import {Rolodex} from "./rolodex";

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
    phone.isSlow = false;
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

class Board extends Activity<void> {
    protected override async run(): Promise<void> {
        const board = new Rolodex(this);
        for (const name of ["First", "Second", "Third"])
            board.add(name, async () => void heard.push(name));
        await board.runBlockingLeft();
        heard.push("left the board");
    }
}

class IsBusyAndThenWaits extends Activity<void> {
    protected override async run(): Promise<void> {
        await this.delay(4_000);
        heard.push(nameOf(await this.get()));
    }
}

test("a poke that came while a voxlet was busy for longer than a moment is no key for it", async () => {
    await openAfter(IsBusyAndThenWaits);
    await make(swipe(Gesture.Poke));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heard).toEqual([]);

    await make(swipe(Gesture.Down));
    expect(heard).toEqual(["Down"]);
});

test("two swipes to the left in a row leave a board, also if another voxlet got a key in between", async () => {
    await openAfter(Board);
    await make(swipe(Gesture.Left));
    expect(heard).toEqual([]);

    phone.keys.make(letter("a"));
    await make(swipe(Gesture.Left));
    expect(heard).toEqual(["left the board"]);
});

test("a swipe to the left leaves no board if something else was done since the last one", async () => {
    await openAfter(Board);
    for (const gesture of [Gesture.Left, Gesture.Down, Gesture.Left])
        await make(swipe(gesture));
    expect(heard).toEqual([]);

    await make(swipe(Gesture.Left));
    expect(heard).toEqual(["left the board"]);
});

test("of two quick swipes that come together, a menu uses both", async () => {
    await openAfter(Menu);
    phone.keys.add(phone.keys.make(swipe(Gesture.Down)));
    await make(swipe(Gesture.Down));
    expect(phone.spoken.slice(-1)).toEqual(["Third"]);
});

test("a key that comes in the moment in which a line begins cuts it short, although the phone hasn't noticed", async () => {
    phone.isSlow = true;
    await openAfter(class extends Activity<void> {
        protected override async run(): Promise<void> {
            heard.push(nameOf((await this.sayInfo("A long line"))!));
        }
    });
    expect(heard).toEqual([]);

    await make(swipe(Gesture.Down));
    expect(heard).toEqual(["Down"]);
});

test("a swipe that a line hands on is used by the next line, also when the phone tells of it again in between", async () => {
    phone.isSlow = true;
    await openAfter(class extends Activity<void> {
        protected override async run(): Promise<void> {
            await this.sayInfo("There are no more", {forwardInterrupt: true});
            await this.delay(500);
            heard.push(nameOf((await this.sayInfo("The oldest one"))!));
        }
    });

    await make(swipe(Gesture.Down));
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(600);
    expect(phone.spoken).toEqual(["There are no more", "The oldest one"]);
    expect(heard).toEqual(["Down"]);
});

test("a menu whose row has just been loaded gets the next swipe", async () => {
    phone.isSlow = true;
    void new TopActivityOrchestrator().start(class extends RollActivity<void> {
        protected override async run(): Promise<void> {
            const menu = this.roll();
            menu.add(async () => {
                await this.freeze(new Promise<void>(resolve => setTimeout(resolve, 50)));
                await this.sayInfo("Loaded row");
            });
            menu.add("Second");
            await menu.run();
        }
    }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(100);
    expect(phone.spoken).toEqual(["Loaded row"]);

    await make(swipe(Gesture.Down));
    expect(phone.spoken).toEqual(["Loaded row", "Second"]);
    expect(phone.keys.unread).toEqual([]);
});

test("a swipe that nobody uses in time doesn't cut a later line short", async () => {
    phone.isSlow = true;
    await openAfter(class extends Activity<void> {
        protected override async run(): Promise<void> {
            await this.sayInfo("There are no more", {forwardInterrupt: true});
            await this.delay(5_000);
            heard.push(nameOf((await this.sayInfo("The oldest one"))!));
        }
    });

    await make(swipe(Gesture.Down));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(phone.spoken).toEqual(["There are no more", "The oldest one"]);
    expect(heard).toEqual([]);
});

test("what was typed before a screen opened doesn't cut its first line short, and waits for the next screen", async () => {
    phone.isSlow = true;
    await openAfter(class extends Activity<void> {
        protected override async run(): Promise<void> {
            await this.sayInfo("Welcome");
            heard.push("cut");
        }
    }, letter("a"));
    expect(heard).toEqual([]);
    expect(phone.keys.unread.map(nameOf)).toEqual(["a"]);
});

test("a command that comes right behind a swipe is for the screen that the swipe opens", async () => {
    class Room extends Activity<void> {
        constructor() {
            super({voiceInputMode: VoiceInputMode.CommandInput});
        }

        protected override async init() {
            await this.delay(500);
        }

        override async onVoiceCommand(transcript: string) {
            heard.push(`the room heard ${transcript}`);
        }

        protected override async run(): Promise<void> {
            await this.get();
        }
    }

    await openAfter(class extends Activity<void> {
        constructor() {
            super({voiceInputMode: VoiceInputMode.CommandInput});
        }

        override async onVoiceCommand(transcript: string) {
            heard.push(`the list heard ${transcript}`);
        }

        protected override async run(): Promise<void> {
            await this.get();
            await this.exec(new Room());
        }
    });
    phone.keys.add(phone.keys.make(swipe(Gesture.Right)));
    await make({kind: "command", transcript: "hello"});
    expect(heard).toEqual(["the room heard hello"]);
});

test("a key that a line hands on counts, however old it is by the voxlet's clock", async () => {
    phone.isSlow = true;
    await openAfter(class extends Activity<void> {
        protected override async run(): Promise<void> {
            await this.sayInfo("No more messages", {forwardInterrupt: true});
            phone.isSlow = false;
            heard.push(nameOf(this.takeWaitingMove()!));
        }
    });
    phone.keys.give(phone.keys.make({...swipe(Gesture.Down), origin: Date.now() - 60_000}));
    await vi.advanceTimersByTimeAsync(100);
    expect(heard).toEqual(["Down"]);
});

test("the sign that a voxlet has closed takes no swipe away and stands before no letter", async () => {
    class Form extends Activity<void> {
        constructor() {
            super({takesText: true});
        }

        protected override async run(): Promise<void> {
            await this.delay(3_000);
            for (let ui = this.takeWaitingInput(); ui; ui = this.takeWaitingInput())
                heard.push(nameOf(ui));
        }
    }

    await openAfter(Menu);
    phone.keys.give(phone.keys.make(swipe(Gesture.Down)));
    phone.keys.give(phone.keys.make(swipe(Gesture.Poke)));
    await vi.advanceTimersByTimeAsync(100);
    expect(phone.spoken).toContain("Second");
    Orchestrator.global!.getTopActivity()!.end();
    await vi.advanceTimersByTimeAsync(100);

    await openAfter(Form, swipe(Gesture.Down), swipe(Gesture.Poke), letter("a"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(heard).toEqual(["Down", "a"]);
});
