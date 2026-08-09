import {Activity, IActivityConstructor, ItemName} from "./orc";
import voxmate, {Actor, IPrompt, UserInput, Sound} from "@voxmate/voxmate";
import {
    IActivityDeclaration,
    IPickVisitOptions,
    IPickVisitTitle,
    PickerBreakLoopToken,
    PickerGotoIndex,
    PickVisitActivity
} from "./pickers";

import {RollActivity} from "./RollActivity";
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


class RolodexIndirectActivity extends Activity {

    constructor(private readonly rolodexId: number, protected readonly activation: ActivateOptionAction) {
        super({isSubordinate: true});
    }

    async handleIndirection(): Promise<any> {
        if (this.activation == null)
            return undefined;
        return this.activation();
    }

    protected async run(): Promise<any> {
        try {
            return await this.handleIndirection();
        } catch (e) {

            if (e instanceof RolodexGotoToken) {
                if (e.id === this.rolodexId) {
                    throw new PickerGotoIndex(this.rolodexId, e.index);
                }
            }

            if (e instanceof RolodexUnwindToken) {
                if (e.id === this.rolodexId)
                    throw new PickerBreakLoopToken(e.id, e.value);
            }

            throw e;
        }
    }
}

class RolodexExpandIndirectActivity extends RolodexIndirectActivity {

    override async handleIndirection(): Promise<any> {
        if (this.activation == null)
            return undefined;
        this.sound(Sound.Expand);
        return this.activation();
    }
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

    expand(activation: AsyncAction): this {
        this.declaration.expandedActivity = RolodexExpandIndirectActivity;
        this.declaration.expandedParameters = [this.rolodexId, activation];
        this.hintSound = Sound.ExpandHint;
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
            await activity.say(spoken as any, {actor: actor});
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

    private addEntry(name: ExtendedNameType, activity: IActivityConstructor, params: any[]): RolodexEntryBuilder {
        const declaration: IActivityDeclaration = {
            name: "",
            activity: activity,
            parameters: params
        };
        return this._ring.admit(new RolodexEntryBuilder(this, this._ring, declaration, name));
    }

    private build(options: RolodexOptions = {}): Activity {

        if (this._ring.size === 0)
            return new RolodexNOOPActivity();

        const rolodexId = this.id;
        const that = this;

        const entries = this._ring.inRingOrder();
        const activityList = entries.map(entry => entry.declaration);

        const visitHandler = async function (_item: any, idx: number): Promise<UserInput | null> {
            return that.activity.asSayGroup(async () => {
                try {
                    await entries[idx].announce(that.activity, that._defaultActor);
                } catch (e) {
                    if (e instanceof RolodexGotoToken) {
                        if (e.id === rolodexId) {
                            throw new PickerGotoIndex(rolodexId, e.index);
                        }
                    } else {
                        throw e;
                    }
                }
            });
        };

        async function isItemHidden(declaration: IActivityDeclaration) {
            return entries[activityList.indexOf(declaration)].isHidden(that.activity);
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
                    if (e instanceof RolodexGotoToken) {
                        if (e.id === rolodexId) {
                            throw new PickerGotoIndex(rolodexId, e.index);
                        }
                    } else {
                        throw e;
                    }
                }
            };
            selection = wrapper as any;
        }

        if (activation === null) // Just a prompt
            return this.addEntry(selection, RolodexNOOPActivity, []);

        if (activation.prototype instanceof Activity)
            return this.addEntry(selection, activation as IActivityConstructor, []);

        // Must be ActivityAction
        return this.addEntry(selection, RolodexIndirectActivity, [this.id, activation]);
    }

    unwind(value: any = undefined): never {
        throw new RolodexUnwindToken(this.id, value);
    }

    async run(options: RolodexOptions = {}): Promise<any> {
        const activity = this.build(options);
        try {
            const returnValue = await this.activity.exec(activity) ?? options.defaultReturn;

            if (activity.outcome.kind !== "cancelled")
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
