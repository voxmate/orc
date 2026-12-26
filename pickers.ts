import {Actor, Gesture, GestureUserInput, HapticSignal, IPrompt, ISpeechOptions, UserInput, Sound} from "@voxmate/voxmate";
import {Activity, IActivityConstructor, ISayItem, ItemName, Sayable, ThunkActivity} from "./orc";

type Picked<T> = (item: T, by: UserInput | null) => Promise<any>

export type PickedItem<T> = { item: T, by: UserInput };

export type ILocalVisitor<T> = (item: T) => Promise<void>;

export type ActivityThunk = () => Activity;

export interface IItem {
    name: ItemName;
}

export interface IActivityDeclaration {
    run: ActivityThunk;
    expand?: ActivityThunk;
    doubleRight?: ActivityThunk;
    item?: any;
}

export interface IPickerConfig<T> {
    startingPosition?: number;

    infoPrompt?: (item: T, idx: number) => string | IPrompt;
    textPrompt?: (item: T, idx: number) => string | IPrompt | Promise<string> | Promise<IPrompt>;

    // Supersedes info and text prompts, and executes this function asSayGroup of Item
    sayGroup?: (item: T, idx: number) => Promise<UserInput | null>;

    speechSettings?: (item: T, idx: number) => ISpeechOptions;

    isDynamic?: boolean;
    isInfoDynamic?: boolean;
    isContentInformational?: boolean;

    help?: string;

    isItemHidden?: (t: T) => Promise<boolean>;

    breakRight?: boolean;
    breakKey?: number;          // Matchable Property for Control-Flow Exceptions
    autoskip?: boolean;         // Skips to the next option automatically. Ends at last option. Disabled by default.
    notifyMove?: (idx: number) => void;

    largeJumpStepSize?: number;
    throwRejectedInput?: boolean;
    upstreamRejectedInput?: Activity;
    disableHapticFeedback?: boolean;
}

export interface IPickVisitTitle {
    title: Sayable;
    actor: Actor;
}

export interface IPickVisitOptions<T> extends IPickerConfig<T> {
    paginateItems?: boolean;    // Automatically adds 1., 2. etc to items. Works only if infoPrompt isn't provided.
    implicitVisit?: boolean;    // Visits the option without swipe right. Disabled by default.
    title?: IPickVisitTitle;
}

async function resolveItemName(name: ItemName): Promise<string | IPrompt> {
    if (typeof name === "function") {
        return name();
    }
    return name;
}

function constructOptions<T>(options: IPickVisitOptions<T>): IPickerConfig<T> {

    let infoPrompt: ((item: T, idx: number) => string | IPrompt) | null = null;
    let textPrompt = (async (item: T) => await resolveItemName((item as any as IItem).name));

    if (options.paginateItems) {
        infoPrompt = (item, idx) => (idx + 1).toString();
    }

    return {
        scope: false,
        ...{
            "infoPrompt": infoPrompt,
            "textPrompt": textPrompt
        }, ...options
    } as any;
}

export class PickerRejectedInput {
    constructor(public readonly ui: UserInput) {
    }
}

type PickerStance = {
    largeStep: number;
    selects: boolean;
};

type PickerStep =
    | { kind: "step", by: number }
    | { kind: "reannounce" }
    | { kind: "select", by: UserInput }
    | { kind: "ignore" };

function classifyPickerInput(ui: UserInput | null, stance: PickerStance): PickerStep {

    if (!ui || ui.kind != "gesture")
        return {kind: "ignore"};

    switch (ui.gesture) {

        case Gesture.Down:
            return {kind: "step", by: 1};

        case Gesture.Up:
            return {kind: "step", by: -1};

        case Gesture.DoubleDown:
            return {kind: "step", by: stance.largeStep};

        case Gesture.DoubleUp:
            return {kind: "step", by: -stance.largeStep};

        case Gesture.Poke:
            return {kind: "reannounce"};

        case Gesture.Right:
        case Gesture.DoubleRight:
        case Gesture.DoubleTap:
            return stance.selects ? {kind: "select", by: ui} : {kind: "ignore"};

        default:
            console.log("Invalid Picker Input", JSON.stringify(ui));
            return {kind: "ignore"};
    }
}

function wrapIndex(index: number, length: number): number {

    if (length <= 0 || !Number.isFinite(index))
        return 0;

    const wrapped = Math.trunc(index) % length;
    return wrapped < 0 ? wrapped + length : wrapped;
}

function isGesture(ui: UserInput | null): ui is GestureUserInput {
    return !!ui && ui.kind == "gesture";
}

function locateItem<T>(items: T[], item: T, fallback: number): number {
    const found = items.indexOf(item);
    return found < 0 ? wrapIndex(fallback, items.length) : found;
}

