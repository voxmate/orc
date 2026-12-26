import {afterEach, beforeEach, expect, test, vi} from "vitest";

const phone = vi.hoisted(() => {
    const none = () => undefined;
    const phone = {
        sequence: 0,
        layers: [] as { id: string, plane: any, onEvent: (event: any) => void }[],
        heard: [] as string[],
        privately: [] as string[],
        sounds: [] as number[],
        deliver: none as (ui: any) => void,
        finishSay: null as null | ((result: any) => void),
        saysWait: false,

        get front() {
            return phone.layers[phone.layers.length - 1];
        },
        endSay() {
            phone.finishSay?.({interrupted: false});
            phone.finishSay = null;
        },
        input(ui: any) {
            const full = {isInterrupt: false, sequence: ++phone.sequence, origin: Date.now(), ...ui};
            if (!phone.finishSay)
                return phone.deliver(full);
            const finish = phone.finishSay;
            phone.finishSay = null;
            phone.deliver({...full, isInterrupt: true});
            finish({interrupted: true, interruptionInput: full});
        },
        gesture: (gesture: number) => phone.input({kind: "gesture", gesture, source: 1}),
        type: (char: string) => phone.input({kind: "keyPress", char, keyKind: 0, shift: false}),
        region: (name: string) => phone.front.plane.regions.find((region: any) => region.label === name),
        touch(name: string) {
            const region = phone.region(name);
            if (region.types)
                return phone.type(region.types);
            if (region.activation === "doubleTap")
                phone.explore(name);
            phone.front.onEvent({type: "activate", layerId: phone.front.id, regionId: region.id});
        },
        explore(name: string) {
            phone.heard.push(name);
            phone.front.onEvent({type: "hover", layerId: phone.front.id, regionId: phone.region(name).id, x: 10, y: 20});
        }
    };
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => "9", setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {telemetry: {error: none}},
        settings: {getVoxmateSettings: async () => ({})},
        events: {subscribe: () => none},
        input: {
            subscribe: (handler: (ui: any) => void) => {
                phone.deliver = handler;
                return none;
            },
            rejectObject: (json: string) => phone.input({kind: "object", object: JSON.parse(json)}),
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        ui: {
            showPlane: (plane: any, onEvent: (event: any) => void) => {
                const old = phone.layers.find(({id}) => id === plane.replaces);
                if (old) {
                    Object.assign(old, {plane, onEvent});
                    return old.id;
                }
                const layer = {id: `plane-${++phone.sequence}`, plane, onEvent};
                phone.layers.push(layer);
                return layer.id;
            },
            clearPlane: (id: string) => {
                phone.layers = phone.layers.filter(layer => layer.id !== id);
                return true;
            },
            moveTo: (id: string, regionId: string) => {
                if (phone.front?.id !== id)
                    return false;
                phone.heard.push(phone.front.plane.regions.find((region: any) => region.id === regionId).label);
                return true;
            }
        },
        audio: {
            sound: (sound: number) => void phone.sounds.push(sound),
            haptic: none,
            say: (text: any, options: any) => {
                phone.heard.push(text);
                if (options?.sensitive)
                    phone.privately.push(text);
                if (!phone.saysWait)
                    return Promise.resolve({interrupted: false});
                return new Promise(resolve => phone.finishSay = resolve);
            }
        },
        task: {hold: () => none}
    };
    return phone;
});

import {Gesture, KeyKind, Sound} from "@voxmate/voxmate";
import {Activity, Orchestrator} from "./orc";
import {button, grid, IScreen, key, nameOf, picture, placeParts, row, text} from "./screen";
import {ScreenActivity} from "./ScreenActivity";
import {flushMicrotasks} from "./testHelpers";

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

class Pad extends ScreenActivity<string> {
    private entered = "";
    private unsure = false;

    protected screen(): IScreen {
        return {
            title: "Number pad",
            rows: [
                [text(this.entered || "Empty")],
                grid(3, "123456789".split("").map(digit => key(digit, () => this.enter(digit), {disabled: digit === "5"}))),
                [
                    button("Unsure", () => void (this.unsure = !this.unsure), {chosen: this.unsure}),
                    button("Help", () => this.exec(new Note())),
                    key("Done", () => this.end(this.entered))
                ]
            ]
        };
    }

    private enter(digit: string) {
        this.entered += digit;
        return digit;
    }
}

let layersDuringNote = -1;

class Note extends Activity<void> {
    protected override async run() {
        layersDuringNote = phone.layers.length;
        await this.sayInfo("Some help");
    }
}

async function settle() {
    for (let i = 0; i < 20; ++i)
        await flushMicrotasks();
}

let result = {value: undefined as any, isDone: true};

async function open(activity: Activity<any>) {
    result = {value: undefined, isDone: false};
    void new TopActivityOrchestrator().start(activity).then(value => {
        result.value = value;
        result.isDone = true;
    }).catch(() => undefined);
    await settle();
}

