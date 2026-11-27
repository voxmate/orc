import {Activity, Orchestrator} from "./orc";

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
