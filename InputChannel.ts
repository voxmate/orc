import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {DeregisterFunction, Gesture, UserInput} from "@voxmate/voxmate";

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

export class InputChannel {

    private _disposed = false;
    private claims: LiveClaim[] = [];
    private queued: UserInput | null = null;
    private carried: UserInput | null = null;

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
        if (newest && newest.offer(ui))
            return true;

        this.queued = ui;
        return true;
    }

    queue(ui: UserInput | null) {
        if (ui && !this._disposed)
            this.queued = ui;
    }

    takeQueuedMove(): UserInput | null {
        const queued = this.queued;
        if (queued?.kind !== "gesture" || (queued.gesture !== Gesture.Up && queued.gesture !== Gesture.Down))
            return null;
        this.queued = null;
        return this.takeFresh(queued);
    }

    carry(ui: UserInput | null) {
        if (ui && !this._disposed)
            this.carried = ui;
    }

    takeCarried(): UserInput | null {
        const held = this.carried;
        this.carried = null;
        return this.takeFresh(held);
    }

    claim(): InputClaim {

        const promise = new ControllablePromise<UserInput>();

        if (this._disposed) {
            promise.reject(HALT_SENTINEL);
            return {promise: promise, held: null, commit: () => undefined, abandon: () => undefined};
        }

        const queued = this.queued;
        this.queued = null;

        let held = this.takeFresh(queued);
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
            abandon: () => this.returnClaimed(close()),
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

    private returnClaimed(ui: UserInput | null) {
        if (!ui || this._disposed)
            return;
        if (this.queued && this.queued.origin > ui.origin)
            return;
        this.queued = ui;
    }

    private takeFresh(held: UserInput | null): UserInput | null {
        if (held && Date.now() - held.origin < INPUT_REPLAY_TTL_MS)
            return held;
        return null;
    }

    dispose() {
        this._disposed = true;
        this.queued = null;
        this.carried = null;
        this.taps = [];
        this.observers = [];
        const live = this.claims;
        this.claims = [];
        for (const claim of live)
            claim.halt();
    }
}
