import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {DeregisterFunction, Gesture, KeyKind, UserInput} from "@voxmate/voxmate";

export const HALT_SENTINEL = Symbol("HALT");

// A swipe acted on within this window is still what the user meant; replaying
// anything older mistargets the next prompt instead. Measured against the input's
// ingestion origin (stamped once by the engine), so buffering never extends the
// window — every layer shares one anchor rather than composing its own.
export const INPUT_REPLAY_TTL_MS = 1500;

export type InputClaim = {
    readonly promise: Promise<UserInput>;
    readonly held: UserInput | null;
    commit(): void;
    abandon(): void;
};

type InputTap = {
    predicate: (ui: UserInput) => boolean;
    handler: (ui: UserInput) => void;
};

type LiveClaim = {
    offer(ui: UserInput): boolean;
    halt(): void;
};

function isTyped(ui: UserInput): boolean {
    return ui.kind === "keyPress";
}

function isLetter(ui: UserInput): boolean {
    return ui.kind === "keyPress" && ui.keyKind === KeyKind.Regular;
}

function isMove(ui: UserInput | undefined): boolean {
    return ui?.kind === "gesture" && (ui.gesture === Gesture.Up || ui.gesture === Gesture.Down);
}

function withoutSuperseded(inputs: UserInput[], everyMoveCounts: boolean): UserInput[] {
    const lastLetter = inputs.map(isTyped).lastIndexOf(true);
    const isBeforeSomethingElse = (i: number) => isTyped(inputs[i + 1]) || everyMoveCounts && isMove(inputs[i + 1]);
    return inputs.filter((ui, i) => i === inputs.length - 1 || isTyped(ui) || isBeforeSomethingElse(i) || isMove(ui) && (everyMoveCounts || i < lastLetter));
}

export class InputChannel {

    private _disposed = false;
    private claims: LiveClaim[] = [];
    private queued: UserInput[] = [];
    private carried: UserInput | null = null;
    private openedAt: number | null = null;
    private takesText = false;
    private lastTakenAt = 0;

    private taps: InputTap[] = [];
    private observers: ((ui: UserInput) => void)[] = [];

    input(ui: UserInput): boolean {

        if (this._disposed)
            return false;

        for (const observer of [...this.observers])
            observer(ui);

        for (let i = this.taps.length - 1; i >= 0; --i) {
            const tap = this.taps[i];
            if (tap.predicate(ui)) {
                tap.handler(ui);
                return true;
            }
        }

        const newest = this.claims[this.claims.length - 1];
        if (newest && newest.offer(ui)) {
            this.lastTakenAt = Date.now();
            return true;
        }

        this.queue(ui);
        return true;
    }

    queue(ui: UserInput | null) {
        if (!ui || this._disposed)
            return;
        const others = this.queued.filter(queued => queued !== ui && this.isFresh(queued));
        this.queued = [...others, ui].sort((one, other) => one.sequence - other.sequence);
    }

    get holdsWhatWasTypedAhead(): boolean {
        return this.queued.some(ui => (isTyped(ui) || this.takesText) && this.isFresh(ui));
    }

    open() {
        this.openedAt = Date.now();
    }

    keepLetters() {
        this.takesText = true;
    }

    takeQueuedAfter(sequence: number): UserInput[] {
        const isLater = (queued: UserInput) => queued.sequence > sequence;
        const later = this.queued.filter(isLater);
        this.queued = this.queued.filter(queued => !isLater(queued));
        return later;
    }

    takeKeysAfter(sequence: number): UserInput[] {
        const isDue = (queued: UserInput) => isTyped(queued) && queued.sequence > sequence;
        const keys = this.queued.filter(isDue);
        this.queued = this.queued.filter(queued => !isDue(queued));
        return keys;
    }

    takeQueuedLetter(): UserInput | null {
        const letter = this.queued.find(queued => isLetter(queued) && this.isFresh(queued)) ?? null;
        this.queued = this.queued.filter(queued => queued !== letter);
        return letter;
    }

    dropQueuedBefore(sequence: number) {
        this.queued = this.queued.filter(queued => queued.sequence >= sequence);
    }

    takeEarliest(ui: UserInput): UserInput {
        const waiting = this.queued.find(queued => this.isFresh(queued));
        if (!waiting || waiting.sequence > ui.sequence)
            return ui;
        this.queue(ui);
        this.dropOutdated();
        return this.queued.shift()!;
    }

    takeQueuedMove(): UserInput | null {
        this.dropOutdated();
        return isMove(this.queued[0]) ? this.queued.shift()! : null;
    }

    carry(ui: UserInput | null) {
        if (ui && !this._disposed)
            this.carried = ui;
    }

    takeCarried(): UserInput | null {
        const held = this.carried;
        this.carried = null;
        return held && this.isFresh(held) ? held : null;
    }

    claim(): InputClaim {

        const promise = new ControllablePromise<UserInput>();

        if (this._disposed) {
            promise.reject(HALT_SENTINEL);
            return {promise: promise, held: null, commit: () => undefined, abandon: () => undefined};
        }

        let held = this.takeQueued();
        if (held)
            promise.resolve(held);

        const live: LiveClaim = {
            offer: ui => {
                if (held)
                    return false;
                held = ui;
                promise.resolve(ui);
                return true;
            },
            halt: () => promise.reject(HALT_SENTINEL),
        };
        this.claims.push(live);

        const close = (): UserInput | null => {
            const owned = held;
            held = null;
            removeArrayElement(this.claims, live);
            return owned;
        };

        return {
            promise: promise,
            get held() {
                return held;
            },
            commit: () => void close(),
            abandon: () => this.queue(close()),
        };
    }

    tap(predicate: (ui: UserInput) => boolean, handler: (ui: UserInput) => void): DeregisterFunction {
        const tap: InputTap = {predicate: predicate, handler: handler};
        this.taps.push(tap);
        return () => removeArrayElement(this.taps, tap);
    }

    observe(handler: (ui: UserInput) => void): DeregisterFunction {
        this.observers.push(handler);
        return () => removeArrayElement(this.observers, handler);
    }

    takeQueued(): UserInput | null {
        this.dropOutdated();
        const next = this.queued.shift() ?? null;
        if (next)
            this.lastTakenAt = Date.now();
        return next;
    }

    private dropOutdated() {
        this.queued = withoutSuperseded(this.queued.filter(queued => this.isFresh(queued)), this.takesText);
    }

    private followsALetter(ui: UserInput): boolean {
        return this.queued.some(queued => isTyped(queued) && queued.sequence < ui.sequence);
    }

    private isFresh(ui: UserInput): boolean {
        if (this.takesText && (this.openedAt === null || isTyped(ui) || isMove(ui) || this.followsALetter(ui)))
            return true;
        const waitedSince = isTyped(ui) ? Math.max(ui.origin, this.openedAt ?? Date.now())
            : this.takesText ? Math.max(ui.origin, this.lastTakenAt, this.openedAt ?? 0) : ui.origin;
        return Date.now() - waitedSince < INPUT_REPLAY_TTL_MS;
    }

    dispose() {
        this._disposed = true;
        this.queued = [];
        this.carried = null;
        this.taps = [];
        this.observers = [];
        const live = this.claims;
        this.claims = [];
        for (const claim of live)
            claim.halt();
    }
}
