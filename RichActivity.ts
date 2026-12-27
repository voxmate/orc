import {IStringEditFieldConfig, RollActivity} from "./RollActivity";
import {Activity, CascadeEnd, Sayable} from "./orc";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {
    AnyFunction,
    DeregisterFunction,
    KeyKind,
    KeyPressUserInput,
    QRCode,
    RecordingId,
    ResourceId,
    ScannedText,
    Sound,
    voxmate
} from "@voxmate/voxmate";
import {PickerRejectedInput} from "./pickers";
import {RolodexEntryBuilder} from "./rolodex";
import {AsyncTask} from "./types";
import {Message, MessageRecorder, MessageRecorderSettings} from "./recorder";

export type TaskQueueHandler<T> = (item: T) => void | Promise<void>

export type TaskQueueOwner = Pick<Activity, "setTimeout" | "isFlowControl">;

export class TaskQueue<TTask> {

    private _running = true;
    private _isBusy = false;
    private readonly _drained: ControllablePromise<void>[] = [];
    private readonly _taskQueue: TTask[] = [];
    private trap: ControllablePromise<boolean> = new ControllablePromise<boolean>();
    private _clearStartTimer: DeregisterFunction | null = null;

    constructor(readonly activity: TaskQueueOwner, readonly handler: TaskQueueHandler<TTask>) {
        this.setupTrap();
    }

    private setupTrap() {
        this.trap = new ControllablePromise<boolean>();
    }

    private springTrap() {
        this.trap.resolve(this._running);
    }

    private wrapTask(task: TTask): AnyFunction {
        return async () => {
            try {
                await this.handler(task);
            } catch (e) {

                if (this.activity.isFlowControl(e))
                    throw e;

                if (e == CascadeEnd) {
                    this.stop();
                    return;
                }

                let json = "";
                try {
                    json = JSON.stringify(e);
                } catch (e) {
                    json = "<NO REPR>";
                }

                console.error("Error in task queue: ", e, json, typeof e, (e as any).description);
            }
        };
    }

    start() {
        this._clearStartTimer = this.activity.setTimeout(async () => {
            this._clearStartTimer = null;
            while (this._running) {
                const execute = await this.trap;
                if (!execute) return;

                this._isBusy = true;
                try {
                    let task = this._taskQueue.shift();
                    while (task) {
                        if (this._running)
                            await this.wrapTask(task)();
                        task = this._taskQueue.shift();
                    }
                } finally {
                    this._isBusy = false;
                    this.releaseDrained();
                }

                if (this._running)
                    this.setupTrap();
            }
        });
    }

    stop() {
        this._running = false;
        this._clearStartTimer?.();
        this._clearStartTimer = null;
        this.springTrap();
        this.releaseDrained();
    }

    private releaseDrained() {
        for (const waiting of this._drained.splice(0))
            waiting.resolve();
    }

    async drained(): Promise<void> {
        if (!this._running || (this._taskQueue.length === 0 && !this._isBusy))
            return;

        const waiting = new ControllablePromise<void>();
        this._drained.push(waiting);
        await waiting;
    }

    enqueue(task: TTask) {
        this._taskQueue.push(task);
        this.springTrap();
    }
}

type FormFieldValidationResult = { error: string } | true | false
type FormFieldValidator = (value: string) => FormFieldValidationResult;

type FormFieldPresenter = { name: string, description?: string }

interface ITextFormFieldExtras extends IStringEditFieldConfig {
    readonly validators?: FormFieldValidator[];
    readonly useDialPad?: true | false;
    readonly presenter?: AsyncTask<string>;
    readonly minLength?: number;
}

type SelectOptions = { [key: string]: FormFieldPresenter | string }
type SelectFormField = { type: "select", options: SelectOptions } & FormFieldPresenter
type TextFormField = { type: "text", require: "yes" | "no" } & FormFieldPresenter & ITextFormFieldExtras

type FormFieldSpec = TextFormField | SelectFormField

