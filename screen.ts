import voxmate, {Gesture, HapticSignal, IPlaneRegion, KeyKind, PlaneEvent, Sound, UserInput} from "@voxmate/voxmate";
import {Activity} from "./orc";

export interface IScreenPoint {
    x: number;
    y: number;
}

export type Press = () => string | void | Promise<string | void>;

export interface IPartOptions {
    name?: string;
    wide?: number;
    chosen?: boolean;
    disabled?: boolean;
    shaded?: boolean;
    strong?: boolean;
    sensitive?: boolean;
    showText?: string;
    quiet?: boolean;
    feel?: HapticSignal | "none";
    enter?: (at: IScreenPoint) => void;
    framed?: boolean;
}

export interface IKeyOptions extends IPartOptions {
    types?: string;
}

type PartKind = "button" | "key" | "text" | "picture";

export interface IPart extends IKeyOptions {
    kind: PartKind;
    text?: string;
    picture?: string;
    press?: Press;
}

export interface IRow {
    parts: IPart[];
    tall: number;
}

export interface IScreen {
    title?: string;
    rows: (IRow | IRow[] | IPart[])[];
    sensitive?: boolean;
    sideways?: boolean;
    speakAfterMs?: number;
    swipes?: boolean;
}

export const UNITS = 1000;
const LONGEST_NAME = 1024;

export function button(text: string, press: Press, options: IPartOptions = {}): IPart {
    return {...options, kind: "button", text, press};
}

export function key(text: string, press: Press, options: IKeyOptions = {}): IPart {
    return {types: [...text].length === 1 ? text : undefined, ...options, kind: "key", text, press};
}

export function text(words: string, options: IPartOptions = {}): IPart {
    return {strong: false, framed: false, ...options, kind: "text", text: words};
}

export function picture(source: string, description: string, options: IPartOptions = {}): IPart {
    return {...options, kind: "picture", picture: source, name: description};
}

export function row(parts: IPart[], tall: number = 1): IRow {
    return {parts, tall};
}

export function grid(columns: number, parts: IPart[], tall: number = 1): IRow[] {
    const rows: IRow[] = [];
    for (let start = 0; start < parts.length; start += columns)
        rows.push(row(parts.slice(start, start + columns), tall));
    return rows;
}

export function nameOf(part: IPart): string {
    const name = (part.name ?? part.text ?? "").trim();
    if (!name)
        throw new Error("Every part of a screen needs a name that can be spoken.");
    const state = [part.chosen && "chosen", part.disabled && "not available"].filter(word => word);
    return [name, ...state].join(", ").slice(0, LONGEST_NAME);
}

interface IPlacedPart {
    part: IPart;
    region: IPlaneRegion;
}

function toRows(screen: IScreen): IRow[] {
    return ([] as IRow[]).concat(...screen.rows.map(entry => {
        if (!Array.isArray(entry))
            return [entry];
        const [first] = entry as (IRow | IPart)[];
        return first && "parts" in first ? entry as IRow[] : [row(entry as IPart[])];
    })).filter(({parts}) => parts.length > 0);
}

function share(sizes: number[]): { start: number, size: number }[] {
    const total = sizes.reduce((sum, size) => sum + size, 0);
    let before = 0;
    return sizes.map(size => {
        const start = UNITS * before / total;
        before += size;
        return {start, size: UNITS * before / total - start};
    });
}

export function placeParts(screen: IScreen): IPlacedPart[] {
    const rows = toRows(screen);
    const heights = share(rows.map(({tall}) => tall));
    const placed: IPlacedPart[] = [];
    rows.forEach(({parts}, rowIndex) => {
        const widths = share(parts.map(({wide = 1}) => wide));
        parts.forEach((part, index) => placed.push({
            part, region: {
                id: `${rowIndex}.${index}`,
                x: widths[index].start,
                y: heights[rowIndex].start,
                width: widths[index].size,
                height: heights[rowIndex].size,
                ...describe(part, !!(part.sensitive ?? screen.sensitive)),
            }
        }));
    });
    return placed;
}

function describe(part: IPart, sensitive: boolean): Omit<IPlaneRegion, "id" | "x" | "y" | "width" | "height"> {
    const isPressable = !!part.press;
    const shown = part.showText ?? (part.kind === "key" && sensitive && !part.sensitive ? part.text : undefined);
    const feel = part.feel ?? (isPressable || part.kind === "picture" ? undefined : HapticSignal.Tick);
    const name = nameOf(part);
    return {
        label: name,
        ...(part.quiet && {quiet: true}),
        activation: part.kind === "key" ? "lift" : "doubleTap",
        component: {
            kind: looksLike(part), text: part.text, picture: part.picture, strong: part.strong ?? true,
            chosen: !!part.chosen, disabled: !!part.disabled, shaded: !!part.shaded
        },
        ...(part.types && !part.disabled && {types: part.types}),
        ...(sensitive && {sensitive}),
        ...(shown !== undefined && {showText: shown}),
        ...(feel && {haptic: feel}),
    };
}

function looksLike({kind, framed}: IPart): PartKind {
    if (kind === "picture" || framed === undefined)
        return kind;
    return framed ? "button" : "text";
}

function choicesOn(placed: IPlacedPart[]): string {
    return JSON.stringify(placed.filter(({part}) => part.press).map(({part, region}) => [region.id, part.text ?? part.name]));
}

