import {beforeEach, describe, expect, it, vi} from "vitest";

vi.hoisted(() => {
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}})},
        audio: {sound() {}},
        utility: {
            splitIntoSentences: (text: string) => text.split("|"),
            extractTextEntities: async (text: string) =>
                ({entities: text.includes("555") ? [{type: "phone-number", phoneNumber: "5550123"}] : []})
        }
    };
});

import {Activity} from "./orc";
import {PickVisitActivity} from "./pickers";
import {RichActivity} from "./RichActivity";

class ScanActivity extends RichActivity<void> {
    protected async run(): Promise<void> {}
}

let spoken: Array<[text: unknown, sensitive: boolean]>;

/** Menus are read from top to bottom, and entered at these lines. */
let opened: string[];

async function readAloud(menu: any): Promise<undefined> {
    for (let i = 0; i < menu.items.length; i++) {
        const before = spoken.length;
        await menu.config.sayGroup(menu.items[i], i);
        if (spoken.slice(before).some(([text]) => opened.includes(text as string)))
            await menu.items[i].run().run();
    }
    return undefined;
}

beforeEach(() => {
    spoken = [];
    opened = [];
    const activity = Activity.prototype as any;
    vi.spyOn(activity, "say").mockImplementation(async (text: unknown, options: any) => {
        spoken.push([text, options?.sensitive === true]);
        return null;
    });
    vi.spyOn(activity, "asSayGroup").mockImplementation(async (group: any) => (await group(), null));
    vi.spyOn(activity, "freeze").mockImplementation(async (work: any) => await work);
    vi.spyOn(activity, "wrap").mockImplementation(async (work: any) => await work);
    vi.spyOn(activity, "setTimeout").mockImplementation(() => () => {});
    vi.spyOn(activity, "exec").mockImplementation(async (child: any) =>
        child instanceof PickVisitActivity ? readAloud(child) : child.run());
    vi.spyOn(activity, "orchestrator", "get").mockReturnValue({lastUserInputSequence: 0});
    vi.spyOn(activity, "outcome", "get").mockReturnValue({kind: "ended"});
});

describe("Sensitive speech", () => {

    it("marks only the name of a menu entry that is sensitive", async () => {
        const dex = new ScanActivity().roll();
        dex.add("Call Katja").sensitive();
        dex.add("Delete Contact");
        await dex.run();
        expect(spoken).toEqual([["Call Katja", true], ["Delete Contact", false]]);
    });

    it("marks the question of a confirmation, but not its answers", async () => {
        await new ScanActivity().confirm("Delete Katja?", true, false, {sensitive: true});
        await new ScanActivity().confirm("Dial 5550123?", false, false, {sensitive: true});
        await new ScanActivity().confirm("Save this scan?");
        expect(spoken).toEqual([
            ["Delete Katja?", true], ["No", false], ["Yes", false],
            ["Dial 5550123?", true], ["Swipe right to confirm", false],
            ["Save this scan?", false], ["Swipe right to confirm", false],
        ]);
    });

    it("marks a sensitive text with its title and the phone numbers in it", async () => {
        opened = ["Call 5550123."];
        await new ScanActivity().readLong("Dear Katja.|Call 5550123.", {title: "From Mark", speech: {sensitive: true}});
        expect(spoken.map(([text]) => text)).toEqual(
            ["From Mark", "Dear Katja.", "Call 5550123.", expect.stringMatching(/^Use phone number /)]);
        expect(spoken.every(([, sensitive]) => sensitive)).toBe(true);
    });

    it("marks what the user typed into a form", async () => {
        const form = new ScanActivity().fillForm({
            prompt: "New Contact Form",
            fields: {name: {type: "text", require: "yes", name: "Contact Name", initialText: "Katja"}}
        });
        vi.spyOn(Activity.prototype as any, "isActive", "get").mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
        await form;
        expect(spoken).toContainEqual(["Katja", true]);
        expect(spoken.filter(([, sensitive]) => sensitive)).toHaveLength(1);
    });
});