interface IForm {
    prompt: Sayable;
    submitPrompt?: Sayable;
    fields: { [fieldName: string]: FormFieldSpec };
}

type FormResponse<Form extends IForm> = {
    [P in keyof Form["fields"]]:
    Form["fields"][P] extends infer Spec ?
        Spec extends { type: "text", require: infer Optional } ? Optional extends "no" ? string | undefined : string :
            Spec extends { type: "select", options: infer U } ? keyof U :
                never : never
}

function isValid(validation: FormFieldValidationResult) {
    if (!validation)
        return false;

    if (typeof validation == "object" && validation.error)
        return false;

    return true;
}

function isInvalid(validation: FormFieldValidationResult) {
    return !isValid(validation);
}

class FormActivity extends RollActivity {

    private responses: Record<string, any> = {};
    private readonly initialResponses: Record<string, any>;
    private currentField: string | null;

    constructor(private readonly form: IForm) {
        super({takesText: true});

        this.currentField = Object.keys(form.fields)[0] ?? null;

        for (let field in form.fields) {
            const spec = this.getFieldSpec(field);
            if (spec.type == "text") {
                this.responses[field] = spec.initialText ?? null;
            } else if (spec.type == "select") {
                this.responses[field] = null;
            }
        }
        this.initialResponses = {...this.responses};
    }

    private get hasUnsavedEntry(): boolean {
        return Object.keys(this.responses).some(field => this.responses[field] !== this.initialResponses[field]);
    }

    private async editFormField(field: string, typed: KeyPressUserInput | null = null) {
        const current = this.responses[field];
        const spec = this.getFieldSpec(field);

        if (spec.type == "text") {
            if (spec.useDialPad) {
                if (typed)
                    this.orchestrator.leaveUnused(typed);
                this.responses[field] = await this.editDialPadField(current, {
                    initial: spec.initialText ?? undefined,
                    maxInputLength: spec.maxLength ?? undefined,
                    sensitive: spec.sensitive
                });
            } else {
                this.responses[field] = await this.editField(current, {
                    typed: typed ?? undefined,
                    initialText: spec.initialText,
                    maxLength: spec.maxLength,
                    allowEmojiInput: spec.allowEmojiInput,
                    sensitive: spec.sensitive
                });
            }
        }
    }

    private async announceValidationError(field: string, validation: FormFieldValidationResult) {

        if (isValid(validation))
            return;

        const spec = this.getFieldSpec(field);
        let text = `${spec.name} is`;
        if (typeof validation === "object")
            text += " " + validation.error;
        else text += " invalid";
        await this.sayDynamicInfo(text);
    }

    private async announceFirstValidationError() {
        for (let field in this.form.fields) {
            const validation = this.validateField(field);
            if (isInvalid(validation)) {
                await this.announceValidationError(field, validation);
                return;
            }
        }
    }

