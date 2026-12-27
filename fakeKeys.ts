import type {UserInput} from "@voxmate/voxmate";

type Entry = {ui: UserInput, isRead: boolean};

const A_TURN_OF_THE_ENGINE = 40;
const isTyped = (ui: UserInput | undefined) => ui?.kind === "keyPress";

export class FakeKeys {

    private entries: Entry[] = [];
    private listeners: (() => void)[] = [];
    private latest = 0;
    private isAway = false;
    private wasTyping = false;

    readonly calls = {
        keys: () => this.isAway ? [] : this.unread,
        read: (sequence: number) => {
            this.entries.forEach(entry => entry.isRead ||= entry.ui.sequence <= sequence);
            void this.tellSoon();
        },
        putBack: (sequence: number) => {
            const entry = this.entries.find(entry => entry.ui.sequence === sequence);
            if (entry) entry.isRead = false;
            void this.tellSoon();
        },
        onKey: (listener: () => void) => {
            this.listeners.push(listener);
            queueMicrotask(() => this.tell());
            return () => {
                this.listeners = this.listeners.filter(other => other !== listener);
            };
        },
        rejectKey: (char: string) => this.handBack({kind: "keyPress", char, keyKind: 0, shift: false}),
        rejectGesture: (gesture: number) => this.handBack({kind: "gesture", gesture, source: 0})
    };

    get unread(): UserInput[] {
        return this.entries.filter(entry => !entry.isRead).map(entry => entry.ui);
    }

    make(fields: object): UserInput {
        return {isInterrupt: false, sequence: ++this.latest, origin: Date.now(), ...fields} as UserInput;
    }

    add(ui: UserInput): UserInput {
        this.latest = Math.max(this.latest, ui.sequence);
        this.entries.push({ui, isRead: false});
        this.entries.sort((one, other) => one.ui.sequence - other.ui.sequence);
        return ui;
    }

    private async tellSoon() {
        for (let turns = 0; turns < A_TURN_OF_THE_ENGINE; ++turns)
            await Promise.resolve();
        this.tell();
    }

    tell() {
        if (this.calls.keys().length)
            for (const listener of [...this.listeners]) listener();
    }

    give(ui: UserInput): UserInput {
        this.add(ui);
        this.tell();
        return ui;
    }

    press(fields: object): UserInput {
        return this.give(this.make(fields));
    }

    private handBack(fields: object) {
        this.add(this.make(fields));
        queueMicrotask(() => this.tell());
    }

    leave() {
        this.isAway = true;
        this.wasTyping = isTyped(this.entries.filter(entry => entry.isRead).pop()?.ui);
        this.entries = this.entries.filter(entry => !entry.isRead);
    }

    goOnInAnother(): UserInput[] {
        const rest = this.unread;
        this.entries = [];
        const firstLetter = rest.findIndex(isTyped);
        return rest.filter((_, i) => this.wasTyping || firstLetter >= 0 && i >= firstLetter);
    }

    comeBack(handedBack: UserInput[] = []) {
        this.isAway = false;
        for (const ui of handedBack)
            this.add({...ui, isInterrupt: false, origin: Date.now()});
        setTimeout(() => this.tell(), 0);
    }

    reset() {
        this.entries = [];
        this.listeners = [];
        this.isAway = false;
    }
}
