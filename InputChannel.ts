import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import type {DeregisterFunction, UserInput} from "@voxmate/voxmate";

export const HALT_SENTINEL = Symbol("HALT");

// A swipe acted on within this window is still what the user meant; replaying
// anything older mistargets the next prompt instead. Measured against the input's
// ingestion origin (stamped once by the engine), so buffering and requeueing never
// extend the window — every layer shares one anchor rather than composing its own.
export const INPUT_REPLAY_TTL_MS = 1500;

interface InputTap {
    predicate: (ui: UserInput) => boolean;
    handler: (ui: UserInput) => void;
}

export class InputChannel {

    private _disposed = false;
    private inputAwaiter: ControllablePromise<UserInput> | null = null;
    private pending: UserInput | null = null;
    private taps: InputTap[] = [];
    private observers: ((ui: UserInput) => void)[] = [];

    input(ui: UserInput): boolean {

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

        if (this._disposed)
            return false;

        this.pending = ui;
        return true;
    }

    requeue(ui: UserInput) {
        if (!this._disposed)
            this.pending = ui;
    }

    next(): Promise<UserInput> {

        if (this._disposed) {
            const promise = new ControllablePromise<UserInput>();
            promise.reject(HALT_SENTINEL);
            return promise;
        }

        const replay = this.takeFreshPending();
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

    private takeFreshPending(): UserInput | null {
        const pending = this.pending;
        this.pending = null;
        if (pending && Date.now() - pending.origin < INPUT_REPLAY_TTL_MS)
            return pending;
        return null;
    }

    dispose() {
        this._disposed = true;
        this.pending = null;
        this.taps = [];
        this.observers = [];
        if (this.inputAwaiter)
            this.inputAwaiter.reject(HALT_SENTINEL);
    }
}
