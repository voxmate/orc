import {CastVoice, DeregisterFunction, ISynthesizeOptions, IWorldClip, IWorldPoint, WorldMaterial} from "@voxmate/voxmate";

// Distances are in meters, x grows to the east and y to the north. Headings are degrees clockwise
// from north. Times are milliseconds.

// region The map, as written in world.json

export type Segment = [x1: number, y1: number, x2: number, y2: number];

export interface IWallSpec {
    id: string;
    line: Segment;
    material: WorldMaterial;
    solid?: boolean; // whether it stops people, default is true
    window?: string; // its name, if it is a window worth finding
}

export interface IDoorSpec {
    id: string;
    name: string;
    line: Segment;
    material: WorldMaterial;
    open: boolean; // in a new game
}

export interface IRoomSpec {
    id: string;
    name: string;
    rect: Segment; // two opposite corners
    floor: string;
    ceilingHeight?: number;
}

export interface IAreaSpec {
    id: string;
    name: string;
    corners: [x: number, y: number][];
    floor?: string;
}

// A sound that never stops and tells the player where they are.
export interface ILandmarkSpec {
    id: string;
    name: string;
    x: number;
    y: number;
    sound: string;
    volume?: number;
    refDistance?: number;
    maxDistance?: number;
}

// A spot where somebody stands.
export interface IMarkSpec {
    id: string;
    x: number;
    y: number;
    facing?: number;
}

export interface IWorldMapSpec {
    name: string;
    bounds: Segment;      // two opposite corners. Nobody the walls stop gets past the edge
    edge?: WorldMaterial; // what the edge is made of, default is curtain, which muffles least
    floor: string;        // outside every room and area
    walls: IWallSpec[];
    doors: IDoorSpec[];
    rooms: IRoomSpec[];
    areas: IAreaSpec[];
    landmarks: ILandmarkSpec[];
    marks: IMarkSpec[];
}

// endregion

// region The people and their day

export interface IVillagerSpec {
    id: string;
    name: string;
    voice: CastVoice;
}

export interface ILineSpec {
    id: string;
    speaker: string;   // a villager, or anyone else in the cast such as "narrator"
    text: string;      // with its performance tags, up to 500 characters
    recording: string; // the asset's name, such as "voices/act1/one_cup_3.ogg"
}

export interface ISceneSpec {
    id: string;
    at: number;                       // after the phase begins
    cast: { [villager: string]: string }; // where each of them stands, as marks
    lines: ILineSpec[];
    pauseMs?: number;                 // between two lines, default is 350
    requiresHidden?: boolean;         // breaks off when a visible player can hear it
    cover?: ILineSpec[];              // what they say instead from then on
    clue?: { id: string, line: string }; // unlocked by overhearing this line
}

export interface IWalkSpec {
    villager: string;
    at: number; // after the phase begins
    to: string; // a mark
}

export interface IPhaseSpec {
    id: string;
    name: string;
    durationMs: number;
    walks: IWalkSpec[];
    scenes: ISceneSpec[];
}

export interface IDaySpec {
    phases: IPhaseSpec[];
    start: { [villager: string]: string }; // the marks where the day begins, and where it ends
}

// endregion

// region Sounds the framework plays by itself

export interface ISoundSpec {
    footsteps: { [floor: string]: string }; // loops
    doorOpen: string;
    doorClose: string;
    bump: string;
    bell: string;        // rings when a phase begins
    bellLandmark?: string; // from this place, or all around the player if there is none
}

// endregion

// region Numbers to tune by playing

export interface ITuning {
    walkSpeed: number;          // the player's, meters per second
    villagerSpeed: number;
    stepBack: number;           // meters
    turn: number;               // degrees for one swipe
    hearingThreshold: number;   // loudness from which a line counts as within hearing
    hearingCheckMs: number;     // how often it is checked while somebody moves
    clueShare: number;          // how much of a key line has to be heard
    voiceMaxDistance: number;
    reach: number;              // how far away the player can interact with something
    menuDucking: number;        // of the whole scene in menus
    conversationDucking: number; // of landmarks in conversations
    mapRedrawMs: number;
}

