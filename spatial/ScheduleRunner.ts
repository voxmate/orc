import {DeregisterFunction} from "@voxmate/voxmate";
import {IDaySpec, IPhaseSpec, ISceneSpec, ITimers, IWalkSpec} from "./types";
import {WorldClock} from "./WorldClock";

export interface IPassage {
    durationMs: number;
    doors: { id: string, atMs: number }[]; // when each is passed, counted from setting off
}

// What the schedule drives.
export interface IStage {
    walk(villager: string, mark: string): IPassage; // sets off now
    place(villager: string, mark: string): void;    // at once
    startScene(scene: ISceneSpec): void;
    stopScenes(): void;
    scenesOver(): Promise<void>;                    // resolves when no scene is running
    phaseReady(index: number): Promise<void>;       // resolves when its sounds are loaded, and never rejects
    passDoor(villager: string, door: string): void; // is heard, changes nothing
    phaseStarted(index: number, day: number): void;
    phaseWaiting(): void;                           // only if phaseReady is not settled at once
}

// What goes first when several things are due at the same time.
enum Rank { Door, Walk, Scene, End }

type Appointment = {
    at: number; // world time
    rank: Rank;
    walker?: string; // who passes the door
    keep: () => void;
};

function inOrder(a: Appointment, b: Appointment): number {
    return a.at - b.at || a.rank - b.rank;
}

const NOOP: DeregisterFunction = () => undefined;

export class ScheduleRunner {

    private _phase = 0;
    private _day = 1;
    private beganAt = 0;

    private agenda: Appointment[] = [];           // what is left of this phase, the next one first
    private opening: Promise<void> | null = null; // the phase that begins as soon as its sounds are ready
    private attempt = 0;                          // tells a wait that has been overtaken from the current one

    private cancelTimer = NOOP;
    private releaseClock = NOOP;
    private unwatchClock = NOOP;

    constructor(private readonly plan: IDaySpec,
                private readonly clock: WorldClock,
                private readonly stage: IStage,
                private readonly timers: ITimers) {
    }

    get phase(): number {
        return this._phase;
    }

    get day(): number {
        return this._day;
    }

    get sincePhaseStart(): number {
        return this.clock.now() - this.beganAt;
    }

    static startMarks(day: IDaySpec, phase: number): { [villager: string]: string } {
        const marks = {...day.start};
        for (const {walks} of day.phases.slice(0, phase))
            for (const {villager, to} of [...walks].sort((a, b) => a.at - b.at))
                marks[villager] = to;
        return marks;
    }

    start(phase: number = 0, day: number = 1): Promise<void> {
        this.stop();
        this.unwatchClock = this.clock.onChange(() => this.keepUp());
        this.placeEveryone(phase);
        return this.open(phase, day, this.clock.now());
    }

    waitForBell(): Promise<void> {
        if (this.opening)
            return this.opening;

        this.dropPlans();
        this.stage.stopScenes();
        const [phase, day] = this.next;
        this.placeEveryone(phase);
        this.clock.skipTo(this.endsAt);
        return this.open(phase, day, this.clock.now());
    }

    stop(): void {
        this.dropPlans();
        this.opening = null;
        this.releaseClock();
        this.unwatchClock();
    }

    private get endsAt(): number {
        return this.beganAt + this.plan.phases[this._phase].durationMs;
    }

    private get next(): [phase: number, day: number] {
        const phase = (this._phase + 1) % this.plan.phases.length;
        return [phase, phase === 0 ? this._day + 1 : this._day];
    }

    private placeEveryone(phase: number) {
        const marks = ScheduleRunner.startMarks(this.plan, phase);
        for (const villager of Object.keys(marks))
            this.stage.place(villager, marks[villager]);
    }

    private dropPlans() {
        ++this.attempt;
        this.agenda = [];
        this.cancelTimer();
    }

    // Does everything that is due and sets the timer for what comes next. The clock says what is due,
    // because a timer can be late or a little early.
    private keepUp() {
        while (!this.clock.held && this.agenda.length > 0 && this.agenda[0].at <= this.clock.now())
            this.agenda.shift()!.keep();

        this.cancelTimer();
        if (this.clock.held || this.agenda.length === 0)
            return;
        // Timers cut off fractions, and would come back too early again and again.
        const ms = Math.ceil(this.agenda[0].at - this.clock.now());
        this.cancelTimer = this.timers.setTimeout(() => this.keepUp(), ms);
    }

    private open(phase: number, day: number, at: number): Promise<void> {
        return this.opening = this.beginWhenReady(phase, day, at);
    }

    private async beginWhenReady(phase: number, day: number, at: number): Promise<void> {
        const {attempt} = this;
        const ready = this.stage.phaseReady(phase);
        if (!await settlesAtOnce(ready) && attempt === this.attempt) {
            this.releaseClock = this.clock.hold();
            this.stage.phaseWaiting();
            await ready;
        }
        if (attempt !== this.attempt)
            return;

        this.releaseClock();
        // The bell must not ring over an introduction or a menu.
        while (this.clock.held)
            await this.clockChange();
        if (attempt !== this.attempt)
            return;

        this.opening = null;
        this.begin(phase, day, at);
    }

    private clockChange(): Promise<void> {
        return new Promise<void>(resolve => {
            const unwatch = this.clock.onChange(() => {
                unwatch();
                resolve();
            });
        });
    }

    private begin(phase: number, day: number, at: number) {
        this._phase = phase;
        this._day = day;
        this.beganAt = at;
        this.agenda = this.agendaFor(this.plan.phases[phase]);
        this.stage.phaseStarted(phase, day);
        this.keepUp();
    }

    private agendaFor({walks, scenes}: IPhaseSpec): Appointment[] {
        const agenda: Appointment[] = [
            ...walks.map(walk => ({
                at: this.beganAt + walk.at, rank: Rank.Walk, keep: () => this.setOff(walk)
            })),
            ...scenes.map(scene => ({
                at: this.beganAt + scene.at, rank: Rank.Scene, keep: () => this.stage.startScene(scene)
            })),
            {at: this.endsAt, rank: Rank.End, keep: () => void this.finish()}
        ];
        return agenda.sort(inOrder);
    }

    private setOff({villager, to, at}: IWalkSpec) {
        const {doors} = this.stage.walk(villager, to);
        const passings = doors.map(({id, atMs}) => ({
            at: this.beganAt + at + atMs, rank: Rank.Door, walker: villager, keep: () => this.stage.passDoor(villager, id)
        }));
        this.agenda = this.agenda.filter(({walker}) => walker !== villager).concat(passings).sort(inOrder);
    }

    private async finish(): Promise<void> {
        this.agenda = [];
        const {attempt} = this;
        const askedAt = this.clock.now();

        // World time runs on meanwhile, because the pauses between lines and what counts as heard are
        // measured by it. The next phase begins later by as much.
        await this.stage.scenesOver();
        if (attempt !== this.attempt)
            return;

        const [phase, day] = this.next;
        await this.open(phase, day, this.endsAt + this.clock.now() - askedAt);
    }
}

// A stage that has the sounds already may still answer through a few promises, which takes no time.
async function settlesAtOnce(promise: Promise<void>): Promise<boolean> {
    let settled = false;
    promise.then(() => settled = true);
    for (let turn = 0; turn < 10 && !settled; ++turn)
        await null;
    return settled;
}