    private async fillResponses(): Promise<boolean | undefined> {

        const fields = Object.keys(this.form.fields);

        while (this.isActive) {

            const dex = await this.roll();

            const options: RolodexEntryBuilder[] = [];
            const fieldAt = (position: number): string | undefined => fields[options.indexOf(dex.getStep(position)!)];

            for (let i = 0; i < fields.length; i++) {

                const field = fields[i];
                const spec = this.form.fields[field];

                const option = dex.add(async () => {

                    const value = this.responses[field];
                    const validation = this.validateField(field);

                    let empty = value === null;

                    if (spec.type == "text") {

                        let fieldShortDescriptor = "";
                        if (spec.require == "no")
                            fieldShortDescriptor += "Optional" + (empty ? " empty " : " ") + "text field";
                        else fieldShortDescriptor += "Required" + (empty ? " empty " : " ") + "text field";

                        if (empty) {
                            await this.sayDynamicContent(spec.name);
                        } else if (spec.sensitive) {
                            if (isInvalid(validation))
                                this.sound(Sound.Bad);
                            await this.sayDynamicContent(spec.name);
                            this.sound(Sound.SecretHint);
                            await this.announceValidationError(field, validation);
                        } else {

                            if (isInvalid(validation)) {
                                this.sound(Sound.Bad);
                                fieldShortDescriptor += " with invalid value";
                            }

                            if (spec.presenter) {
                                await spec.presenter(value);
                            } else {
                                await this.sayDynamicContent(value, {sensitive: true, showText: value});
                            }

                            await this.announceValidationError(field, validation);
                        }

                        if (empty) {
                            await this.sayDynamicInfo(fieldShortDescriptor);
                            await this.sayDynamicInfo("Swipe right to set");
                        } else if (spec.sensitive) {
                            await this.sayDynamicInfo(`Swipe right to read out loud${spec.require == "no" ? ", change or clear" : " or change"}`);
                        } else {

                            if (isValid(validation))
                                await this.sayDynamicInfo(spec.name);

                            if (spec.require == "no") {
                                await this.sayDynamicInfo("Swipe right to change or clear");
                            } else {
                                await this.sayDynamicInfo("Swipe right to change");
                            }
                        }

                        if (spec.description) {
                            await this.delay(1000);
                            await this.sayDynamicInfo(spec.description);
                        }

                    }

                    if (spec.type == "select") {

                        if (!empty) {
                            const option = spec.options[value];
                            if (typeof option == "string") {
                                await this.sayDynamicContent(option);
                            } else {
                                await this.sayDynamicContent(option.name);
                            }
                        }

                        await this.sayDynamicInfo(spec.name);
                        await this.sayDynamicInfo("Swipe left to select");
                    }

                }, async () => {

                    if (spec.type == "text") {
                        const value = this.responses[field];
                        let empty = value === null;
                        if (spec.sensitive && !empty) {
                            const clear = () => {
                                this.responses[field] = null;
                            };
                            await this.openSecretField(value, () => this.editFormField(field), spec.require == "no" ? clear : undefined);
                        } else if (spec.require == "no" && !empty) {
                            // Allow clearing of value
                            const editFieldDex = this.roll();
                            editFieldDex.add("Edit", async () => {
                                await this.editFormField(field);
                                return true;
                            });
                            editFieldDex.add("Clear", async () => {
                                this.responses[field] = null;
                                return true;
                            });
                            await editFieldDex.run();
                        } else {
                            await this.editFormField(field);
                        }
                    }

                    if (spec.type == "select") {
                        const selector = this.roll();
                        const keys = Object.keys(spec.options);
                        let page: RolodexEntryBuilder | null = null;
                        for (let key of keys) {
                            const option = spec.options[key];
                            const keyPage = selector.add(async () => {
                                if (typeof option == "string") {
                                    await this.sayDynamicContent(option);
                                } else {
                                    await this.sayDynamicContent(option.name);
                                    if (option.description)
                                        await this.sayDynamicInfo(option.description);
                                    await this.delay(1000);
                                    await this.sayDynamicInfo("Swipe right to set");
                                }
                            }, async () => {
                                this.responses[field] = key;
                                this.sound(Sound.Good);
                                selector.unwind();
                            });

                            if (this.responses[field] === key)
                                page = keyPage;
                        }

                        if (page != null)
                            selector.rotateIntoFocus(page);

                        await selector.run();
                    }
                });

                options.push(option);
            }

            dex.add(async () => {
                if (this.ready) {
                    this.sound(Sound.Good);
                    await this.sayDynamicInfo(this.form.submitPrompt ?? "Submit form");
                } else {
                    this.sound(Sound.Bad);
                    await this.announceFirstValidationError();
                }
            }, async () => {
                return this.ready || undefined;
            });

            if (this.currentField) {
                let idx = fields.indexOf(this.currentField);
                let option = options[idx];
                dex.rotateIntoFocus(option);
            }

            try {
                return await dex.run({
                    throwRejectedInput: true,
                    notifyMove: position => this.currentField = fieldAt(position) ?? this.currentField
                });
            } catch (e) {
                if (this.isFlowControl(e))
                    throw e;

                if (e instanceof PickerRejectedInput) {
                    if (e.ui && e.ui.kind == "keyPress") {
                        if (e.ui.keyKind === KeyKind.Escape)
                            return undefined;
                        if (e.ui.keyKind === KeyKind.Regular)
                            await this.editFormField(this.currentField!, e.ui);
                        else this.sound(Sound.EndContent);
                    }
                } else {
                    throw e;
                }
            }
        }
    }

