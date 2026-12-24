import voxmate, {DeregisterFunction, HapticSignal, IPlaneRegion, PlaneEvent} from "@voxmate/voxmate";
import {IExploreRegion, ISpatialUxDriver, ISpatialWorldController, ITimers, IViewport, TUNING} from "./types";

type View = "local" | "overview";

// Shaped like a phone, so that a step to the side is as long under the finger as a step ahead.
const MAP: IViewport = {width: 90, height: 180};
// Below the map, at the edge of the screen, where a finger finds it without searching.
const SWITCH_ID = "switch-view";
const SWITCH_HEIGHT = 20;

const TITLES: { [view in View]: string } = {local: "Around you", overview: "Overview"};
const OTHER: { [view in View]: View } = {local: "overview", overview: "local"};

const CUES: { [kind in IExploreRegion["kind"]]?: HapticSignal } = {
    wall: HapticSignal.WallBump, door: HapticSignal.DoorThreshold
};

function toPlaneRegion({id, kind, label, x, y, width, height}: IExploreRegion): IPlaneRegion {
    const haptic = CUES[kind];
    return {id, label, x, y, width, height, ...(haptic && {haptic})};
}

export class ExploratoryPlaneUx implements ISpatialUxDriver {

    readonly id = "touch";
    readonly name = "Touch map";
    readonly help = [
        "Slide one finger over the screen to feel and hear what is there. The top of the screen is north.",
        "Double-tap a place to walk there.",
        "Double-tap a person, a door or a thing to go there and use it.",
        "Double-tap yourself to stop.",
        "Double-tap the lower edge of the screen to change between what is around you and an overview of everything."
    ];

    private controller!: ISpatialWorldController;
    private view: View = "local";
    private layerId = "";
    private regions: IExploreRegion[] = [];
    private cancelRedraw: DeregisterFunction | null = null;

    constructor(private readonly timers: ITimers,
                private readonly preview: (region: IExploreRegion) => void = () => undefined,
                private readonly redrawMs: number = TUNING.mapRedrawMs) {
    }

    attach(controller: ISpatialWorldController) {
        this.controller = controller;
        this.show(this.look());
        if (controller.anyoneMoving)
            this.redrawSoon();
    }

    detach() {
        this.cancelRedraw?.();
        this.cancelRedraw = null;
        voxmate.ui.clearPlane(this.layerId);
    }

    // While the map is open, only a keyboard still sends swipes, and it has no finger to explore with.
    onInput() {
    }

    onWorldEvent() {
        this.redrawSoon();
    }

    private look(): IExploreRegion[] {
        return this.controller.getExploreRegions(MAP, this.view);
    }

    private show(regions: IExploreRegion[]) {
        this.regions = regions;
        this.layerId = voxmate.ui.showPlane({
            title: TITLES[this.view],
            viewport: {width: MAP.width, height: MAP.height + SWITCH_HEIGHT},
            claimTwoFingerSwipe: true,
            regions: [...regions.map(toPlaneRegion), {
                id: SWITCH_ID, label: TITLES[OTHER[this.view]],
                x: 0, y: MAP.height, width: MAP.width, height: SWITCH_HEIGHT
            }]
        }, event => this.onPlaneEvent(event));
    }

    // Goes on for as long as somebody moves, and shows them once more where they have stopped.
    private redrawSoon() {
        if (this.cancelRedraw)
            return;
        this.cancelRedraw = this.timers.setTimeout(() => {
            this.cancelRedraw = null;
            const regions = this.look();
            if (JSON.stringify(regions) !== JSON.stringify(this.regions))
                this.show(regions);
            if (this.controller.anyoneMoving)
                this.redrawSoon();
        }, this.redrawMs);
    }

    private onPlaneEvent(event: PlaneEvent) {
        switch (event.type) {
            case "hover":
                return this.hover(event.regionId);
            case "activate":
                return this.activate(event.regionId);
            case "twoFingerSwipe":
                if (event.gesture === "DoubleUp")
                    this.controller.say(this.controller.describePosition());
                else if (event.gesture === "DoubleDown")
                    this.run(this.controller.openMenu());
        }
    }

    private hover(id: string | null) {
        const region = this.regionCalled(id);
        if (region)
            this.preview(region);
    }

    private activate(id: string) {
        if (id === SWITCH_ID)
            return this.switchView();

        // Somebody can have walked off the map since the finger found them.
        const region = this.regionCalled(id);
        if (!region)
            return;

        // First, because a conversation that begins at once closes the map.
        this.redrawSoon();

        if (region.kind === "you")
            this.controller.stopWalking();
        else if (region.kind === "villager" || region.kind === "door" || region.kind === "thing")
            this.run(this.controller.interactWith(region.id));
        else if (region.target)
            this.run(this.controller.walkTo(region.target.x, region.target.y));
    }

    // Opens a new plane, because the title of one that is only replaced is not spoken.
    private switchView() {
        this.detach();
        this.view = OTHER[this.view];
        this.attach(this.controller);
    }

    private regionCalled(id: string | null): IExploreRegion | undefined {
        return this.regions.find(region => region.id === id);
    }

    // The engine ignores what a plane's handler returns, but a timer that throws ends the game.
    private run(action: Promise<unknown>) {
        action.catch(error => this.timers.setTimeout(() => {
            throw error;
        }, 0));
    }
}