async function after(...actions: (() => void)[]): Promise<string[]> {
    phone.heard.length = 0;
    phone.sounds.length = 0;
    for (const action of actions) {
        action();
        await settle();
    }
    return phone.heard.splice(0);
}

const shown = () => phone.front.plane.regions[0].component.text;

afterEach(async () => {
    phone.saysWait = false;
    phone.endSay();
    await settle();
    if (!result.isDone)
        phone.gesture(Gesture.Left);
    await settle();
    expect(result.isDone).toBe(true);
});

beforeEach(() => {
    phone.layers = [];
    phone.heard.length = 0;
    phone.saysWait = false;
    phone.finishSay = null;
});

test("parts fill the screen without gaps and without overlaps", () => {
    const placed = placeParts({
        title: "Pad", rows: [row([text("Hello")], 2), grid(3, "123456".split("").map(digit => key(digit, () => undefined))),
            [button("Wide", () => undefined, {wide: 2}), button("Narrow", () => undefined)]]
    }).map(({region}) => region);
    expect(placed).toHaveLength(9);
    expect(placed.reduce((area, {width, height}) => area + width * height, 0)).toBeCloseTo(1_000_000);
    expect(placed[0]).toMatchObject({x: 0, y: 0, width: 1000, height: 400});
    expect(placed[7].width / placed[8].width).toBeCloseTo(2);
    expect(Math.max(...placed.map(({y, height}) => y + height))).toBeCloseTo(1000);
});

test("every part has a name that says its state", () => {
    const nothing = () => undefined;
    expect(nameOf(button("Unsure", nothing, {chosen: true}))).toBe("Unsure, chosen");
    expect(nameOf(key("5", nothing, {name: "Five", disabled: true}))).toBe("Five, not available");
    expect(nameOf(picture("~cat.png", "A cat"))).toBe("A cat");
    expect(() => nameOf(picture("~cat.png", " "))).toThrow("needs a name");
});

test("a private screen reads its names on the phone and still shows its keys", () => {
    const [entered, seven] = placeParts({
        title: "PIN", sensitive: true, rows: [[text("1234")], [key("7", () => undefined)]]
    }).map(({region}) => region);
    expect(entered).toMatchObject({sensitive: true});
    expect(entered).not.toHaveProperty("showText");
    expect(seven).toMatchObject({sensitive: true, showText: "7", types: "7"});
});

test("a private button shows its words only if the voxlet says that they are harmless", () => {
    const nothing = () => undefined;
    const regions = (sensitive: boolean, ...parts: any[]) => placeParts({sensitive, rows: [parts]}).map(({region}) => region);
    const [account, done] = regions(true, button("Bank, hunter2", nothing), button("Done", nothing, {showText: "Done"}));
    expect(account).toMatchObject({sensitive: true, label: "Bank, hunter2"});
    expect(account).not.toHaveProperty("showText");
    expect(done).toMatchObject({sensitive: true, showText: "Done"});
    for (const region of regions(false, button("hunter2", nothing, {sensitive: true}), key("7", nothing, {sensitive: true})))
        expect(region).not.toHaveProperty("showText");
});

test("keys and a computer keyboard type into the same screen", async () => {
    await open(new Pad());
    expect(phone.heard).toEqual(["Number pad"]);
    expect(await after(() => phone.touch("1"), () => phone.type("2"))).toEqual(["1", "2"]);
    expect(shown()).toBe("12");
    await after(() => phone.touch("Done"));
    expect(result).toEqual({value: "12", isDone: true});
    expect(phone.layers).toEqual([]);
});

test("keys typed while the last one is read out all count, in order", async () => {
    await open(new Pad());
    phone.saysWait = true;
    phone.touch("1");
    await settle();
    phone.touch("2");
    phone.touch("3");
    phone.touch("4");
    await settle();
    phone.endSay();
    await settle();
    phone.endSay();
    await settle();
    expect(shown()).toBe("1234");
});

test("swipes go through all parts, choose and share their place with the finger", async () => {
    await open(new Pad());
    const [down, up, right] = [Gesture.Down, Gesture.Up, Gesture.Right].map(gesture => () => phone.gesture(gesture));
    expect(await after(down, down)).toEqual(["1", "2"]);
    expect(await after(right)).toEqual(["2"]);
    expect(shown()).toBe("2");
    expect(await after(() => phone.explore("7"), down)).toEqual(["7", "8"]);
    expect(await after(() => phone.touch("3"), up)).toEqual(["3", "2"]);

    expect(await after(up, up, up)).toEqual(["1", "23", "Done"]);
    expect(phone.sounds).toEqual([Sound.Separator]);
    expect(await after(() => phone.explore("4"), down)).toEqual(["4", "6"]);
});

