import {RPCSocketActivity, subscribe} from "./RPCSocketActivity";
import {ControllablePromise, currentTimeMillis} from "@voxmate/voxmate/utility/common";
import {RpcFault} from "./RpcConnection";
import {CancellationToken, GameRoomConstants, GameRoomStatus} from "./RPCUtility";
import voxmate, {DeregisterFunction, Gesture, Sound, UserInput} from "@voxmate/voxmate";
import {Activity} from "./orc";
import {RollActivity} from "./RollActivity";
import {GameRoomResult, MatchEnding} from "./gamecenter";

const BEAT_MS = 5_000;
const LEAVE_PATIENCE_MS = 3_000;
const TICK_BEFORE_END_MS = 20_000;
const TICK_FAST_BEFORE_END_MS = 10_000;
const AWAKE_AFTER_END_MS = 5_000;
const AWAKE_WITHOUT_CLOCK_MS = 180_000;
const MOVE_TRAVELS_MS = 15_000;

function forfeits(ui: UserInput | null): boolean {
    return ui?.kind === "gesture" && ui.gesture === Gesture.DoubleLeft;
}

export abstract class GameRoomActivity extends RPCSocketActivity {

    static AbandonGame = Symbol("Abandon Game");

    protected override readonly beatMs: number = BEAT_MS;
    protected override readonly tellsInterruptions: boolean = true;

    private _status: GameRoomStatus = GameRoomStatus.Gathering;
    private _statusActivity: Activity | null = null;
    private readonly _gameEnded = new ControllablePromise<MatchEnding>();
    private readonly _openTurns = new Set<CancellationToken>();
    private _moveTravelsUntil = 0;

    @subscribe(GameRoomConstants.infoChannel)
    private async remoteInfo(message: string) {
        await this.tellAside(message);
    }

    @subscribe(GameRoomConstants.contentChannel)
    private async remoteContent(message: string) {
        await this.runSubActivityInIsolation(async (activity) => {
            await activity.sayDynamicContent(message);
            activity.poke();
        });
    }

    @subscribe(GameRoomConstants.roomClosing, false)
    private onRoomClosing(ending: MatchEnding) {
        this._gameEnded.resolve(ending);
    }

    @subscribe(GameRoomConstants.roomStatus, false)
    private setStatus(status: GameRoomStatus) {

        if (this._status !== status)
            if (this._statusActivity)
                this._statusActivity.end(undefined);

        this._status = status;
    }

    protected override async synchronize(): Promise<void> {
        this.setStatus(await this.rpc.call(GameRoomConstants.getRoomStatus));
    }

    protected override sentenceForFault(fault: RpcFault): string | undefined {
        return fault.kind === "lost"
            ? "There is still no connection. The game could not wait any longer."
            : super.sentenceForFault(fault);
    }

    protected override resultOfFault(_fault: RpcFault): GameRoomResult {
        return "lost";
    }

    private tickTowardsEnd(cancel: CancellationToken): DeregisterFunction {
        const timers: DeregisterFunction[] = [];
        let isTicking = false;

        const silence = () => {
            for (const clear of timers.splice(0))
                clear();
            if (isTicking)
                this.sound(Sound.StopSounds);
            isTicking = false;
        };

        const tickBeforeEnd = (sound: Sound, beforeEndMs: number, leftMs: number) => {
            if (leftMs >= beforeEndMs)
                timers.push(this.setTimeout(() => {
                    isTicking = true;
                    this.sound(sound);
                }, leftMs - beforeEndMs));
        };

        const wind = () => {
            silence();
            if (cancel.timeout === undefined)
                return;
            const leftMs = cancel.timeout - currentTimeMillis();
            tickBeforeEnd(Sound.Tick, TICK_BEFORE_END_MS, leftMs);
            tickBeforeEnd(Sound.TickFast, TICK_FAST_BEFORE_END_MS, leftMs);
        };

        wind();
        const stopFollowing = cancel.onTimeLimitChange(wind);
        return () => {
            stopFollowing();
            silence();
        };
    }

