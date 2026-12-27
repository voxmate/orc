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
let shown: unknown[];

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
    shown = [];
    opened = [];
    const activity = Activity.prototype as any;
    vi.spyOn(activity, "say").mockImplementation(async (text: unknown, options: any) => {
        spoken.push([text, options?.sensitive === true]);
        shown.push(options?.showText);
        return null;
    });
    vi.spyOn(activity, "sayOnce").mockImplementation(async (text: unknown, options: any) => {
        await activity.say(text, options);
        return {playedToCompletion: true, interrupted: false, interruptionInput: null};
    });
    vi.spyOn(activity, "asSayGroup").mockImplementation(async (group: any) => (await group(), null));
    vi.spyOn(activity, "freeze").mockImplementation(async (work: any) => await work);
    vi.spyOn(activity, "wrap").mockImplementation(async (work: any) => await work);
    vi.spyOn(activity, "setTimeout").mockImplementation(() => () => {});
    vi.spyOn(activity, "exec").mockImplementation(async (child: any) =>
        child instanceof PickVisitActivity ? readAloud(child) : child.run());
    vi.spyOn(activity, "orchestrator", "get").mockReturnValue({
        lastUserInputSequence: 0, getTopActivity: () => null, takeWhatSkips: () => null, readOn: () => undefined, waitingFor: () => [], strikeWhatChoosesUnheard: () => undefined, speakingOnOver: (_: unknown, speak: () => Promise<unknown>) => speak()
    });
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

    it("shows the user's own private lines if the voxlet says so, line by line", async () => {
        const ownText = (line: string) => ({sensitive: true, showText: line});
        const dex = new ScanActivity().roll();
        dex.add("Call Katja").sensitive({showText: "Call Katja"});
        await dex.run();
        opened = ["Call 5550123."];
        await new ScanActivity().readLong("Dear Katja.|Call 5550123.", {title: "From Mark", speech: ownText});
        expect(spoken.every(([, sensitive]) => sensitive)).toBe(true);
        expect(shown).toEqual(spoken.map(([text]) => text));
    });

    it("marks the title of a link that is opened, and shows it", async () => {
        await new ScanActivity().openURL("https://bank.example", "My Bank");
        await new ScanActivity().openURL("https://bank.example");
        expect(spoken).toEqual([["Copy link to My Bank", true], ["Visit My Bank", true], ["Copy link", false], ["Visit link", false]]);
        expect(shown).toEqual(["Copy link to My Bank", "Visit My Bank", undefined, undefined]);
    });

    it("reads a secret aloud in private, and says it if there is none", async () => {
        const said: any[] = [];
        vi.spyOn(Activity.prototype as any, "say").mockImplementation(async (text: unknown, options: any) => {
            said.push([text, options?.sensitive ?? false, options?.spell ?? false]);
            return null;
        });
        const activity = new ScanActivity();
        await activity.sayAloud("aB3");
        await activity.sayAloud(async () => "Call Katja", {spell: false});
        for (const nothing of ["", "  ", async () => null]) await activity.sayAloud(nothing);
        await activity.sayAloud(async () => {
            throw new Error("offline");
        });
        expect(said).toEqual([
            ["aB3", true, true], ["Call Katja", true, false],
            ["There is nothing in it.", false, false], ["There is nothing in it.", false, false], ["There is nothing in it.", false, false],
            ["I can't get it right now. Try again later.", false, false],
        ]);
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
        expect(shown).toContain("Katja");
    });
});