export const TUNING: ITuning = {
    walkSpeed: 3,
    villagerSpeed: 1.4,
    stepBack: 1,
    turn: 45,
    hearingThreshold: 0.1,
    hearingCheckMs: 250,
    clueShare: 0.8,
    voiceMaxDistance: 12.5,
    reach: 2,
    menuDucking: 0.25,
    conversationDucking: 0.25,
    mapRedrawMs: 250
};

// endregion

// region What the world tells the driver and the game

export type SpatialEvent =
    | { type: "wall_bump", wall: string, x: number, y: number }
    | { type: "door_threshold", door: string }
    | { type: "entered_room", place: string, name: string }
    | { type: "left_room", place: string, name: string }
    | { type: "stopped" }                                  // the player stands still again
    | { type: "villager_walks", villager: string }         // sets off
    | { type: "villager_arrived", villager: string, mark: string } // on foot, or because a phase begins there
    | { type: "door_changed", door: string, open: boolean }
    | { type: "phase_started", phase: string, index: number, day: number }
    | { type: "phase_waiting" }                            // its sounds are not there yet
    | { type: "phase_failed", reason: LoadFailure }        // until retryPhase()
    | { type: "scene_interrupted", scene: string }
    | { type: "clue_discovered", clue: string, scene: string }
    | { type: "form_changed", visible: boolean };

export type SpatialEventHandler = (event: SpatialEvent) => void;

export type LoadFailure = "offline" | "unavailable";

// endregion

// region What a driver may do

export interface IInteractable {
    kind: "villager" | "door" | "thing";
    id: string;
    name: string;
    x: number;
    y: number;
    distance: number;
}

export interface IThingSpec {
    id: string;
    name: string;
    x: number;
    y: number;
}

export interface IViewport {
    width: number;
    height: number;
}

// Part of the world as seen from above, in the viewport's units, y pointing down.
export interface IExploreRegion {
    id: string;
    kind: "you" | "villager" | "door" | "window" | "wall" | "thing" | "place" | "landmark";
    label: string;
    x: number;
    y: number;
    width: number;
    height: number;
    target?: IWorldPoint; // where it is in the world
}

export interface ISpatialWorldController {
    walkForward(): void;
    walkTo(x: number, y: number): Promise<WalkOutcome>;
    stepBack(): void;
    stopWalking(): void;
    turnBy(degrees: number): void;
    setHeading(degrees: number): void;

    interactNearby(): Promise<void>;
    interactWith(id: string): Promise<void>; // walks there first if it is out of reach
    openMenu(): Promise<void>;
    say(text: string): void; // a few words over the scene, until the next gesture

    getExploreRegions(viewport: IViewport, view: "overview" | "local"): IExploreRegion[];
    describePosition(): string;
    getNearbyInteractables(): IInteractable[];

    readonly heading: number;
    readonly walking: boolean;
    readonly anyoneMoving: boolean;
}

export type WalkOutcome =
    | { reason: "arrived" }
    | { reason: "stopped" }
    | { reason: "blocked", wall: string }
    | { reason: "closed_door", door: string }; // the player stands in front of it

export interface ISpatialUxDriver<TInput = any> {
    readonly id: string;
    readonly name: string;
    readonly help: string[]; // how to move, one sentence each
    attach(controller: ISpatialWorldController): void;
    detach(): void;
    onInput(input: TInput): void | Promise<void>;
    onWorldEvent(event: SpatialEvent): void;
}

// endregion

// region What the framework needs from outside

// Timers that stop when the activity ends.
export interface ITimers {
    setTimeout(fn: () => void, ms: number): DeregisterFunction;
}

export interface IAssets {
    prefetch(patterns: string[]): Promise<void>;
    ensure(name: string, options?: { loadingSound?: boolean }): Promise<void>;
}

export type Synthesize = (text: string, options: ISynthesizeOptions) => Promise<IWorldClip>;

// endregion
