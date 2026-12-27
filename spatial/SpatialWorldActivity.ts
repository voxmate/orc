import {DeregisterFunction, Gesture, UserInput} from "@voxmate/voxmate";
import {Activity} from "../orc";
import {Rolodex} from "../rolodex";
import {RollActivity} from "../RollActivity";
import {SpatialWorld} from "./SpatialWorld";
import {IInteractable, ISpatialUxDriver, ITimers, LoadFailure, SpatialEvent} from "./types";

const SHARED_HELP = [
    "Swipe up with two fingers to hear where you are.",
    "Swipe down with two fingers to open the menu. There you find the journal, settings, help and the way out. " +
    "Everybody waits while it is open."
];

export interface IWaitingTexts {
    loading: string;
    retry: string;
    failures: { [reason in LoadFailure]: string };
}

const WAITING_FOR_THE_STORY: IWaitingTexts = {
    loading: "The story is loading.",
    retry: "Try loading the story again",
    failures: {
        offline: "The story has to wait, because there is no internet connection.",
        unavailable: "The story has to wait, because its sounds could not be loaded."
    }
};

// A shorter wait needs no words.
const PATIENCE_MS = 1000;

const NOOP: DeregisterFunction = () => undefined;

export abstract class SpatialWorldActivity<T = any> extends RollActivity<T> {

    readonly world: SpatialWorld;
    readonly drivers: ReadonlyArray<ISpatialUxDriver>;

    private current: ISpatialUxDriver;

    private ready = false;       // the player can walk
    private asides = 0;          // how many menus, conversations and the like are open, one within the other
    private interacting = false;

    private story: "loading" | "running" | "failed" = "loading";
    private unreported: LoadFailure | null = null;
    private cancelNotice = NOOP;

    // Both are given timers that end with this activity. The first driver is used if none is named.
    protected constructor(world: (timers: ITimers) => SpatialWorld,
                          drivers: (timers: ITimers) => ISpatialUxDriver[],
                          driver?: string) {
        super();
        const timers: ITimers = {setTimeout: (fn, ms) => this.setOwnTimeout(fn, ms)};
        this.world = world(timers);
        this.drivers = drivers(timers);
        this.current = driver === undefined ? this.drivers[0] : this.driverCalled(driver);
        this.world.controller.serve({
            onInteract: target => this.launch(() => this.interact(target)),
            openMenu: () => this.launch(() => this.openMenu()),
            say: text => void this.launch(() => this.remark(text))
        });
    }

    get driver(): ISpatialUxDriver {
        return this.current;
    }

    // While something is open, the new driver waits for it to close, as the old one would have.
    useDriver(id: string): void {
        const next = this.driverCalled(id);
        const bringBack = this.sendDriverAway();
        this.current = next;
        bringBack();
    }

    // region For the game to override

    // Starts the world. An introduction can run in aside() meanwhile, and covers some of the loading.
    protected async begin(): Promise<void> {
        await this.world.start();
    }

    protected async onInteract(target: IInteractable): Promise<void> {
        const {map} = this.world;
        if (target.kind === "door")
            map.setDoorOpen(target.id, !map.isDoorOpen(target.id));
    }

    protected onWorldEvent(_event: SpatialEvent): void | Promise<void> {
    }

    // Between the journal and the settings. An entry that returns a function closes the menu, and the function
    // runs as soon as the world does.
    protected addMenuEntries(_menu: Rolodex): void {
    }

    protected openJournal?(): Promise<void>;

    protected abstract openSettings(): Promise<void>;

    protected worldHelp(): string[] {
        return [];
    }

    protected get waitingTexts(): IWaitingTexts {
        return WAITING_FOR_THE_STORY;
    }

    // Before the player leaves through the menu.
    protected async onLeave(): Promise<void> {
    }

    // endregion

    // Stops the world for as long as fn takes. Whatever speaks at length or shows a Rolodex belongs in here.
    protected async aside<Q>(fn: () => Promise<Q>, {ducked = false}: { ducked?: boolean } = {}): Promise<Q> {
        const undo = [this.sendDriverAway(), this.world.pause()];
        if (ducked)
            undo.push(this.world.director.duckForMenu());
        try {
            return await fn();
        } finally {
            for (const restore of undo.reverse())
                restore();
            this.reportFailure();
            this.mentionLoading();
        }
    }

    // A few words over the scene. The gesture that cuts them off still does what it is for.
    protected async remark(text: string): Promise<void> {
        const ui = await this.sayDynamicInfo(text);
        if (ui)
            this.rejectUI(ui);
    }

    // How to get around, for the help and for a game that begins by explaining it.
    protected get controls(): string[] {
        return [...this.current.help, ...SHARED_HELP];
    }

    override async invokeHelp(): Promise<void> {
        await this.readLong([...this.worldHelp(), ...this.controls], {title: "Help"});
    }

    // ORC calls invokeHelp() in a scope of its own. When that scope closes, it takes every map and compass
    // opened in it along, so the driver may come back only after that.
    override runSubActivityInIsolation<Q>(fn: (activity: Activity) => Promise<Q>): Promise<Q> {
        return this.aside(() => super.runSubActivityInIsolation(fn), {ducked: true});
    }

