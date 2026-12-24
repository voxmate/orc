import {Hearing, IListening} from "./Hearing";
import {ILineSpec, ISceneSpec, ITimers} from "./types";
import {WorldClock} from "./WorldClock";

const DEFAULT_PAUSE_MS = 350;

export interface ISpeakingLine {
    source: string; // must outlive `done`, because hearing is checked once more when the line is over
    durationMs: number;
    done: Promise<{ finished: boolean }>; // false when it was stopped first
    stop(): void;
}

export interface ISceneHost {
    hearing: Hearing;
    clock: WorldClock;
    timers: ITimers;
    clueShare: number; // how much of a key line has to be heard
    speak(line: ILineSpec): ISpeakingLine; // starts it now from its speaker
    recordedMs(line: ILineSpec): number;
    isPlayerVisible(): boolean;
    clueFound(clue: string, scene: string): void;
    interrupted(scene: string): void;
}

// One run of a scene, from its first line to its last.
export class ScenePlayer {

    private left: ILineSpec[];
    private nextAt = 0; // when the next line is due, in world time
    private brokenOff = false;

    private speaking: ISpeakingLine | null = null;
    private listening: IListening | null = null;
    private wake: (() => void) | null = null;

    constructor(private readonly scene: ISceneSpec, private readonly host: ISceneHost) {
        this.left = [...scene.lines];
    }

    async play(): Promise<void> {
        const {clock} = this.host;
        this.nextAt = clock.now();
        try {
            while (this.left.length > 0) {
                if (clock.held || clock.now() < this.nextAt)
                    await this.wait();
                else
                    await this.say(this.left.shift()!);
            }
        } finally {
            // Still there only if the engine failed in the middle of a line.
            this.listening?.cancel();
        }
    }

    stop(): void {
        this.left = [];
        this.hush();
        this.wake?.();
    }

    // Until the next line is due, the clock changes or the scene is stopped, whichever is first.
    private wait(): Promise<void> {
        const {clock, timers} = this.host;
        return new Promise<void>(resolve => {
            const wake = (): void => {
                this.wake = null;
                unwatch();
                clearTimer?.();
                resolve();
            };
            const unwatch = clock.onChange(wake);
            const clearTimer = clock.held ? null : timers.setTimeout(wake, this.nextAt - clock.now());
            this.wake = wake;
        });
    }

    private async say(line: ILineSpec): Promise<void> {
        const speaking = this.speaking = this.host.speak(line);
        this.nextAt += this.host.recordedMs(line) + (this.scene.pauseMs ?? DEFAULT_PAUSE_MS);
        if (this.isWatched(line))
            this.listenTo(line, speaking);

        const {finished} = await speaking.done;
        if (this.speaking !== speaking)
            return; // hushed by stop() or breakOff(), which have settled what comes next

        this.speaking = null;
        if (finished)
            this.finishListening(line);
        else
            this.stop();
    }

    private isWatched(line: ILineSpec): boolean {
        const {clue, requiresHidden} = this.scene;
        if (this.brokenOff)
            return false;
        return clue?.line === line.id || (!!requiresHidden && this.host.isPlayerVisible());
    }

    private listenTo(line: ILineSpec, {source, durationMs}: ISpeakingLine) {
        this.listening = this.host.hearing.listen({source, speaker: line.speaker, durationMs}, () => this.onHeard());
        if (!this.speaking) // the first check has ended it, when there was nothing to cancel yet
            this.hush();
    }

    private finishListening(line: ILineSpec) {
        const {scene: {id, clue}, host, listening} = this;
        this.listening = null;
        if (!listening)
            return;

        const share = listening.finish();
        if (clue?.line === line.id && !this.brokenOff && share >= host.clueShare)
            host.clueFound(clue.id, id);
    }

    private onHeard() {
        if (this.scene.requiresHidden && this.host.isPlayerVisible())
            this.breakOff();
    }

    private breakOff() {
        this.brokenOff = true;
        this.hush();
        this.left = [...this.scene.cover ?? []];
        this.nextAt = this.host.clock.now();
        this.host.interrupted(this.scene.id);
    }

    private hush() {
        this.listening?.cancel();
        this.listening = null;
        this.speaking?.stop();
        this.speaking = null;
    }
}
