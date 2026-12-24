import {beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {Gesture, ICompassReading, IPlaneRegion, KeyKind, Plane, PlaneEvent, UserInput, UserInputSource} from "@voxmate/voxmate";
import {CompassWalkUx} from "./CompassWalkUx";
import {ExploratoryPlaneUx} from "./ExploratoryPlaneUx";
import {SwipeTurnUx} from "./SwipeTurnUx";
import {IExploreRegion, IInteractable, ISpatialWorldController, ITimers, IViewport, WalkOutcome} from "./types";

type Call = [name: string, ...args: any[]];

class RecordingController implements ISpatialWorldController {

    calls: Call[] = [];

    heading = 0;
    walking = false;
    anyoneMoving = false;
    regions: IExploreRegion[] = [];
    onInteractWith: (id: string) => Promise<void> = async () => undefined;

    walkForward() {
        this.calls.push(["walkForward"]);
        this.walking = true;
    }

    async walkTo(x: number, y: number): Promise<WalkOutcome> {
        this.calls.push(["walkTo", x, y]);
        return {reason: "arrived"};
    }

    stepBack() {
        this.calls.push(["stepBack"]);
    }

    stopWalking() {
        this.calls.push(["stopWalking"]);
        this.walking = false;
    }

    turnBy(degrees: number) {
        this.calls.push(["turnBy", degrees]);
        this.heading = (this.heading + degrees + 360) % 360;
    }

    setHeading(degrees: number) {
        this.calls.push(["setHeading", degrees]);
        this.heading = degrees;
    }

    async interactNearby() {
        this.calls.push(["interactNearby"]);
    }

    async interactWith(id: string) {
        this.calls.push(["interactWith", id]);
        await this.onInteractWith(id);
    }

    async openMenu() {
        this.calls.push(["openMenu"]);
    }

    say(text: string) {
        this.calls.push(["say", text]);
    }

    getExploreRegions(_viewport: IViewport, view: "overview" | "local"): IExploreRegion[] {
        this.calls.push(["getExploreRegions", view]);
        return this.regions;
    }

    describePosition(): string {
        return "You are by the fountain.";
    }

    getNearbyInteractables(): IInteractable[] {
        return [];
    }

    // What it was asked to do, without the looks at the map.
    get deeds(): Call[] {
        return this.calls.filter(([name]) => name !== "getExploreRegions");
    }
}

const felt: string[] = [];
const failures: unknown[] = [];

const timers: ITimers = {
    setTimeout(fn, ms) {
        const handle = setTimeout(() => {
            try {
                fn();
            } catch (error) {
                failures.push(error);
            }
        }, ms);
        return () => clearTimeout(handle);
    }
};

function gesture(kind: Gesture): UserInput {
    return {kind: "gesture", gesture: kind, source: UserInputSource.Screen, sequence: 1, isInterrupt: false, origin: 0};
}

let controller: RecordingController;

beforeEach(() => {
    vi.useFakeTimers();
    felt.length = 0;
    failures.length = 0;
    controller = new RecordingController();
    engine.audio.haptic = (cue: string) => felt.push(cue);
});

describe("SwipeTurnUx", () => {

    function swipe(...gestures: Gesture[]) {
        const driver = new SwipeTurnUx();
        driver.attach(controller);
        for (const kind of gestures)
            driver.onInput(gesture(kind));
    }

    test("a swipe to the left turns by 45 degrees", () => {
        swipe(Gesture.Left);

        expect(controller.heading).toBe(315);
        expect(controller.deeds).toEqual([["turnBy", -45], ["say", "north-west"]]);
    });

    test("a swipe to the right turns and does not interact", () => {
        swipe(Gesture.Right);

        expect(controller.heading).toBe(45);
        expect(controller.deeds).toEqual([["turnBy", 45], ["say", "north-east"]]);
    });

    test("each turn can be felt", () => {
        swipe(Gesture.Right, Gesture.Right, Gesture.Left);

        expect(felt).toEqual(["tick", "tick", "tick"]);
    });

    test("a turn in the middle of a walk is not spoken", () => {
        swipe(Gesture.Up, Gesture.Right);

        expect(controller.deeds).toEqual([["walkForward"], ["turnBy", 45]]);
        expect(felt).toEqual(["tick"]);
    });

    test("every direction has its name", () => {
        swipe(...new Array(8).fill(Gesture.Right));

        const said = controller.deeds.filter(([name]) => name === "say").map(([, text]) => text);
        expect(said).toEqual([
            "north-east", "east", "south-east", "south", "south-west", "west", "north-west", "north"
        ]);
    });

    test("a heading just short of north is called north", () => {
        controller.heading = 310;

        swipe(Gesture.Right);

        expect(controller.heading).toBe(355);
        expect(controller.deeds).toContainEqual(["say", "north"]);
    });

    test("a swipe down stops a walk, and steps back from standing", () => {
        swipe(Gesture.Up, Gesture.Down, Gesture.Down);

        expect(controller.deeds).toEqual([["walkForward"], ["stopWalking"], ["stepBack"]]);
    });

    test("anything else does nothing", () => {
        swipe(Gesture.Poke, Gesture.DoubleLeft, Gesture.DoubleRight);
        const driver = new SwipeTurnUx();
        driver.attach(controller);
        driver.onInput({
            kind: "keyPress", char: "a", shift: false, keyKind: KeyKind.Regular, sequence: 1, isInterrupt: false, origin: 0
        });

        expect(controller.calls).toEqual([]);
    });
});

describe("CompassWalkUx", () => {

    const watchers = new Set<(reading: ICompassReading) => void>();
    let driver: CompassWalkUx;

    function point(...azimuths: number[]) {
        for (const azimuth of azimuths)
            for (const watcher of [...watchers])
                watcher({azimuth, accuracy: 3});
    }

    beforeEach(() => {
        watchers.clear();
        engine.compass = {
            watch(handler: (reading: ICompassReading) => void) {
                watchers.add(handler);
                return () => void watchers.delete(handler);
            }
        };
        driver = new CompassWalkUx(timers);
    });

    test("taking over does not turn the player, and after that the heading follows the phone", () => {
        controller.heading = 90;
        driver.attach(controller);

        point(0);
        expect(controller.heading).toBe(90);

        point(45);
        expect(controller.heading).toBe(135);
        driver.detach();
    });

    test("the heading goes round past north", () => {
        controller.heading = 10;
        driver.attach(controller);

        point(5, 350);
        expect(controller.heading).toBe(355);

        point(20);
        expect(controller.heading).toBe(25);
        driver.detach();
    });

    test("small wavering is ignored, also across north", () => {
        controller.heading = 90;
        driver.attach(controller);

        point(359.5, 0.5, 358, 0);

        expect(controller.deeds).toEqual([]);
        driver.detach();
    });

    test("a slow turn is not lost", () => {
        controller.heading = 90;
        driver.attach(controller);

        point(0, 1, 2, 3, 4);

        expect(controller.heading).toBe(94);
        driver.detach();
    });

    test("turning the phone while a menu is open does not turn the player", () => {
        driver.attach(controller);
        point(0, 90);
        driver.detach();

        point(180);
        driver.attach(controller);
        point(200);
        expect(controller.heading).toBe(90);

        point(210);
        expect(controller.heading).toBe(100);
        driver.detach();
    });

    test("a swipe to either side explains how to turn", () => {
        driver.attach(controller);

        driver.onInput(gesture(Gesture.Left));
        driver.onInput(gesture(Gesture.Right));

        expect(controller.deeds).toEqual([
            ["say", "Turn by moving your phone."], ["say", "Turn by moving your phone."]
        ]);
        driver.detach();
    });

    test("up and down walk, stop and step back", () => {
        driver.attach(controller);

        for (const kind of [Gesture.Up, Gesture.Down, Gesture.Down])
            driver.onInput(gesture(kind));

        expect(controller.deeds).toEqual([["walkForward"], ["stopWalking"], ["stepBack"]]);
        driver.detach();
    });

    test("a phone without a compass is mentioned once", async () => {
        driver.attach(controller);
        await vi.advanceTimersByTimeAsync(2999);
        expect(controller.deeds).toEqual([]);

        await vi.advanceTimersByTimeAsync(1);
        expect(controller.deeds).toEqual([["say", expect.stringContaining("settings")]]);

        driver.detach();
        driver.attach(controller);
        await vi.advanceTimersByTimeAsync(10000);
        expect(controller.deeds).toHaveLength(1);
        driver.detach();
    });

    test("a phone with a compass is left in peace", async () => {
        driver.attach(controller);
        point(0);
        await vi.advanceTimersByTimeAsync(10000);

        expect(controller.deeds).toEqual([]);
        driver.detach();
    });

    test("nothing goes on once it is detached", () => {
        driver.attach(controller);

        driver.detach();

        expect(watchers.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("ExploratoryPlaneUx", () => {

    // One layer, as long as nobody asks for more. It gets a new id each time it opens.
    class Screen {
        layer: { id: string, plane: Plane, handler: (event: PlaneEvent) => void } | null = null;
        spokenTitles: string[] = [];
        drawn = 0;
        private layers = 0;

        showPlane(plane: Plane, handler: (event: PlaneEvent) => void): string {
            if (!this.layer)
                this.spokenTitles.push(plane.title!);
            const id = this.layer?.id ?? `plane-${++this.layers}`;
            this.layer = {id, plane, handler};
            ++this.drawn;
            return id;
        }

        clearPlane(id: string): boolean {
            if (this.layer?.id !== id)
                return false;
            this.layer = null;
            return true;
        }

        region(id: string): IPlaneRegion {
            return this.layer!.plane.regions.find(region => region.id === id)!;
        }

        hover(regionId: string | null) {
            this.layer!.handler({type: "hover", layerId: this.layer!.id, regionId, label: null, x: 0, y: 0});
        }

        doubleTap(regionId: string) {
            this.layer!.handler({type: "activate", layerId: this.layer!.id, regionId, mode: "doubleTap", x: 0, y: 0});
        }

        swipe(gesture: "DoubleUp" | "DoubleDown" | "DoubleLeft") {
            this.layer!.handler({type: "twoFingerSwipe", layerId: this.layer!.id, gesture});
        }
    }

    const SWITCH = "switch-view";

    let screen: Screen;
    let previews: string[];
    let driver: ExploratoryPlaneUx;

    function region(kind: IExploreRegion["kind"], id: string, more: Partial<IExploreRegion> = {}): IExploreRegion {
        return {id, kind, label: id, x: 10, y: 20, width: 5, height: 5, ...more};
    }

    function moveMarta(x: number) {
        controller.regions = [region("villager", "marta", {x})];
    }

    beforeEach(() => {
        engine.ui = screen = new Screen();
        previews = [];
        controller.regions = [
            region("place", "tavern", {target: {x: -18, y: 12}}),
            region("wall", "tavern.north", {target: {x: -18, y: 16}}),
            region("door", "tavern.door"),
            region("window", "tavern.window", {target: {x: -18, y: 18}}),
            region("thing", "ledger"),
            region("villager", "marta"),
            region("you", "player")
        ];
        driver = new ExploratoryPlaneUx(timers, ({id}) => previews.push(id));
        driver.attach(controller);
    });

    test("the map opens with what is around the player and claims two-finger swipes", () => {
        const {plane} = screen.layer!;

        expect(controller.calls).toEqual([["getExploreRegions", "local"]]);
        expect(plane.claimTwoFingerSwipe).toBe(true);
        expect(screen.region("marta")).toEqual({id: "marta", label: "marta", x: 10, y: 20, width: 5, height: 5});
        expect(screen.spokenTitles).toEqual(["Around you"]);
        driver.detach();
    });

    test("walls and doors feel different from everything else", () => {
        const cues = screen.layer!.plane.regions.filter(({haptic}) => haptic).map(({id, haptic}) => [id, haptic]);

        expect(cues).toEqual([["tavern.north", "wall_bump"], ["tavern.door", "door_threshold"]]);
        driver.detach();
    });

    test("the lower edge is below the map and within the plane", () => {
        const {viewport} = screen.layer!.plane;
        const edge = screen.region(SWITCH);

        expect(edge.y + edge.height).toBe(viewport.height);
        expect([edge.x, edge.width]).toEqual([0, viewport.width]);
        driver.detach();
    });

    test("a finger that enters a region hears a preview of it", () => {
        screen.hover("tavern");
        screen.hover(null);
        screen.hover(SWITCH);
        screen.hover("marta");

        expect(previews).toEqual(["tavern", "marta"]);
        driver.detach();
    });

    test("a double-tap walks to places, windows and walls", () => {
        for (const id of ["tavern", "tavern.window", "tavern.north"])
            screen.doubleTap(id);

        expect(controller.deeds).toEqual([["walkTo", -18, 12], ["walkTo", -18, 18], ["walkTo", -18, 16]]);
        driver.detach();
    });

    test("a double-tap interacts with people, doors and things", () => {
        for (const id of ["marta", "tavern.door", "ledger"])
            screen.doubleTap(id);

        expect(controller.deeds).toEqual([
            ["interactWith", "marta"], ["interactWith", "tavern.door"], ["interactWith", "ledger"]
        ]);
        driver.detach();
    });

    test("a double-tap on yourself stops", () => {
        screen.doubleTap("player");

        expect(controller.deeds).toEqual([["stopWalking"]]);
        driver.detach();
    });

    test("a double-tap on somebody who has just left does nothing", () => {
        screen.doubleTap("garrick");

        expect(controller.deeds).toEqual([]);
        driver.detach();
    });

    test("two-finger swipes say the position and open the menu", () => {
        screen.swipe("DoubleUp");
        screen.swipe("DoubleDown");
        screen.swipe("DoubleLeft");

        expect(controller.deeds).toEqual([["say", "You are by the fountain."], ["openMenu"]]);
        driver.detach();
    });

    test("the lower edge switches to the overview and back, and each is announced", () => {
        expect(screen.region(SWITCH).label).toBe("Overview");

        screen.doubleTap(SWITCH);
        expect(screen.region(SWITCH).label).toBe("Around you");

        screen.doubleTap(SWITCH);
        expect(controller.calls.map(([, view]) => view)).toEqual(["local", "overview", "local"]);
        expect(screen.spokenTitles).toEqual(["Around you", "Overview", "Around you"]);
        driver.detach();
    });

    test("the overview is still there after a menu", () => {
        screen.doubleTap(SWITCH);

        driver.detach();
        driver.attach(controller);

        expect(screen.spokenTitles).toEqual(["Around you", "Overview", "Overview"]);
        driver.detach();
    });

    test("while somebody walks, the map is replaced four times a second on the same layer", async () => {
        const {id} = screen.layer!;
        controller.anyoneMoving = true;
        driver.onWorldEvent();

        for (let step = 1; step <= 8; ++step) {
            moveMarta(step);
            await vi.advanceTimersByTimeAsync(250);
            expect(screen.region("marta").x).toBe(step);
        }

        expect(screen.drawn).toBe(1 + 8);
        expect(screen.layer!.id).toBe(id);
        expect(screen.spokenTitles).toEqual(["Around you"]);
        expect(vi.getTimerCount()).toBe(1);
        driver.detach();
    });

    test("when everybody has stopped, they are shown once more and nothing ticks", async () => {
        controller.anyoneMoving = true;
        driver.onWorldEvent();
        await vi.advanceTimersByTimeAsync(250);

        controller.anyoneMoving = false;
        moveMarta(42);
        await vi.advanceTimersByTimeAsync(250);

        expect(screen.region("marta").x).toBe(42);
        expect(vi.getTimerCount()).toBe(0);
        driver.detach();
    });

    test("no timer runs while nobody moves", () => {
        expect(vi.getTimerCount()).toBe(0);
        driver.detach();
    });

    test("a map that opens while somebody walks follows them", async () => {
        driver.detach();
        controller.anyoneMoving = true;
        driver.attach(controller);

        moveMarta(33);
        await vi.advanceTimersByTimeAsync(250);

        expect(screen.region("marta").x).toBe(33);
        driver.detach();
    });

    test("a map that looks the same is not replaced", async () => {
        controller.anyoneMoving = true;
        driver.onWorldEvent();

        await vi.advanceTimersByTimeAsync(1000);

        expect(screen.drawn).toBe(1);
        driver.detach();
    });

    test("the walk that a double-tap begins shows on the map", async () => {
        screen.doubleTap("tavern");
        controller.anyoneMoving = true;
        controller.regions = [region("you", "player", {x: 50})];

        await vi.advanceTimersByTimeAsync(250);

        expect(screen.region("player").x).toBe(50);
        driver.detach();
    });

    test("detaching clears the plane and the timer", () => {
        controller.anyoneMoving = true;
        driver.onWorldEvent();

        driver.detach();

        expect(screen.layer).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    test("a conversation that begins at once leaves no map and no timer behind", () => {
        controller.onInteractWith = async () => driver.detach();

        screen.doubleTap("marta");

        expect(screen.layer).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    test("a failure behind a double-tap is not swallowed", async () => {
        const failure = new Error("the world has stopped");
        controller.onInteractWith = () => Promise.reject(failure);

        screen.doubleTap("marta");
        await vi.advanceTimersByTimeAsync(1000);

        expect(failures).toEqual([failure]);
        driver.detach();
    });
});