    protected override async run(): Promise<void> {
        this.onEnd(this.world.watch(event => this.onEvent(event)));
        this.onEnd(() => {
            this.sendDriverAway();
            this.world.stop();
        });

        await this.execOutsideNavigationalScope(async () => {
            // A tap and not a loop around get(), which would take the gestures meant for a conversation
            // or a menu that the touch map or the world has opened meanwhile.
            this.tapInput(() => this.asides === 0, ui => void this.launch(() => this.onInput(ui)));

            this.mentionLoading();
            // The player can leave before the story has loaded.
            await this.race<any>(this.begin(), this.endPromise);
            await this.race(this.endPromise);
        });
    }

    private onInput(ui: UserInput): void | Promise<void> {
        const gesture = ui.kind === "gesture" ? ui.gesture : null;
        // The only thing that works from the start, so that nobody has to sit through the loading.
        if (gesture === Gesture.DoubleDown)
            return this.openMenu();
        if (!this.isDriverAttached)
            return;

        const {controller} = this.world;
        if (gesture === Gesture.DoubleUp)
            return this.remark(controller.describePosition());
        if (gesture === Gesture.DoubleTap)
            return controller.interactNearby();
        return this.current.onInput(ui);
    }

    private onEvent(event: SpatialEvent) {
        if (event.type === "phase_waiting" || event.type === "phase_started")
            this.letPlayerMove();
        if (this.isDriverAttached)
            this.current.onWorldEvent(event);

        this.followStory(event);
        void this.launch(() => this.onWorldEvent(event));
    }

    // The sounds of footsteps, without which nobody can walk, are there when the first phase wants to begin.
    private letPlayerMove() {
        if (this.ready)
            return;
        this.ready = true;
        if (this.isDriverAttached)
            this.current.attach(this.world.controller);
    }

    private followStory(event: SpatialEvent) {
        if (event.type === "phase_started") {
            this.story = "running";
            this.cancelNotice();
        } else if (event.type === "phase_failed") {
            this.story = "failed";
            this.cancelNotice();
            this.unreported = event.reason;
            this.reportFailure();
        } else if (event.type === "phase_waiting" && this.story !== "failed") { // which can be quicker
            this.story = "loading";
            this.mentionLoading();
        }
    }

    // Again after whatever was open has closed, because until then nothing told the player that there is a wait.
    private mentionLoading() {
        this.cancelNotice();
        if (this.story !== "loading")
            return;
        this.cancelNotice = this.setOwnTimeout(async () => {
            if (this.asides === 0)
                await this.remark(this.waitingTexts.loading);
        }, PATIENCE_MS);
    }

    // One at a time, because the game may need a moment before it opens a conversation.
    private async interact(target: IInteractable): Promise<void> {
        if (this.interacting)
            return;
        this.interacting = true;
        try {
            await this.onInteract(target);
        } finally {
            this.interacting = false;
        }
    }

    private async openMenu(): Promise<void> {
        const next = await this.aside(() => this.showMenu(), {ducked: true});
        if (typeof next === "function")
            await next();
    }

    private showMenu(): Promise<unknown> {
        const menu = this.roll().setTitle("Menu");

        menu.add(this.waitingTexts.retry, async () => () => this.retry())
            .showWhen(async () => this.story === "failed");
        if (this.openJournal)
            menu.add("Journal", () => this.openJournal!());
        menu.add("Wait for the next bell", async () => () => this.world.waitForBell())
            .showWhen(async () => this.story === "running");
        this.addMenuEntries(menu);
        menu.add("Settings", () => this.openSettings());
        menu.add("Help", () => this.invokeHelp());
        menu.add("Leave", async () => {
            await this.onLeave();
            this.end();
        });

        return menu.run();
    }

    // Has to wait while something else is open.
    private reportFailure() {
        const reason = this.unreported;
        if (!reason || this.asides > 0)
            return;
        this.unreported = null;
        void this.launch(() => this.offerRetry(reason));
    }

    private async offerRetry(reason: LoadFailure): Promise<void> {
        const question = `${this.waitingTexts.failures[reason]} Do you want to try again?`;
        if (await this.aside(() => this.confirm(question, false, true, {canAnswerAtOnce: true}), {ducked: true}))
            this.retry();
        else
            await this.remark("You can try again from the menu.");
    }

    private retry() {
        this.story = "loading";
        this.unreported = null;
        this.mentionLoading();
        this.world.retryPhase();
    }

    private get isDriverAttached(): boolean {
        return this.ready && this.asides === 0;
    }

    private sendDriverAway(): DeregisterFunction {
        if (this.isDriverAttached)
            this.current.detach();
        ++this.asides;
        return () => {
            --this.asides;
            if (this.isDriverAttached)
                this.current.attach(this.world.controller);
        };
    }

    private driverCalled(id: string): ISpatialUxDriver {
        const driver = this.drivers.find(candidate => candidate.id === id);
        if (!driver)
            throw new Error(`no driver is called '${id}'`);
        return driver;
    }

    // Gestures, the touch map and the world's events do not come through run(), so an error in what they
    // set off has to end the activity from here.
    private async launch(action: () => void | Promise<void>): Promise<void> {
        try {
            await this.bindContext(async () => action());
        } catch (e) {
            this.endWithError(e);
        }
    }

    // ORC ends a timer together with whatever ran when it was set. The world sets some from a menu entry
    // or an engine event, and they have to outlast it.
    private setOwnTimeout(fn: () => void, ms: number): DeregisterFunction {
        let clear = NOOP;
        this.bindContext(() => {
            clear = this.setTimeout(fn, ms);
        });
        return clear;
    }
}
