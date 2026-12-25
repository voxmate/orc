import {Activity, Orchestrator} from "./orc";
import {connectRpc} from "./RpcConnection";
import {GameRoomConstants} from "./RPCUtility";

export type MatchEnding = "played" | "out-of-time" | "left" | "stayed-away" | "called-off" | "never-began";

export type GameRoomResult = MatchEnding | "abandon" | "lost";

export interface IGameCenterPlayLaunch {
    action: "play";
    server: string;
    roomId: string;
    partyId?: string;
    matchTicket?: string;
    resultToken?: string;
    players?: Record<string, { nick: string }>;
    parameters?: any;
}

export interface IGameCenterResultLaunch<T = any> {
    action: "result";
    result: IGameCenterServiceResult<T>;
}

export type IGameCenterServiceLaunch<T = any> =
    | IGameCenterPlayLaunch
    | IGameCenterResultLaunch<T>
    | {
        action: "help" | "setup" | "check-setup";
    };

export type GameCenterServiceLaunch<T = any> = IGameCenterServiceLaunch<T>;

const NOOP = (value: any = true) => new class extends Activity {
    protected async run() {
        return value;
    }
};

const LEAVE_BEAT_MS = 5_000;

export async function leaveMatch(owner: Activity, service: string, launch: IGameCenterPlayLaunch): Promise<void> {
    const room = await connectRpc(owner, {
        target: {
            url: launch.server,
            headers: {
                "Service": service,
                "Service-Room-Id": launch.roomId,
                ...(launch.matchTicket ? {"X-Match-Ticket": launch.matchTicket} : {})
            }
        },
        beatMs: LEAVE_BEAT_MS,
        events: {},
        methods: {}
    });
    await room.call(GameRoomConstants.leave);
    room.close();
}

export function describeEnding(hasWon: boolean | null | undefined, ending: MatchEnding | undefined, opponents: string): string {
    switch (ending) {
        case "out-of-time":
            return hasWon ? `You won because ${opponents} ran out of time.` : "You lost because you ran out of time.";
        case "left":
            return hasWon ? `You won because ${opponents} left the game.` : "You lost because you left the game.";
        case "stayed-away":
            return hasWon ? `You won because ${opponents} did not come back.` : "You lost because you were away for too long.";
        case "called-off":
            return "The game was called off. Nobody won.";
        case "never-began":
            return "The game was called off before it began.";
    }
    if (typeof hasWon !== "boolean")
        return "It was a draw.";
    return hasWon ? "You won." : "You lost.";
}

export interface IGameCenterServiceResult<T = any> {
    ident: string;
    created: number;
    winner: boolean | null;
    players: { [playerId: string]: string };
    result?: T;
    status: "finished" | "abandoned";
}

export abstract class GameCenterServiceLauncher<TResult = any> {
    readonly orchestrator: Orchestrator;

    // noinspection TypeScriptAbstractClassConstructorCanBeMadeProtected
    constructor(
        readonly service: string,
        readonly launch: IGameCenterServiceLaunch<TResult>,
        orchestrator: Orchestrator | undefined = undefined
    ) {
        this.orchestrator = orchestrator ?? new Orchestrator();
    }

    private async runActivity(activity: Activity) {
        return await this.orchestrator.start(activity);
    }

    private async getActivityForLaunch(): Promise<Activity | null> {
        switch (this.launch.action) {
            case "play":
                return this.launchPlayActivity(this.launch.server, this.service, this.launch.roomId, this.launch);
            case "result":
                return this.launchResultActivity(this.launch.result);
            case "help":
                return this.launchHelpActivity();
            case "setup":
                return this.launchSetupActivity();
            case "check-setup":
                return this.launchCheckSetupActivity();
            default:
                return null;
        }
    }

    async run(): Promise<any> {
        const activity = await this.getActivityForLaunch();
        if (activity)
            return await this.runActivity(activity);
    }

    abstract launchPlayActivity(
        server: string,
        service: string,
        roomId: string,
        launch: IGameCenterPlayLaunch
    ): Promise<Activity | null>;

    abstract launchResultActivity(result: IGameCenterServiceResult<TResult>): Promise<Activity | null>;

    async launchHelpActivity(): Promise<Activity | null> {
        return NOOP();
    }

    async launchSetupActivity(): Promise<Activity | null> {
        return NOOP();
    }

    async launchCheckSetupActivity(): Promise<Activity<boolean> | null> {
        return NOOP(true);
    }
}
