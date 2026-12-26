import {Activity, IActivityConstructor, ItemName, ThunkActivity} from "./orc";
import voxmate, {Actor, IPrompt, ISpeechOptions, UserInput, Sound} from "@voxmate/voxmate";
import {
    ActivityThunk,
    IActivityDeclaration,
    IPickVisitOptions,
    IPickVisitTitle,
    PickerBreakLoopToken,
    PickerGotoIndex,
    PickVisitActivity
} from "./pickers";

import {RollActivity, Secret} from "./RollActivity";
import {Action, AsyncAction} from "./types";

export type ConditionExpression = (this: Activity) => Promise<boolean>
export type ExtendedNameType = (() => Promise<void>) | ItemName;
export type ActivateOptionAction = Action | AsyncAction

class RolodexToken {
    constructor(public readonly id: number, public reason: string | IPrompt | undefined) {
    }
}

class RolodexUnwindToken extends RolodexToken {
    constructor(id: number, readonly value: any) {
        super(id, undefined);
    }
}

class RolodexGotoToken extends RolodexToken {
    constructor(id: number, readonly index: number) {
        super(id, undefined);
    }
}


function translateToken(rolodexId: number, e: any): never {

    if (e instanceof RolodexGotoToken && e.id === rolodexId)
        throw new PickerGotoIndex(rolodexId, e.index);

    if (e instanceof RolodexUnwindToken && e.id === rolodexId)
        throw new PickerBreakLoopToken(e.id, e.value);

    throw e;
}

function indirect(rolodexId: number, activation: ActivateOptionAction): ActivityThunk {

    async function translateTokens(): Promise<any> {
        try {
            return await activation();
        } catch (e) {
            translateToken(rolodexId, e);
        }
    }

    return () => new ThunkActivity(translateTokens);
}

class RolodexNOOPActivity extends Activity {
    protected async run(): Promise<void | undefined> {
        voxmate.audio.sound(Sound.EndContent);
    }
}

export interface RolodexOptions extends IPickVisitOptions<IActivityDeclaration> {
    defaultReturn?: any;
    haltReturn?: any;
    throwRejectedInput?: boolean,

    // Specifies a target activity for all rejected input of this picker
    upstreamRejectedInput?: Activity;
}

class Ring {

    origin = 0;

    private readonly entries: RolodexEntryBuilder[] = [];

    get size(): number {
        return this.entries.length;
    }

    admit(entry: RolodexEntryBuilder): RolodexEntryBuilder {
        this.entries.push(entry);
        return entry;
    }

    holds(entry: RolodexEntryBuilder): boolean {
        return this.entries[entry.slot] === entry;
    }

    positionOf(slot: number): number {
        return (slot - this.origin + this.size) % this.size;
    }

    at(position: number): RolodexEntryBuilder | null {
        if (position < 0 || position >= this.size)
            return null;
        return this.entries[(this.origin + position) % this.size];
    }

    inRingOrder(): RolodexEntryBuilder[] {
        const ordered: RolodexEntryBuilder[] = [];
        for (let position = 0; position < this.size; position++)
            ordered.push(this.at(position)!);
        return ordered;
    }
}

export class RolodexEntryBuilder {

    readonly slot: number;

    private condition: ConditionExpression | null = null;
    private hintSound: Sound | undefined = undefined;
    private hint: string | undefined = undefined;
    private _sayId: string | undefined = undefined;
    private _privacy: Pick<ISpeechOptions, "sensitive" | "showText"> = {};

    constructor(private readonly rolodex: Rolodex,
                private readonly ring: Ring,
                readonly declaration: IActivityDeclaration,
                private readonly nameFunction: ExtendedNameType | null) {
        this.slot = ring.size;
    }

    get rolodexId(): number {
        return this.rolodex.id;
    }

    get index(): number {
        return this.ring.positionOf(this.slot);
    }

    first(condition: boolean = true): this {
        if (condition)
            this.rolodex.rotateIntoFocus(this);
        return this;
    }

    showWhen(condition: ConditionExpression): this {
        this.condition = condition;
        return this;
    }

    sayId(id: string): this {
        this._sayId = id;
        return this;
    }

    /** The name is private, as for `say()`. Give it as `showText` too if the screen may show it. */
    sensitive(shown: {showText?: string} = {}): this {
        this._privacy = {sensitive: true, ...shown};
        return this;
    }

    expand(activation: AsyncAction): this & {reveals: never} {
        this.declaration.expand = indirect(this.rolodexId, async () => {
            voxmate.audio.sound(Sound.Expand);
            return activation();
        });
        this.hintSound = Sound.ExpandHint;
        return this as this & {reveals: never};
    }

    reveals(secret: Secret, options: {spell?: boolean} = {}): this & {expand: never} {
        this.declaration.run = indirect(this.rolodexId, () => this.rolodex.activity.sayAloud(secret, options));
        this.hintSound = Sound.SecretHint;
        this.hint = "Swipe right to read out loud.";
        return this as this & {expand: never};
    }

    onDoubleRight(activation: ActivateOptionAction): this {
        this.declaration.doubleRight = indirect(this.rolodexId, activation);
        return this;
    }

    goto(): never {
        throw new RolodexGotoToken(this.rolodex.id, this.index);
    }

    next() {
        if (this.rolodex.size > 1)
            this.rolodex.goto(this.index + 1);
    }

    async announce(activity: RollActivity, actor: Actor): Promise<void> {
        await this.speakName(activity, actor);
        if (this.hintSound)
            activity.sound(this.hintSound);
        if (this.hint) {
            await activity.delay(1000);
            await activity.sayDynamicInfo(this.hint);
        }
    }

