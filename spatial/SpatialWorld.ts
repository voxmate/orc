import voxmate, {
    CastVoice,
    DeregisterFunction,
    HapticSignal,
    IWorldMoveResult,
    IWorldPoint,
    WorldEvent
} from "@voxmate/voxmate";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {nearestOn} from "./bearings";
import {Hearing} from "./Hearing";
import {PLAYER} from "./player";
import {RouteFinder} from "./RouteFinder";
import {ISceneHost, ISpeakingLine, ScenePlayer} from "./ScenePlayer";
import {IPassage, IStage, ScheduleRunner} from "./ScheduleRunner";
import {SpatialAudioDirector} from "./SpatialAudioDirector";
import {SpatialWorldController} from "./SpatialWorldController";
import {
    IAssets,
    IDaySpec,
    ILineSpec,
    IMarkSpec,
    ISceneSpec,
    ISoundSpec,
    IThingSpec,
    ITimers,
    ITuning,
    IVillagerSpec,
    IWorldMapSpec,
    SpatialEvent,
    SpatialEventHandler,
    Synthesize,
    TUNING
} from "./types";
import {WorldClock} from "./WorldClock";
import {middleOf, WorldMap} from "./WorldMap";

const DOORSTEP = "door:";

export interface ISpatialWorldOptions {
    map: IWorldMapSpec;
    villagers: IVillagerSpec[];
    voices?: { [speaker: string]: CastVoice }; // of those who speak but are not villagers, such as the narrator
    things?: IThingSpec[];
    day: IDaySpec;
    sounds: ISoundSpec;
    tuning?: Partial<ITuning>;
    durations: (recording: string) => number;
    prefetch: (phase: number) => string[]; // file patterns in story order, for a game that starts in this phase
    extraSounds?: string[];                // the game's own effects that stay loaded
    player: { x: number, y: number, facing?: number, visible?: boolean };
    timers: ITimers;
    assets: IAssets;
    synthesize: Synthesize | null;
}

export interface IPose extends IWorldPoint {
    facing: number;
}

export class SpatialWorld implements IStage, ISceneHost {

    readonly map: WorldMap;
    readonly routes: RouteFinder;
    readonly clock: WorldClock;
    readonly hearing: Hearing;
    readonly director: SpatialAudioDirector;
    readonly schedule: ScheduleRunner;
    readonly controller: SpatialWorldController;

    readonly tuning: ITuning;
    readonly timers: ITimers;
    readonly clueShare: number;
    readonly villagers: readonly IVillagerSpec[];
    readonly things: readonly IThingSpec[];

    private readonly handlers: SpatialEventHandler[] = [];
    private readonly cleanup: DeregisterFunction[] = [];
    private stopped = false;

    private people: string[] = []; // the ids of everyone in the engine, the player included
    private pauses = 0;

    private readonly walks = new Map<string, Promise<IWorldMoveResult>>(); // the latest of everyone on their way
    private readonly passing = new Map<string, string>();                  // the closed door a villager is going through
    private bumped = false;                                                // since the player last set off
    private playerVisible: boolean;

    private bellIsDue = true;
    private readonly scenes = new Map<ScenePlayer, Promise<void>>();
    private loadedAhead: number | null = null; // the phase whose sounds are there before it begins
    private retry: () => void = () => undefined;

    constructor(private readonly options: ISpatialWorldOptions) {
        const {villagers, voices, day, sounds, durations, extraSounds, timers, assets, synthesize} = options;
        const tuning = {...TUNING, ...options.tuning};

        this.tuning = tuning;
        this.timers = timers;
        this.clueShare = tuning.clueShare;
        this.villagers = villagers;
        this.things = options.things ?? [];
        this.playerVisible = options.player.visible ?? true;

        this.map = new WorldMap(options.map);
        this.routes = new RouteFinder(this.map);
        this.clock = new WorldClock();
        this.hearing = new Hearing(this.clock, timers, {
            threshold: tuning.hearingThreshold,
            checkMs: tuning.hearingCheckMs,
            playerId: PLAYER,
            isMoving: object => this.isWalking(object)
        });
        this.director = new SpatialAudioDirector({
            map: this.map, villagers, voices, day, sounds, tuning, durations, extraSounds, assets, synthesize
        });
        this.schedule = new ScheduleRunner(day, this.clock, this, timers);
        this.controller = new SpatialWorldController(this);
    }

