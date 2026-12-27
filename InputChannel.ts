import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {DeregisterFunction, Gesture, KeyKind, UserInput} from "@voxmate/voxmate";

export const HALT_SENTINEL = Symbol("HALT");

// A swipe acted on within this window is still what the user meant; replaying
// anything older mistargets the next prompt instead. Measured against the input's
// ingestion origin (stamped once by the engine), so waiting never extends the
// window — every layer shares one anchor rather than composing its own.
export const INPUT_REPLAY_TTL_MS = 1500;

const NO_KEY_YET = -1;
const MOVES: Gesture[] = [Gesture.Up, Gesture.Down];
const CHOICES: Gesture[] = [Gesture.Right, Gesture.DoubleRight, Gesture.DoubleTap];
const WAYS_OUT: Gesture[] = [Gesture.Left, Gesture.DoubleLeft];

export type InputClaim = {
    readonly promise: Promise<UserInput>;
    readonly held: UserInput | null;
    commit(): void;
    abandon(): void;
};

export type Wanted = {
    readonly ui: UserInput;
    readonly isFinal: boolean;
    hand(): void;
};

type InputTap = {
    after: number;
    predicate: (ui: UserInput) => boolean;
    handler: (ui: UserInput) => void;
};

type LiveClaim = {
    readonly isMet: boolean;
    meet(ui: UserInput): void;
    halt(): void;
};

function isOneOf(gestures: Gesture[], ui: UserInput | undefined): boolean {
    return ui?.kind === "gesture" && gestures.includes(ui.gesture);
}

function isTyped(ui: UserInput | undefined): boolean {
    return ui?.kind === "keyPress";
}

export function isLetter(ui: UserInput | null | undefined): boolean {
    return ui?.kind === "keyPress" && ui.keyKind === KeyKind.Regular;
}

export const lastOf = <T>(list: T[]): T | undefined => list[list.length - 1];
export const isMove = (ui: UserInput | undefined) => isOneOf(MOVES, ui);
export const isChoice = (ui: UserInput | undefined) => ui?.kind === "object" || isOneOf(CHOICES, ui);
export const isPoke = (ui: UserInput | undefined) => isOneOf([Gesture.Poke], ui);
export const isWayOut = (ui: UserInput | undefined) => isOneOf(WAYS_OUT, ui);

export class InputChannel {

    private _disposed = false;
    private claims: LiveClaim[] = [];
    private taps: InputTap[] = [];
    private observers: ((ui: UserInput) => void)[] = [];
    private openedAt: number | null = null;
    private lastTakenAt = 0;
    private choicesCountAfter = NO_KEY_YET;

    constructor(private readonly giveBack: (ui: UserInput) => void = () => undefined,
                readonly takesText: boolean = false) {
    }

    comesToTheTop(latestKey: number) {
        if (!this.takesText)
            this.changes(latestKey);
    }

    changes(latestKey: number) {
        this.choicesCountAfter = latestKey;
    }

    open() {
        this.openedAt = Date.now();
    }

    hasTaken() {
        this.lastTakenAt = Date.now();
    }

    observe(handler: (ui: UserInput) => void): DeregisterFunction {
        this.observers.push(handler);
        return () => removeArrayElement(this.observers, handler);
    }

    show(ui: UserInput) {
        for (const observer of [...this.observers])
            observer(ui);
    }

    tap(predicate: (ui: UserInput) => boolean, handler: (ui: UserInput) => void, after: number = NO_KEY_YET): DeregisterFunction {
        const tap: InputTap = {after, predicate, handler};
        this.taps.push(tap);
        return () => removeArrayElement(this.taps, tap);
    }

    wants(keys: UserInput[], isNew: (ui: UserInput) => boolean = () => false, isForEveryScreen: (ui: UserInput) => Wanted | null = () => null): Wanted | null {
        if (this._disposed)
            return null;
        for (const ui of this.relevant(keys, isNew)) {
            const wanted = isForEveryScreen(ui) ?? this.wantedByATap(ui) ?? this.wantedByAClaim(ui);
            if (wanted || this.takesText)
                return wanted;
        }
        return null;
    }