    private stayAwakeForTheMatch() {
        const now = currentTimeMillis();
        const waits = [...this._openTurns].map(({timeout}) =>
            timeout === undefined ? AWAKE_WITHOUT_CLOCK_MS : timeout - now + AWAKE_AFTER_END_MS);
        if (now < this._moveTravelsUntil)
            waits.push(Math.min(this._moveTravelsUntil - now, AWAKE_WITHOUT_CLOCK_MS));
        if (this.isConnectionLost)
            waits.push(AWAKE_WITHOUT_CLOCK_MS);
        voxmate.system.stayAwake(Math.max(0, ...waits));
    }

    private stayAwakeDuring(turn: CancellationToken): DeregisterFunction {
        this._openTurns.add(turn);
        this.stayAwakeForTheMatch();
        const stopFollowing = turn.onTimeLimitChange(() => this.stayAwakeForTheMatch());
        return () => {
            stopFollowing();
            this._openTurns.delete(turn);
            this._moveTravelsUntil = this.isConnectionLost ? Infinity : currentTimeMillis() + MOVE_TRAVELS_MS;
            this.stayAwakeForTheMatch();
        };
    }

    protected override onConnectionChange() {
        const now = currentTimeMillis();
        if (now < this._moveTravelsUntil)
            this._moveTravelsUntil = this.isConnectionLost ? Infinity : now + MOVE_TRAVELS_MS;
        this.stayAwakeForTheMatch();
    }

    protected async registerPlayerAction<T>(cancel: CancellationToken, task: Promise<T>): Promise<T | undefined> {
        const stopTicking = this.tickTowardsEnd(cancel);
        const letSleep = this.stayAwakeDuring(cancel);
        try {
            const outcome = await this.withCancellation(cancel, task);
            return outcome.cancelled === true ? undefined : outcome.result;
        } finally {
            stopTicking();
            letSleep();
        }
    }

    protected async gameEnded() {
        await this._gameEnded;
    }

    get isGameOver(): boolean {
        return this._gameEnded.resolved;
    }

    get playing(): boolean {
        return !this.isGameOver;
    }

    private async makeCurrentStatusActivity(): Promise<Activity | undefined> {
        switch (this._status) {
            case GameRoomStatus.Gathering:
                return this.makeGatheringActivity();
            case GameRoomStatus.Playing:
                return this.makePlayingActivity();
        }
        return undefined;
    }

    private async leaveRoom(): Promise<void> {
        const left = this.rpc.call(GameRoomConstants.leave).then(() => undefined, () => undefined);
        await this.withTimeout(undefined, LEAVE_PATIENCE_MS, left);
    }

    async runConnected(): Promise<GameRoomResult> {

        while (this.playing && this.isActive && this._status !== GameRoomStatus.GameOver) {
            const activity = await this.makeCurrentStatusActivity();
            if (activity) {

                this._statusActivity = activity;
                try {
                    const result = await this.withCancellation(this.gameEnded(), this.exec(activity));
                    if (result.cancelled) {
                        activity.end(undefined);
                    }
                } catch (e) {
                    if (e == GameRoomActivity.AbandonGame) {
                        await this.leaveRoom();
                        return "abandon";
                    } else throw e;
                }
            } else {
                throw new Error(`Unable to create activity for current status (${this._status})`);
            }
        }

        const ending = await this.race(this._gameEnded);
        await this.race(this.rpc.eventsHandled());
        await this.runGameResultActivity();
        return ending;
    }

    private makeDefaultHungActivity(): Activity<boolean> {

        return new class extends RollActivity {

            protected async run(): Promise<void | any> {
                await this.execOutsideNavigationalScope(async () => {
                    while (this.isActive) {
                        const ui = await this.get();

                        if (ui.kind == "gesture" && ui.gesture === Gesture.Poke)
                            continue;

                        const wantsToLeave = forfeits(ui) || forfeits(await this.sayDynamicInfo("Please wait for your turn. Double swipe left to forfeit the game."));
                        if (wantsToLeave && await this.confirm("Do you want to abandon the game?", true))
                            throw GameRoomActivity.AbandonGame;
                    }
                });
            }
        };
    }

    async makeGatheringActivity(): Promise<Activity> {
        return this.makeDefaultHungActivity();
    }

    async makePlayingActivity(): Promise<Activity> {
        return this.makeDefaultHungActivity();
    }

    protected async runGameResultActivity() {
        await this.sayInfo("Game over");
    }
}