    async isHidden(activity: RollActivity): Promise<boolean> {
        if (this.condition === null)
            return false;
        return !await this.condition.call(activity);
    }

    private async speakName(activity: RollActivity, actor: Actor): Promise<void> {

        const name = this.nameFunction;
        if (!name)
            return;

        const spoken = typeof name === "function" ? await name() : name;
        if (spoken === null || spoken === undefined)
            return;

        if (typeof spoken === "string" || typeof spoken === "object")
            await activity.say(spoken as any, {
                actor: actor,
                ...(this._sayId ? {sayId: this._sayId} : {}),
                ...this._privacy
            });
    }
}

type HaltHandler = (() => Promise<void>) | (() => void);

export class Rolodex {
    private static _rolodexIdGen = 1;

    readonly id = Rolodex._rolodexIdGen++;

    private readonly _ring = new Ring();
    private _defaultActor: Actor = Actor.DynamicContent;
    private _lastUserInputSequence = 0;
    private _title: IPickVisitTitle | undefined = undefined;
    private _haltHandler: HaltHandler | null = null;
    private _halted = false;

    private addEntry(name: ExtendedNameType, run: ActivityThunk): RolodexEntryBuilder {
        const declaration: IActivityDeclaration = {run: run};
        return this._ring.admit(new RolodexEntryBuilder(this, this._ring, declaration, name));
    }

    private build(options: RolodexOptions = {}): Activity {

        if (this._ring.size === 0)
            return new RolodexNOOPActivity();

        const rolodexId = this.id;
        const that = this;

        const entries = this._ring.inRingOrder();
        const activityList = entries.map(entry => entry.declaration);
        const entryOf = new Map<IActivityDeclaration, RolodexEntryBuilder>(
            entries.map(entry => [entry.declaration, entry] as [IActivityDeclaration, RolodexEntryBuilder]));

        const visitHandler = async function (_item: any, idx: number): Promise<UserInput | null> {
            return that.activity.asSayGroup(async () => {
                try {
                    await entries[idx].announce(that.activity, that._defaultActor);
                } catch (e) {
                    translateToken(rolodexId, e);
                }
            });
        };

        async function isItemHidden(declaration: IActivityDeclaration) {
            const entry = entryOf.get(declaration);
            return entry ? entry.isHidden(that.activity) : false;
        }

        const fullOptions: IPickVisitOptions<IActivityDeclaration> = {
            sayGroup: visitHandler,
            title: this._title,
            ...options,
            breakKey: this.id,
            isItemHidden: isItemHidden
        };

        return new PickVisitActivity(activityList, fullOptions);
    }

    constructor(readonly activity: RollActivity) {
    }

    get size(): number {
        return this._ring.size;
    }

    setActor(actor: Actor): this {
        this._defaultActor = actor;
        return this;
    }

    setTitle(title: string, actor: Actor = Actor.Informational): this {
        this._title = {title: title, actor: actor};
        return this;
    }

    add(selection: ExtendedNameType, activation: IActivityConstructor | AsyncAction | null = null): RolodexEntryBuilder {

        if (typeof selection === "function") {
            const rolodexId = this.id;
            const originalNameFunction = selection;
            const wrapper = async () => {
                try {
                    return await originalNameFunction();
                } catch (e) {
                    translateToken(rolodexId, e);
                }
            };
            selection = wrapper as any;
        }

        if (activation === null) // Just a prompt
            return this.addEntry(selection, () => new RolodexNOOPActivity());

        if (activation.prototype instanceof Activity) {
            const constructor = activation as IActivityConstructor;
            return this.addEntry(selection, () => new constructor());
        }

        // Must be ActivityAction
        return this.addEntry(selection, indirect(this.id, activation as AsyncAction));
    }

    unwind(value: any = undefined): never {
        throw new RolodexUnwindToken(this.id, value);
    }

    async run(options: RolodexOptions = {}): Promise<any> {
        const activity = this.build(options);
        try {
            const returnValue = await this.activity.exec(activity) ?? options.defaultReturn;

            const outcome = activity.outcome;
            if (outcome.kind !== "cancelled" || outcome.by === "cascade")
                return returnValue;

            this._halted = true;
            if (this._haltHandler)
                return await this._haltHandler();
            return options.haltReturn ?? returnValue;

        } catch (e) {
            if (e instanceof RolodexUnwindToken && e.id === this.id) {
                return e.value;
            } else {
                throw e;
            }
        } finally {
            this._lastUserInputSequence = activity.orchestrator.lastUserInputSequence;
        }
    }

    async runBlockingLeft(options: RolodexOptions = {}) {
        let exitSequenceNumber = -100;
        while (this.activity.isActive) {
            await this.run(options);
            const lastUISequenceNumber = this._lastUserInputSequence;
            if (exitSequenceNumber === lastUISequenceNumber - 1)
                break;
            exitSequenceNumber = lastUISequenceNumber;
            voxmate.audio.sound(Sound.Separator);
        }
    }

    rotateIntoFocus(option: RolodexEntryBuilder | null) {

        if (!option)
            throw Error("invalid option");

        if (this.id !== option.rolodexId || this._ring.size < 1)
            throw Error("Element not member of this Rolodex");

        if (!this._ring.holds(option))
            throw Error("Element not member of this Rolodex. Internal Error");

        this._ring.origin = option.slot;
    }

    async paginate(idx: number, total: number = -1, what: string = "") {
        await this.activity.paginate(idx, total, what);
    }

    goto(index: number) {
        this._ring.at(index % this.size)!.goto();
    }

    getStep(index: number): RolodexEntryBuilder | null {
        return this._ring.at(index);
    }

    onHalt(haltHandler: HaltHandler) {
        this._haltHandler = haltHandler;
    }

    get halted() {
        return this._halted;
    }
}
