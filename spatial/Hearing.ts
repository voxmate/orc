import voxmate, {DeregisterFunction} from "@voxmate/voxmate";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {ITimers} from "./types";
import {WorldClock} from "./WorldClock";

// A line that somebody is saying right now.
export interface ISpeaking {
    source: string; // must stay in the world until finish() or cancel(), also when the line is over
    speaker: string;
    durationMs: number;
}

export interface IListening {
    finish(): number; // the share of the line that was within hearing, 0..1
    cancel(): void;
}

export interface IHearingOptions {
    threshold: number; // loudness
    checkMs: number;   // how often to check while the player or a speaker moves
    playerId: string;
    isMoving: (object: string) => boolean;
}

class ListenedLine {

    private readonly startedAt: number;
    private within = false;
    private position = 0; // how far into the line the last check was
    private heardMs = 0;

    constructor(
        private readonly line: ISpeaking,
        private readonly clock: WorldClock,
        private readonly threshold: number,
        private readonly onHeard: () => void
    ) {
        this.startedAt = clock.now();
    }

    get speaker(): string {
        return this.line.speaker;
    }

    // Measured against what was said, as a line can be over a little before its nominal end.
    get share(): number {
        return this.position === 0 ? 0 : this.heardMs / this.position;
    }

    check() {
        const within = voxmate.world.querySource(this.line.source).loudness >= this.threshold;
        const position = Math.min(this.clock.now() - this.startedAt, this.line.durationMs);
        if (within && this.within)
            this.heardMs += position - this.position;
        this.within = within;
        this.position = position;

        if (within)
            this.onHeard();
    }
}

export class Hearing {

    private readonly lines: ListenedLine[] = [];
    private clearTimer: DeregisterFunction | null = null;

    constructor(
        private readonly clock: WorldClock,
        private readonly timers: ITimers,
        private readonly options: IHearingOptions
    ) {
        clock.onChange(() => this.updateTimer());
    }

    // onHeard is called at each check that finds the line within hearing. The first one comes before
    // this returns, the last one within finish().
    listen(speaking: ISpeaking, onHeard: () => void = () => undefined): IListening {
        const line = new ListenedLine(speaking, this.clock, this.options.threshold, onHeard);
        line.check();
        this.lines.push(line);
        this.updateTimer();

        return {
            finish: () => {
                this.forget(line);
                line.check();
                return line.share;
            },
            cancel: () => this.forget(line)
        };
    }

    // Somebody started or stopped moving, or a door changed.
    motionChanged(): void {
        for (const line of [...this.lines])
            if (this.lines.includes(line)) // what one line sets off can end the others
                line.check();
        this.updateTimer();
    }

    private forget(line: ListenedLine) {
        removeArrayElement(this.lines, line);
        this.updateTimer();
    }

    private updateTimer() {
        const needed = !this.clock.held && this.loudnessChanges();
        if (needed && !this.clearTimer) {
            this.clearTimer = this.timers.setTimeout(() => {
                this.clearTimer = null;
                this.motionChanged();
            }, this.options.checkMs);
        } else if (!needed && this.clearTimer) {
            this.clearTimer();
            this.clearTimer = null;
        }
    }

    private loudnessChanges(): boolean {
        const {isMoving, playerId} = this.options;
        return this.lines.some(line => isMoving(playerId) || isMoving(line.speaker));
    }
}
