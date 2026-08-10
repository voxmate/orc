import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import type {DeregisterFunction, UserInput} from "@voxmate/voxmate";

export const HALT_SENTINEL = Symbol("HALT");

// A swipe acted on within this window is still what the user meant; replaying
// anything older mistargets the next prompt instead. Measured against the input's
// ingestion origin (stamped once by the engine), so buffering never extends the
// window — every layer shares one anchor rather than composing its own.
export const INPUT_REPLAY_TTL_MS = 1500;

interface InputTap {
    predicate: (ui: UserInput) => boolean;
    handler: (ui: UserInput) => void;
}

export class InputChannel {

    private _disposed = false;
    private inputAwaiter: ControllablePromise<UserInput> | null = null;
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

        if (this.inputAwaiter && !this.inputAwaiter.resolved) {
            this.inputAwaiter.resolve(ui);
            this.inputAwaiter = null;
            return true;
        }

        this.queued = ui;
        return true;
    }

    queue(ui: UserInput | null) {
        if (ui && !this._disposed)
            this.queued = ui;
    }

    restore(ui: UserInput) {
        if (!this._disposed && !this.queued)
            this.queued = ui;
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

    next(): Promise<UserInput> {

        if (this._disposed) {
            const promise = new ControllablePromise<UserInput>();
            promise.reject(HALT_SENTINEL);
            return promise;
        }

        const queued = this.queued;
        this.queued = null;
        const replay = this.takeFresh(queued);
        if (replay) {
            const promise = new ControllablePromise<UserInput>();
            promise.resolve(replay);
            return promise;
        }

        this.inputAwaiter = new ControllablePromise<UserInput>();
        return this.inputAwaiter;
    }

    release(awaiter: Promise<UserInput>) {
        if (this.inputAwaiter === awaiter)
            this.inputAwaiter = null;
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
        if (this.inputAwaiter) {
            this.inputAwaiter.reject(HALT_SENTINEL);
            this.inputAwaiter = null;
        }
    }
}
