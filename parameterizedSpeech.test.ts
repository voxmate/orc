import {afterAll, beforeEach, describe, expect, it, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const globals = globalThis as Record<string, unknown>;
    const hadVoxmate = Object.prototype.hasOwnProperty.call(globals, "voxmate");
    const previousVoxmate = globals["voxmate"];
    const calls: Array<{ text: unknown; options: Record<string, unknown> | undefined }> = [];

    const voxmate = {
        environment: {
            info() {
                return {device: {platform: "simulator"}};
            }
        },
        audio: {
            say(text: unknown, options?: Record<string, unknown>) {
                calls.push({text, options});
                const p: any = Promise.resolve({interrupted: false, interruptionInput: null});
                p.cancel = () => {};
                return p;
            },
            sound() {},
            haptic() {},
        },
        input: {
            setVoiceInputMode() {},
            rejectGesture() {},
            rejectKey() {},
            rejectObject() {},
        },
        task: {
            async isolate(fn: (scopeId: number) => Promise<void>) {
                await fn(1);
            },
            async ground() {},
            hold() {
                return () => {};
            }
        }
    };
    globals["voxmate"] = voxmate;
    return {
        calls,
        restoreGlobal: () => {
            if (hadVoxmate)
                globals["voxmate"] = previousVoxmate;
            else
                delete globals["voxmate"];
        }
    };
});

import {Activity, qualifyOrcSayId} from "./orc";
import {RollActivity} from "./RollActivity";
import {SmartListActivity} from "./SmartListActivity";

function attachStubOrchestrator(activity: Activity): void {
    let currentContext: any = {activity};
    const stub = {
        getContext: () => currentContext,
        wrap: async (ctx: any, fn: () => Promise<any>) => {
            const prev = currentContext;
            currentContext = ctx;
            try {
                return await fn();
            } finally {
                currentContext = prev;
            }
        },
        useWhatCutALineShort: async (input: unknown) => input,
        playUntilCut: (_line: unknown, playing: Promise<unknown>) => playing,
        takeWhatSkips: () => null,
        readOn: () => undefined,
        waitingFor: () => [], strikeWhatChoosesUnheard: () => undefined,
        isAttached: () => true,
        isStopped: () => false,
    };
    Object.defineProperty(activity, "orchestrator", {
        get: () => stub,
        configurable: true,
    });
}

class ForecastActivity extends RollActivity<void> {
    protected async run(): Promise<void> {}
}

class ScopedActivity extends Activity<void> {
    static readonly sayScope = "CustomForecast";
    protected async run(): Promise<void> {}
}

class NotesSmartList extends SmartListActivity<{ id: string; title: string }> {
    constructor() {
        super("notes");
    }
    getList() {
        return [{id: "n1", title: "Groceries"}];
    }
    getItemKey(item: { id: string; title: string }) {
        return item.id;
    }
    getItemLabel(item: { id: string; title: string }) {
        return item.title;
    }
    getItemSayId(item: { id: string; title: string }) {
        return `note_${item.id}`;
    }
    async openItem(): Promise<void> {}
}

describe("ORC parameterized speech & sayId qualification", () => {
    beforeEach(() => {
        hoisted.calls.length = 0;
    });

    afterAll(() => {
        hoisted.restoreGlobal();
    });

    it("qualifies unqualified sayIds and avoids double-prefixing", () => {
        expect(qualifyOrcSayId("ForecastActivity", "summary")).toBe("__orc::ForecastActivity::summary");
        expect(qualifyOrcSayId("ForecastActivity", "__orc::Other::summary")).toBe("__orc::Other::summary");
        expect(qualifyOrcSayId("ForecastActivity", "   ")).toBeUndefined();
        expect(qualifyOrcSayId("ForecastActivity", undefined)).toBeUndefined();
    });

    it("qualifies sayId across say, sayInfo, sayContent, sayDynamicInfo, sayDynamicContent, and preserves data", async () => {
        const act = new ForecastActivity();
        attachStubOrchestrator(act);

        await act.say("Sunny", {sayId: "summary"});
        await act.sayInfo("Temp is {temperature} in {city}", {
            data: {temperature: 18, city: "Berlin"},
            sayId: "temperature",
        });
        await act.sayContent("Already scoped", {sayId: "__orc::Manual::id"});
        await act.sayDynamicInfo("Plain text");
        await act.sayDynamicContent("Updated {count}", {data: {count: 3}, sayId: "updated"});

        expect(hoisted.calls).toHaveLength(5);
        expect(hoisted.calls[0].options?.sayId).toBe("__orc::ForecastActivity::summary");
        expect(hoisted.calls[1].options?.sayId).toBe("__orc::ForecastActivity::temperature");
        expect(hoisted.calls[1].options?.data).toEqual({temperature: 18, city: "Berlin"});
        expect(hoisted.calls[2].options?.sayId).toBe("__orc::Manual::id");
        expect(hoisted.calls[3].options?.sayId).toBeUndefined();
        expect(hoisted.calls[4].options?.sayId).toBe("__orc::ForecastActivity::updated");
        expect(hoisted.calls[4].options?.data).toEqual({count: 3});
    });

    it("honors static sayScope override and preserves qualified sayId across sayStream clauses", async () => {
        const act = new ScopedActivity();
        attachStubOrchestrator(act);

        async function* tokens(): AsyncIterable<string> {
            yield "First sentence. ";
            yield "Second sentence.";
        }

        await act.say(tokens(), {sayId: "reply"});

        expect(hoisted.calls).toHaveLength(2);
        expect(hoisted.calls[0].text).toBe("First sentence.");
        expect(hoisted.calls[0].options?.sayId).toBe("__orc::CustomForecast::reply");
        expect(hoisted.calls[1].text).toBe("Second sentence.");
        expect(hoisted.calls[1].options?.sayId).toBe("__orc::CustomForecast::reply");
    });

    it("propagates optional sayId on Rolodex entries and SmartListActivity.presentItem", async () => {
        const rollAct = new ForecastActivity();
        attachStubOrchestrator(rollAct);
        const dex = rollAct.roll();
        const entry = dex.add("Refresh forecast", async () => {}).sayId("refresh_item");
        await entry.announce(rollAct, 1);

        expect(hoisted.calls).toHaveLength(1);
        expect(hoisted.calls[0].text).toBe("Refresh forecast");
        expect(hoisted.calls[0].options?.sayId).toBe("__orc::ForecastActivity::refresh_item");

        hoisted.calls.length = 0;
        const listAct = new NotesSmartList();
        attachStubOrchestrator(listAct);
        await listAct.presentItem({id: "n1", title: "Groceries"});

        expect(hoisted.calls).toHaveLength(1);
        expect(hoisted.calls[0].text).toBe("Groceries");
        expect(hoisted.calls[0].options?.sayId).toBe("__orc::NotesSmartList::note_n1");
    });

    it("enforces compile-time placeholder key matching on ORC say helpers", () => {
        const check = (act: ForecastActivity) => {
            void act.say("Temp is {temperature} in {city}", {
                data: {temperature: 18, city: "Berlin"},
                sayId: "temp",
            });
            void act.sayInfo("Temp is {temperature}", {
                // @ts-expect-error missing required 'temperature' key
                data: {temp: 18},
                sayId: "temp",
            });
            void act.sayDynamicContent("Count is {count}", {
                // @ts-expect-error missing required 'count' key
                data: {n: 1},
            });
        };
        expect(typeof check).toBe("function");
    });
});