    // region For the game

    // Resolves when the first phase has begun. The game can leave out its bell, if it has let one ring already.
    async start(phase: number = 0, day: number = 1, {bell = true}: { bell?: boolean } = {}): Promise<void> {
        this.bellIsDue = bell;
        this.cleanup.push(
            voxmate.world.watch(event => this.onEngineEvent(event)),
            this.map.onDoorChange((door, open) => this.onDoorChange(door, open)));
        this.map.install();
        this.populate(phase);

        const prefetch = this.options.prefetch(phase);
        await this.untilLoaded(() => this.director.start(prefetch));
        if (!this.stopped)
            await this.schedule.start(phase, day);
    }

    // For good. What is still loading then comes to nothing.
    stop(): void {
        this.stopped = true;
        this.schedule.stop();
        this.stopScenes();
        for (const undo of this.cleanup.splice(0))
            undo();
        this.handlers.length = 0;
        this.walks.clear();
        this.people = [];
        this.director.dispose();
        voxmate.world.clearScene();
    }

    watch(handler: SpatialEventHandler): DeregisterFunction {
        this.handlers.push(handler);
        return () => void removeArrayElement(this.handlers, handler);
    }

    // Holds the story and everyone in it. Landmarks play on.
    pause(): DeregisterFunction {
        const releaseClock = this.clock.hold();
        if (++this.pauses === 1)
            for (const id of this.people)
                voxmate.world.pauseObject(id);

        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            if (--this.pauses === 0)
                for (const id of this.people)
                    voxmate.world.resumeObject(id);
            releaseClock();
        };
    }

    get visible(): boolean {
        return this.playerVisible;
    }

    set visible(visible: boolean) {
        if (visible === this.playerVisible)
            return;
        this.playerVisible = visible;
        this.updateSteps(PLAYER);
        this.hearing.motionChanged();
        this.emit({type: "form_changed", visible});
    }

    waitForBell(): Promise<void> {
        return this.schedule.waitForBell();
    }

    // After phase_failed.
    retryPhase(): void {
        this.retry();
    }

    player(): IPose {
        const {x, y, facing} = objectCalled(PLAYER);
        return {x, y, facing};
    }

    villager(id: string): IPose & { moving: boolean } {
        const {x, y, facing, moving} = objectCalled(id);
        return {x, y, facing, moving};
    }

    // endregion

    // region For the controller

    // One walk, from the engine call that begins it to its end. A walk that is already under way goes over
    // into the new one, and resolves with null, because nobody has stopped.
    async travel(object: string, setOff: () => Promise<IWorldMoveResult>): Promise<IWorldMoveResult | null> {
        const wasWalking = this.isWalking(object);
        if (object === PLAYER)
            this.bumped = false;

        const walk = setOff();
        this.walks.set(object, walk);
        if (!wasWalking)
            this.motionChanged(object);

        const end = await walk;
        if (this.walks.get(object) !== walk)
            return null;

        this.walks.delete(object);
        this.motionChanged(object);
        if (object === PLAYER)
            this.onPlayerStopped(end);
        return end;
    }

    isWalking(object: string): boolean {
        return this.walks.has(object);
    }

    get anyoneMoving(): boolean {
        return this.walks.size > 0;
    }

    // An error in a promise that nobody waits for would be lost. One in a timer ends the activity.
    readonly fail = (error: unknown): void => {
        this.timers.setTimeout(() => {
            throw error;
        }, 0);
    };

    // endregion

    // region What the schedule asks for

    walk(villager: string, to: string): IPassage {
        const mark = this.map.mark(to);
        const {route} = this.routes.find(this.villager(villager), mark, () => true);
        if (!route)
            throw new Error(`no way leads '${villager}' to '${to}'`);

        this.sendTo(villager, mark, route.points).catch(this.fail);
        this.emit({type: "villager_walks", villager});

        const msFor = (meters: number) => meters / this.tuning.villagerSpeed * 1000;
        return {
            durationMs: msFor(route.lengthM),
            doors: route.doors.map(({id, atM}) => ({id, atMs: msFor(atM)}))
        };
    }

    place(villager: string, at: string): void {
        const {x, y, facing = 0} = this.map.mark(at);
        this.passing.delete(villager);
        voxmate.world.setObject(villager, {x, y, facing});
        this.emit({type: "villager_arrived", villager, mark: at});
    }

    // An open door makes no sound when somebody walks through.
    passDoor(villager: string, door: string): void {
        if (this.map.isDoorOpen(door))
            return;
        this.closeBehind(villager);
        this.passing.set(villager, door);
        this.playDoor(door, true);
    }

    startScene(scene: ISceneSpec): void {
        const player = new ScenePlayer(scene, this);
        const over = player.play().catch(this.fail).then(() => void this.scenes.delete(player));
        this.scenes.set(player, over);
    }

    stopScenes(): void {
        for (const scene of [...this.scenes.keys()])
            scene.stop();
    }

    async scenesOver(): Promise<void> {
        await Promise.all([...this.scenes.values()]);
    }

    async phaseReady(index: number): Promise<void> {
        if (this.loadedAhead !== index)
            await this.untilLoaded(() => this.director.ensurePhase(index));
    }

    phaseWaiting(): void {
        this.emit({type: "phase_waiting"});
    }

    phaseStarted(index: number, day: number): void {
        const {day: {phases}, sounds, map} = this.options;
        if (this.bellIsDue)
            this.director.playEffect(sounds.bell, map.landmarks.find(({id}) => id === sounds.bellLandmark));
        this.bellIsDue = true;
        this.emit({type: "phase_started", phase: phases[index].id, index, day});
        this.loadAhead((index + 1) % phases.length);
    }

    // endregion

    // region What scenes ask for

    speak(line: ILineSpec): ISpeakingLine {
        return this.director.speak(line);
    }

    recordedMs(line: ILineSpec): number {
        return this.director.recordedMs(line);
    }

    isPlayerVisible(): boolean {
        return this.playerVisible;
    }

    clueFound(clue: string, scene: string): void {
        this.emit({type: "clue_discovered", clue, scene});
    }

    interrupted(scene: string): void {
        this.emit({type: "scene_interrupted", scene});
    }

    // endregion

    // region Loading

    // Nobody waits for these sounds yet. If they cannot be had, phaseReady() tries again and says so.
    private loadAhead(index: number) {
        this.loadedAhead = null;
        this.director.loadPhase(index).then(
            () => this.loadedAhead = index,
            reason => console.warn("Could not load the next phase ahead of time:", reason));
    }

    private async untilLoaded(load: () => Promise<void>): Promise<void> {
        while (true) {
            try {
                return await load();
            } catch (reason) {
                console.warn("Could not load the sounds:", reason);
                const again = new Promise<void>(resolve => this.retry = resolve);
                this.emit({type: "phase_failed", reason: reason === "offline" ? "offline" : "unavailable"});
                await again;
            }
        }
    }

    // endregion

    // region People

    private populate(phase: number) {
        const {day, player: {x, y, facing}} = this.options;
        voxmate.world.createObject(PLAYER, {x, y, facing});
        voxmate.world.attachListener(PLAYER);

        const marks = ScheduleRunner.startMarks(day, phase);
        for (const {id} of this.villagers) {
            const {x, y, facing} = this.map.mark(marks[id]);
            voxmate.world.createObject(id, {x, y, facing, solid: false});
        }

        this.people = [PLAYER, ...this.villagers.map(({id}) => id)];
        if (this.pauses > 0)
            for (const id of this.people)
                voxmate.world.pauseObject(id);
    }

    private async sendTo(villager: string, {id, facing}: IMarkSpec, points: IWorldPoint[]): Promise<void> {
        const speed = this.tuning.villagerSpeed;
        const end = await this.travel(villager, () => voxmate.world.moveObject(villager, points, {speed}));
        if (!end)
            return;
        this.closeBehind(villager);
        if (end.reason !== "arrived")
            return;
        if (facing !== undefined)
            voxmate.world.setObject(villager, {facing});
        this.emit({type: "villager_arrived", villager, mark: id});
    }

    private motionChanged(object: string) {
        this.updateSteps(object);
        this.hearing.motionChanged();
    }

    // Steps are heard of everyone who walks and can be seen, and sound like the floor under them.
    private updateSteps(object: string, floor: string = this.map.floorAt(objectCalled(object))) {
        if (this.isWalking(object) && (object !== PLAYER || this.playerVisible))
            this.director.startFootsteps(object, floor);
        else
            this.director.stopFootsteps(object);
    }

    private closeBehind(villager: string) {
        const door = this.passing.get(villager);
        this.passing.delete(villager);
        if (door !== undefined && !this.map.isDoorOpen(door))
            this.playDoor(door, false);
    }

    // endregion

    // region Events

    private emit(event: SpatialEvent) {
        for (const handler of [...this.handlers])
            handler(event);
    }

    private onEngineEvent(event: WorldEvent) {
        if (event.type === "bump") {
            if (event.object === PLAYER)
                this.bumpInto(event.wall, event);
            return;
        }

        const {type, object, area} = event;
        if (this.map.place(area))
            this.updateSteps(object, this.map.floorAcross(objectCalled(object), type, area));
        if (object === PLAYER)
            this.onPlayerCrossed(type, area);
        else if (type === "leave" && area === DOORSTEP + this.passing.get(object))
            this.closeBehind(object);
    }

    private onPlayerCrossed(type: "enter" | "leave", area: string) {
        const place = this.map.place(area);
        if (place) {
            this.emit({type: type === "enter" ? "entered_room" : "left_room", place: place.id, name: place.name});
        } else if (type === "enter" && area.startsWith(DOORSTEP)) {
            voxmate.audio.haptic(HapticSignal.DoorThreshold);
            this.emit({type: "door_threshold", door: area.slice(DOORSTEP.length)});
        }
    }

    private onPlayerStopped({reason, wall}: IWorldMoveResult) {
        // The engine does not report a wall they were already touching when they set off.
        if (reason === "blocked" && !this.bumped)
            this.bumpInto(wall!, this.player());
        this.emit({type: "stopped"});
    }

    // The sound comes from the wall, so that the player hears on which side it is.
    private bumpInto(wall: string, {x, y}: IWorldPoint) {
        this.bumped = true;
        const {line} = [...this.map.walls, ...this.map.doors].find(({id}) => id === wall)!;
        voxmate.audio.haptic(HapticSignal.WallBump);
        this.director.playEffect(this.options.sounds.bump, nearestOn(line, {x, y}));
        this.emit({type: "wall_bump", wall, x, y});
    }

    private onDoorChange(door: string, open: boolean) {
        this.playDoor(door, open);
        this.hearing.motionChanged();
        this.emit({type: "door_changed", door, open});
    }

    private playDoor(door: string, open: boolean) {
        const {doorOpen, doorClose} = this.options.sounds;
        this.director.playEffect(open ? doorOpen : doorClose, middleOf(this.map.door(door).line));
    }

    // endregion
}

function objectCalled(id: string) {
    return voxmate.world.getObjects().find(object => object.id === id)!;
}