export class PickOneActivity<T> extends Activity<T> {

    private named: unknown = undefined;

    constructor(protected readonly config: IPickerConfig<T>,
                protected readonly items: T[]) {
        super({isSubordinate: true, takesText: config.throwRejectedInput});
    }

    protected unwrapItem(item: any): any {
        return item;
    }

    private getActors(config: IPickerConfig<any>): [Actor, Actor] {

        let contentActor = Actor.DynamicContent;
        let dynamic = config.isDynamic;

        if (dynamic === undefined)
            dynamic = true;

        if (!dynamic) {
            contentActor = Actor.Content;
            if (config.isContentInformational) {
                contentActor = Actor.Informational;
            }
        } else if (config.isContentInformational) {
            contentActor = Actor.DynamicInformational;
        }

        let infoActor = Actor.Informational;
        if (config.isInfoDynamic)
            infoActor = Actor.DynamicInformational;

        return [infoActor, contentActor];
    }

    private makePrompt<T>(item: T, idx: number, config: IPickerConfig<T>): Promise<UserInput | null> {

        if (config.sayGroup)
            return config.sayGroup(item, idx);

        const that = this;

        async function itemNamePrompt() {

            const infof = config.infoPrompt || (() => null) as any;
            const promptf = config.textPrompt!;
            const optf = config.speechSettings || (() => ({})) as any;
            const [infoActor, contentActor] = that.getActors(config);

            const itemInfo = infof(item, idx);
            const itemText: string | IPrompt = await promptf(item, idx);
            const options = optf(item, idx);
            const sayings: ISayItem[] = [];


            let optfActor = options.actor || null;
            if (itemInfo) sayings.push({
                "text": itemInfo,
                "actor": optfActor || infoActor,
                options: options
            });

            if (itemText) sayings.push({
                "text": itemText,
                "actor": optfActor || contentActor,
                options: options
            });


            await that.sayMultiple(sayings, false);
        }

        return this.asSayGroup(itemNamePrompt);
    }

    protected forwardRejectedInput(ui: UserInput | null, config: IPickerConfig<any>) {

        if (!ui || ui.kind == "gesture")
            return;

        if (config.throwRejectedInput) {
            for (const later of this.takeInputsAfter(ui.sequence))
                this.rejectUI(later);
            throw new PickerRejectedInput(ui);
        }

        if (config.upstreamRejectedInput)
            config.upstreamRejectedInput.input(ui);
    }

    protected async pick<T>(items: T[], config: IPickerConfig<T>, picked: Picked<T> | null = null): Promise<PickedItem<T> | undefined> {

        const that = this;

        if (items.length === 0)
            return undefined;

        let idx = wrapIndex(config.startingPosition || 0, items.length);

        let isItemHidden = config.isItemHidden || async function () {
            return false;
        };

        const autoSkipInitial = config.autoskip || false;
        let autoSkip = autoSkipInitial;

        const stance: PickerStance = {
            largeStep: config.largeJumpStepSize ?? Math.min(15, Math.max(2, Math.floor(0.2 * items.length))),
            selects: picked == null || !!config.breakRight
        };

        function getItem(index: number): T {
            return that.unwrapItem(items[wrapIndex(index, items.length)]);
        }

        async function move(step: number): Promise<boolean> {

            let moveCount = 0;

            do {

                idx = wrapIndex(idx + step, items.length);

                // All items are hidden
                if (moveCount++ >= items.length)
                    return false;

                if (step == 0)
                    step = 1;

            } while (await isItemHidden(getItem(idx)));

            if (config.notifyMove)
                config.notifyMove(idx);

            return true;
        }

        async function next() {
            let moveCount = 0;
            while (await isItemHidden(getItem(idx))) {
                await move(1);
                if (moveCount++ >= items.length)
                    return false;
            }
            return true;
        }

        async function haptic() {

            if (config.disableHapticFeedback == true)
                return;

            const enableHapticFeedback = that.voxmateSettings?.enableHapticFeedbackOnMenuOptions;
            if (enableHapticFeedback)
                await that.haptic(HapticSignal.Tick);
        }

        async function autoskipForward(): Promise<boolean> {

            if (idx === items.length - 1)
                that.sound(Sound.EndContent);

            if (!await move(1))
                return false;

            if (idx == 0) {
                if (!await move(-1))
                    return false;
                autoSkip = false;
            }

            return await next();
        }

        if (!await next())
            return undefined;

        while (this.isActive) {

            if (picked)
                await picked(items[idx], null); //SIC, should forward ActivityDeclarae without destructure

            const isHandedBack = await this.orchestrator.everythingHandedBack();
            let ui = isHandedBack ? this.takeWaitingInput() : this.takeWaitingMove();

            if (!ui || this.named !== items[idx] && classifyPickerInput(ui, stance).kind === "select") {
                this.named = items[idx];
                ui = await this.makePrompt(getItem(idx), idx, config);
            }

            if (autoSkip && !isGesture(ui) && !await autoskipForward())
                return undefined;

            if (!ui && !autoSkip)
                ui = await this.get();

            this.forwardRejectedInput(ui, config);

            if (isGesture(ui))
                autoSkip = autoSkipInitial && ui.gesture == Gesture.Down;

            const step = classifyPickerInput(ui, stance);

            switch (step.kind) {

                case "step":
                    await haptic();
                    if (!await move(step.by))
                        return undefined;
                    break;

                case "reannounce":
                    if (!await move(0))
                        return undefined;
                    break;

                case "select":
                    return {item: items[idx], by: step.by};

                case "ignore":
                    break;
            }
        }

        return undefined;
    }