function isLetterOrMove(ui: UserInput): boolean {
    return ui.kind === "keyPress" || ui.kind === "gesture" && (ui.gesture === Gesture.Down || ui.gesture === Gesture.Up);
}

interface IPressedPart {
    screen: string;
    press: number;
}

export class Screen {

    private placed: IPlacedPart[] = [];
    private layerId = "";
    private drawn = "";
    private currentId: string | null = null;
    private isSensitive = false;
    private pressCount = 0;
    private readonly presses = new Map<number, IPlacedPart>();

    constructor(private readonly activity: Activity, private readonly draw: () => IScreen) {
        activity.onEnd(() => this.hide());
        activity.onCovered(() => {
            const wasShown = !!this.layerId;
            this.hide();
            return () => {
                if (wasShown && activity.isActive)
                    this.show();
            };
        });
    }

    show() {
        const screen = this.draw();
        this.placed = placeParts(screen);
        this.isSensitive = !!screen.sensitive;
        const plane = {
            viewport: {width: UNITS, height: UNITS},
            swipes: screen.swipes ?? true,
            sideways: !!screen.sideways,
            speakAfterMs: screen.speakAfterMs ?? 0,
            regions: this.placed.map(({region}) => region),
        };
        const next = JSON.stringify(plane);
        if (this.layerId && next === this.drawn)
            return;
        this.drawn = next;
        const placed = this.placed;
        this.layerId = voxmate.ui.showPlane(
            {...plane, push: true, ...(this.layerId && {replaces: this.layerId})},
            event => this.onEvent(event, placed));
        if (!this.at(this.currentId))
            this.currentId = null;
    }

    hide() {
        if (this.layerId)
            voxmate.ui.clearPlane(this.layerId);
        this.layerId = "";
        this.drawn = "";
        this.presses.clear();
    }

    get current(): IPart | null {
        return this.at(this.currentId)?.part ?? null;
    }

    move(step: 1 | -1) {
        const size = this.placed.length;
        if (!size)
            return;
        const from = this.placed.findIndex(({region}) => region.id === this.currentId);
        let next = from < 0 && step < 0 ? size : from;
        let hasWrapped = false;
        for (let tried = 0; tried < size; ++tried) {
            next += step;
            if (next < 0 || next >= size) {
                next = (next + size) % size;
                hasWrapped = true;
            }
            const {disabled, press} = this.placed[next].part;
            if (!disabled && (from >= 0 || press))
                break;
        }
        if (hasWrapped)
            this.activity.sound(Sound.Separator);
        this.goTo(this.placed[next]);
    }

    readCurrent() {
        const placed = this.at(this.currentId);
        if (placed)
            this.goTo(placed);
    }

    moveAway() {
        this.currentId = null;
        if (this.layerId)
            voxmate.ui.moveTo(this.layerId, null);
    }

    async takes(ui: UserInput): Promise<boolean> {
        const placed = this.pressedBy(ui);
        if (!placed)
            return false;
        this.currentId = placed.region.id;
        await this.press(placed);
        return true;
    }

    async pressCurrent(): Promise<void> {
        const placed = this.at(this.currentId);
        if (placed)
            await this.press(placed);
        else
            this.move(1);
    }

    private async press({part, region}: IPlacedPart) {
        if (part.disabled || !part.press) {
            if (part.disabled)
                this.activity.sound(Sound.Bad);
            return this.readCurrent();
        }
        const choices = choicesOn(this.placed);
        const answer = await part.press();
        await this.activity.haltIfEnded();
        this.show();
        if (choicesOn(this.placed) !== choices)
            this.activity.takeInputsAfter(-1).filter(isLetterOrMove).forEach(ui => this.activity.input(ui));
        if (answer)
            return this.activity.setInterrupt(await this.activity.sayDynamicInfo(answer, {
                sensitive: this.isSensitive || !!part.sensitive
            }));
        const now = this.at(region.id);
        if (now && (part.kind === "button" || now.region.label !== region.label))
            this.goTo(now);
    }

    private pressedBy(ui: UserInput): IPlacedPart | undefined {
        if (ui.kind === "keyPress" && ui.keyKind === KeyKind.Regular)
            return this.placed.find(({part, region}) => !!region.types && part.types === ui.char)
                ?? this.placed.find(({part}) => !!part.types && part.types.toLowerCase() === ui.char.toLowerCase());
        const {screen, press} = (ui.kind === "object" && ui.object || {}) as Partial<IPressedPart>;
        if (screen !== this.layerId || press === undefined)
            return undefined;
        const placed = this.presses.get(press);
        this.presses.delete(press);
        return placed;
    }

    private at(id: string | null): IPlacedPart | undefined {
        return this.placed.find(({region}) => region.id === id);
    }

    private goTo({part, region}: IPlacedPart) {
        this.currentId = region.id;
        voxmate.ui.moveTo(this.layerId, region.id);
        part.enter?.({x: region.x + region.width / 2, y: region.y + region.height / 2});
    }

    private onEvent(event: PlaneEvent, placed: IPlacedPart[]) {
        if (event.type === "twoFingerSwipe")
            return;
        const touched = placed.find(({region}) => region.id === event.regionId);
        if (!touched)
            return;
        if (event.type === "hover") {
            this.currentId = touched.region.id;
            touched.part.enter?.(event);
            return;
        }
        this.presses.set(++this.pressCount, touched);
        voxmate.input.rejectObject(JSON.stringify({screen: this.layerId, press: this.pressCount} as IPressedPart));
    }
}
