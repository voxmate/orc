import voxmate, {Gesture, HapticSignal, UserInput} from "@voxmate/voxmate";
import {directionOf} from "./bearings";
import {ISpatialUxDriver, ISpatialWorldController, TUNING} from "./types";

export const WALKING_HELP = [
    "Swipe up to walk. You keep walking until you stop or something is in the way.",
    "Swipe down to stop. When you are standing still, it takes a step back.",
    "Double-tap to talk to somebody next to you, or to use what is there."
];

// Up and down do the same in every driver that has no map.
export function walkBySwipe(controller: ISpatialWorldController, swipe: Gesture.Up | Gesture.Down) {
    if (swipe === Gesture.Up)
        controller.walkForward();
    else if (controller.walking)
        controller.stopWalking();
    else
        controller.stepBack();
}

export class SwipeTurnUx implements ISpatialUxDriver<UserInput> {

    readonly id = "swipe";
    readonly name = "Swipe to turn";
    readonly help = ["Swipe left or right to turn.", ...WALKING_HELP];

    private controller!: ISpatialWorldController;

    constructor(private readonly degrees: number = TUNING.turn) {
    }

    attach(controller: ISpatialWorldController) {
        this.controller = controller;
    }

    detach() {
    }

    onInput(input: UserInput) {
        if (input.kind !== "gesture")
            return;

        switch (input.gesture) {
            case Gesture.Left:
                return this.turn(-this.degrees);
            case Gesture.Right:
                return this.turn(this.degrees);
            case Gesture.Up:
            case Gesture.Down:
                return walkBySwipe(this.controller, input.gesture);
        }
    }

    onWorldEvent() {
    }

    // A player who walks hears the village turn. One who stands still may hear nothing but the fountain.
    private turn(degrees: number) {
        this.controller.turnBy(degrees);
        voxmate.audio.haptic(HapticSignal.Tick);
        if (!this.controller.walking)
            this.controller.say(directionOf(this.controller.heading));
    }
}