    protected async run(): Promise<T | null | undefined> {
        const picked = await this.pick(this.items, this.config);
        return picked?.item;
    }
}

export class PickerBreakLoopToken {
    constructor(public readonly breakKey: number, readonly breakValue: any | undefined) {
    }
}

export class PickerGotoIndex {
    constructor(public readonly breakKey: number, public readonly index: number) {

    }
}

export class PickVisitActivity extends PickOneActivity<IActivityDeclaration> {

    private static anonymousBreakKeys = 0;

    protected readonly breakKey: number = this.config.breakKey ?? --PickVisitActivity.anonymousBreakKeys;

    constructor(items: IActivityDeclaration[], private readonly options: IPickVisitOptions<IActivityDeclaration> = {}) {
        super(constructOptions(options), items);
    }

    breakLoop(value?: any): never {
        throw new PickerBreakLoopToken(this.breakKey, value);
    }

    protected async pickloop<T>(items: T[], config: IPickerConfig<T>, visit: Picked<T>, implicit: boolean = false) {

        let backOne = false;

        if (this.options.title) {
            const title = this.options.title;
            const ui = await this.say(title.title, {actor: title.actor});
            this.forwardRejectedInput(ui, config);
            if (ui != null && ui.kind == "gesture" && ui.gesture == Gesture.Up) {
                backOne = true;
            }
        }

        let idx = wrapIndex(config.startingPosition || 0, items.length);
        if (items.length > 0 && backOne) {
            idx = items.length - 1;
        }

        while (!this.ended) {
            try {

                config.startingPosition = idx;

                const picked = await this.pick(items, config, implicit ? visit : null);

                if (implicit)
                    return picked?.item;

                if (picked === undefined)
                    return null;

                idx = locateItem(items, picked.item, idx);
                if (config.notifyMove)
                    config.notifyMove(idx);

                const result = await visit(picked.item, picked.by);
                if (result !== undefined)
                    return result;

            } catch (e) {

                if (e instanceof PickerGotoIndex && e.breakKey === this.breakKey) {
                    idx = wrapIndex(e.index, items.length);
                    if (config.notifyMove)
                        config.notifyMove(idx);
                    continue;
                }

                if (e instanceof PickerBreakLoopToken && e.breakKey === this.breakKey)
                    return e.breakValue;

                throw e;
            }
        }

        return undefined;
    }

    protected override unwrapItem(item: IActivityDeclaration): any {
        return item.item !== undefined ? item.item : item;
    }

    protected override async run() {
        return await this.pickloop(this.items, this.config, async (item, by) => {

            const expanded = isGesture(by) && by.gesture == Gesture.DoubleTap;
            const doubleRight = isGesture(by) && by.gesture == Gesture.DoubleRight;
            const activate = (doubleRight && item.doubleRight)
                ? item.doubleRight
                : (expanded && item.expand)
                    ? item.expand
                    : item.run;

            return await this.exec(activate());
        }, !!this.options.implicitVisit);
    }
}

export class PickVisitItems<T extends IItem> extends PickVisitActivity {

    constructor(activity: IActivityConstructor, items: T[], options: IPickVisitOptions<T> = {}) {
        super(items.map(item => ({item: item, run: () => new activity(item)})),
            options as IPickVisitOptions<any>);
    }
}

export class PickVisitItemsLocal<T extends IItem> extends PickVisitActivity {

    constructor(items: T[], visitor: ILocalVisitor<T>, options: IPickVisitOptions<T> = {}) {
        super(items.map(item => ({
            item: item,
            run: () => new ThunkActivity(async () => await visitor(item), {isSubordinate: true, cascade: true})
        })), options as IPickVisitOptions<any>);
    }
}

