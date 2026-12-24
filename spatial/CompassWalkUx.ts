import voxmate, {DeregisterFunction, Gesture, UserInput} from "@voxmate/voxmate";
import {wrapHeading} from "./bearings";
import {WALKING_HELP, walkBySwipe} from "./SwipeTurnUx";
import {ISpatialUxDriver, ISpatialWorldController, ITimers} from "./types";

// Readings waver by about this many degrees while the phone is held still.
const JITTER = 2;
const PATIENCE_MS = 3000;

const NOOP: DeregisterFunction = () => undefined;

function difference(from: number, to: number): number {
    const turned = Math.abs(to - from) % 360;
    return Math.min(turned, 360 - turned);
}

export class CompassWalkUx implements ISpatialUxDriver<UserInput> {

    readonly id = "compass";
    readonly name = "Turn with your phone";
    readonly help = ["Turn by moving your phone. The way it points is the way you face.", ...WALKING_HELP];

    private controller!: ISpatialWorldController;
    private stopWatching = NOOP;
    private stopWaiting = NOOP;
    private complained = false;

    // The phone's direction that was last passed on, and what has to be added to make it the player's.
    private azimuth: number | null = null;
    private offset = 0;

    constructor(private readonly timers: ITimers) {
    }

    attach(controller: ISpatialWorldController) {
        this.controller = controller;
        this.azimuth = null;
        this.stopWatching = voxmate.compass.watch(({azimuth}) => this.follow(azimuth));
        if (!this.complained)
            this.stopWaiting = this.timers.setTimeout(() => this.complain(), PATIENCE_MS);
    }

    detach() {
        this.stopWatching();
        this.stopWaiting();
    }

    onInput(input: UserInput) {
        if (input.kind !== "gesture")
            return;

        switch (input.gesture) {
            case Gesture.Left:
            case Gesture.Right:
                return this.controller.say("Turn by moving your phone.");
            case Gesture.Up:
            case Gesture.Down:
                return walkBySwipe(this.controller, input.gesture);
        }
    }

    onWorldEvent() {
    }

    private follow(azimuth: number) {
        this.stopWaiting();

        // However the phone is held at first, the village stays where it was.
        if (this.azimuth === null) {
            this.azimuth = azimuth;
            this.offset = this.controller.heading - azimuth;
            return;
        }

        if (difference(this.azimuth, azimuth) < JITTER)
            return;
        this.azimuth = azimuth;
        this.controller.setHeading(wrapHeading(azimuth + this.offset));
    }

    // A phone without a compass just never sends a reading.
    private complain() {
        this.complained = true;
        this.controller.say("Your phone does not say which way it points. You can choose another way to move in settings.");
    }
}