test("what changes its state says so, and what isn't available does too", async () => {
    await open(new Pad());
    expect(await after(() => phone.touch("Unsure"))).toEqual(["Unsure", "Unsure, chosen"]);
    expect(phone.region("Unsure, chosen").component.chosen).toBe(true);
    expect(await after(() => phone.gesture(Gesture.Right))).toEqual(["Unsure"]);

    expect(await after(() => phone.type("5"))).toEqual(["5, not available"]);
    expect(phone.sounds).toEqual([Sound.Bad]);
    expect(shown()).toBe("Empty");
});

test("the screen steps aside for another activity and then reads where the user is", async () => {
    await open(new Pad());
    expect(await after(() => phone.touch("Help"))).toEqual(["Help", "Some help", "Help"]);
    expect(layersDuringNote).toBe(0);
    expect(phone.layers).toHaveLength(1);
});

test("what a private screen answers stays on the phone too", async () => {
    await open(new class extends ScreenActivity {
        protected screen(): IScreen {
            return {title: "PIN", sensitive: true, rows: [[key("7", () => "7")]]};
        }
    });
    await after(() => phone.touch("7"));
    expect(phone.privately).toEqual(["PIN", "7"]);
});

test("a press belongs to the screen that the finger touched", async () => {
    const pressed: string[] = [];
    let isTurned = false;
    class Turning extends ScreenActivity {
        protected screen(): IScreen {
            const [first, second] = isTurned ? ["b", "a"] : ["a", "b"];
            return {rows: [[button(first, () => void pressed.push(first)), button(second, () => void pressed.push(second))]]};
        }

        turn() {
            isTurned = true;
            this.redraw();
        }
    }
    const turning = new Turning();
    await open(turning);
    const {onEvent, id, plane} = phone.front;
    const [first] = plane.regions;
    await after(() => {
        turning.turn();
        onEvent({type: "activate", layerId: id, regionId: first.id});
    });
    expect(pressed).toEqual(["a"]);
});

test("a quiet part has no name to speak, and can answer the finger itself", async () => {
    const entered: any[] = [];
    await open(new class extends ScreenActivity {
        protected screen(): IScreen {
            return {
                swipes: false, speakAfterMs: 250, rows: [[
                    key("a", () => undefined, {quiet: true, feel: "none", enter: ({x, y}) => entered.push([x, y])}),
                    key("b", () => undefined)
                ]]
            };
        }
    });
    const {swipes, speakAfterMs, regions: [quiet, usual]} = phone.front.plane;
    expect([swipes, speakAfterMs]).toEqual([false, 250]);
    expect(quiet).toMatchObject({label: "a", quiet: true, haptic: "none"});
    expect(usual).not.toHaveProperty("haptic");
    expect(usual).not.toHaveProperty("quiet");

    phone.front.onEvent({type: "hover", layerId: phone.front.id, regionId: quiet.id, x: 10, y: 20});
    await after(() => phone.gesture(Gesture.Up), () => phone.gesture(Gesture.Up));
    expect(entered).toEqual([[10, 20], [250, 500]]);
});

test("a swipe left and Escape leave", async () => {
    const waysOut = [() => phone.gesture(Gesture.Left), () => phone.input({kind: "keyPress", char: "", keyKind: KeyKind.Escape, shift: false})];
    for (const leave of waysOut) {
        await open(new Pad());
        await after(leave);
        expect(result.isDone).toBe(true);
        expect(phone.layers).toEqual([]);
    }
});

test("after an interruption the user hears where they are, and nothing opens twice", async () => {
    let openings = 0;
    await open(new class extends Pad {
        protected override async onOpened() {
            ++openings;
        }
    });
    const poke = () => phone.gesture(Gesture.Poke);
    expect(await after(poke)).toEqual(["Number pad"]);
    expect(openings).toBe(1);
    await after(() => phone.explore("7"));
    expect(await after(poke)).toEqual(["7"]);
});

test("a hasty press never chooses what came in the place of the button", async () => {
    let answer: () => void = () => undefined;
    const chosen: string[] = [];
    await open(new class extends ScreenActivity {
        private isOffered = false;

        protected screen(): IScreen {
            const next = button("Next", async () => {
                chosen.push("Next");
                await new Promise<void>(resolve => answer = resolve);
                this.isOffered = true;
            });
            return {title: "Shop", rows: [[this.isOffered ? button("Buy", () => void chosen.push("Buy")) : next]]};
        }
    });
    const right = () => phone.gesture(Gesture.Right);
    await after(() => phone.gesture(Gesture.Down), right);
    expect(await after(right, () => phone.touch("Next"), right, () => answer())).toEqual(["Next", "Buy"]);
    expect(chosen).toEqual(["Next"]);
    await after(right);
    expect(chosen).toEqual(["Next", "Buy"]);
});