    private getFieldSpec(field: string): FormFieldSpec {
        return this.form.fields[field];
    }

    private validateField(field: string): FormFieldValidationResult {
        const spec = this.getFieldSpec(field);
        const value = this.responses[field];

        if (spec.type == "text") {

            if (value === null) {

                if (spec.require == "no")
                    return true;

                return {error: "not set"};
            }

            if (spec.validators) {
                for (let validator of spec.validators) {
                    const validation = validator(value);
                    if (isInvalid(validation))
                        return validation;
                }
            }

            if (spec.minLength) {
                const minLength = spec.minLength;
                const validator = (s: string) => s.length < minLength ? {valid: false, error: "too short"} : true;
                const validation = validator(value);
                if (isInvalid(validation))
                    return validation;
            }
        }

        if (spec.type == "select") {
            if (value == null) {
                return {error: "not set"};
            }
        }

        return true;
    }

    private get ready(): boolean {
        for (let field in this.form.fields)
            if (isInvalid(this.validateField(field)))
                return false;
        return true;
    }

    protected override async run() {
        await this.sayUntilTyping(this.form.prompt);

        while (this.isActive) {
            if (await this.fillResponses())
                return this.responses;

            if (await this.mayLeave(this.hasUnsavedEntry))
                return undefined;
        }
    }
}

export abstract class RichActivity<T = any> extends RollActivity<T> {

    startTaskQueue<T>(handler: TaskQueueHandler<T>): TaskQueue<T> {
        const taskQueue = new TaskQueue(this, handler);

        this.onEnd(() => {
            taskQueue.stop();
        });

        taskQueue.start();

        return taskQueue;
    }

    async fillForm<TForm extends IForm>(form: TForm): Promise<FormResponse<TForm>> {
        const activity = new FormActivity(form);
        this.handKeysTo(activity);
        return await this.exec(activity);
    }

    async scanQRCode(): Promise<QRCode> {
        class ScanQRCodeActivity extends Activity<QRCode> {
            protected async run(): Promise<any> {
                const postId = await this.wrap(voxmate.system.billboard.show("Find A QR Code"));
                this.onEnd(async () => {
                    await this.wrap(voxmate.system.billboard.close(postId));
                });

                const code = await this.wrap(voxmate.vision.scanQRCode());
                if (code) {
                    this.sound(Sound.Good);
                    await this.sayInfo("Captured");
                }

                return code;
            }
        }

        return await this.exec(new ScanQRCodeActivity());
    }

    async scanText(): Promise<ScannedText> {
        class CaptureTextActivity extends RollActivity<ScannedText> {
            protected async run(): Promise<any> {
                await this.guardPermissions({"camera": "Voxmate needs your permission to scan text"});

                const postId = await this.wrap(voxmate.system.billboard.show("Find Text"));
                this.onEnd(async () => {
                    await this.wrap(voxmate.system.billboard.close(postId));
                });

                const text = await this.wrap(voxmate.vision.scanText());
                if (!text)
                    return;

                if (text)
                    this.sound(Sound.Good);

                return text;
            }
        }

        return await this.exec(new CaptureTextActivity());
    }

    async showImage(fileResourceId: ResourceId) {
        const ok = await this.wrap(voxmate.vision.showImage(fileResourceId));
        if (!ok) {
            this.sound(Sound.Bad);
            await this.sayDynamicInfo("Unable to open image");
        }
    }

    async getMessage(prompt: Sayable | undefined, settings: MessageRecorderSettings = {}): Promise<Message | undefined> {
        return await this.exec(new MessageRecorder(prompt, settings));
    }
}