    relevant(all: UserInput[], isNewKey: (ui: UserInput) => boolean, cutBy?: UserInput): UserInput[] {
        const keys = all.filter((ui, i) => !isPoke(ui) || i === all.length - 1);
        const isNew = (ui: UserInput) => isNewKey(ui) || ui.sequence === cutBy?.sequence;
        const due = keys.filter((ui, i) => (isNew(ui) || this.isFresh(ui, keys.slice(0, i), keys.slice(i + 1))) && !this.wasChosenElsewhere(ui));
        return due.filter((ui, i) => isNew(ui) || !this.isSuperseded(ui, due.slice(i + 1).filter(later => !isPoke(later))));
    }

    get isAsking(): boolean {
        return lastOf(this.claims)?.isMet === false;
    }

    get isBusy(): boolean {
        return lastOf(this.claims)?.isMet === true;
    }

    mayCutALine(ui: UserInput): boolean {
        return this.takesText || ui.sequence > this.choicesCountAfter;
    }

    lastChoiceBehindLetters(keys: UserInput[]): UserInput | null {
        const firstLetter = keys.findIndex(isTyped);
        if (this.takesText || firstLetter < 0)
            return null;
        return lastOf(keys.slice(firstLetter).filter(ui => this.wasChosenElsewhere(ui))) ?? null;
    }

    offer(ui: UserInput) {
        (this.wantedByATap(ui) ?? this.wantedByAClaim(ui))?.hand();
    }

    private wantedByATap(ui: UserInput): Wanted | null {
        const tap = lastOf(this.taps.filter(tap => ui.sequence > tap.after && tap.predicate(ui)));
        return tap ? {ui, isFinal: true, hand: () => tap.handler(ui)} : null;
    }

    private wantedByAClaim(ui: UserInput): Wanted | null {
        const claim = lastOf(this.claims);
        if (!claim || claim.isMet)
            return null;
        return {
            ui, isFinal: false, hand: () => claim.meet(ui)
        };
    }

    private wasChosenElsewhere(ui: UserInput): boolean {
        return isChoice(ui) && ui.sequence <= this.choicesCountAfter;
    }

    private isSuperseded(ui: UserInput, later: UserInput[]): boolean {
        if (!later.length || ui.kind !== "gesture" || isWayOut(ui) || isTyped(later[0]))
            return false;
        if (this.takesText)
            return !isMove(ui) && !isMove(later[0]) && !isWayOut(later[0]);
        return !(isMove(ui) && later.some(isTyped));
    }

    private isFresh(ui: UserInput, before: UserInput[], after: UserInput[]): boolean {
        const isAmongLetters = before.some(isTyped) || this.lastTakenAt > 0 && after.some(isTyped);
        if (this.takesText && (this.openedAt === null || isTyped(ui) || isMove(ui) || isAmongLetters))
            return true;
        const waitedSince = isTyped(ui) ? Math.max(ui.origin, this.openedAt ?? Date.now())
            : this.takesText ? Math.max(ui.origin, this.lastTakenAt, this.openedAt ?? 0) : ui.origin;
        return Date.now() - waitedSince < INPUT_REPLAY_TTL_MS;
    }

    claim(): InputClaim {

        const promise = new ControllablePromise<UserInput>();

        if (this._disposed) {
            promise.reject(HALT_SENTINEL);
            return {promise, held: null, commit: () => undefined, abandon: () => undefined};
        }

        let held: UserInput | null = null;
        const live: LiveClaim = {
            get isMet() {
                return !!held;
            },
            meet: ui => {
                held = ui;
                promise.resolve(ui);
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
            promise,
            get held() {
                return held;
            },
            commit: () => void close(),
            abandon: () => {
                const unused = close();
                if (unused)
                    this.giveBack(unused);
            },
        };
    }

    dispose() {
        this._disposed = true;
        this.taps = [];
        this.observers = [];
        const live = this.claims;
        this.claims = [];
        for (const claim of live)
            claim.halt();
    }
}
