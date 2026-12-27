import {
    Actor,
    AnyFunction,
    DeregisterFunction,
    EN,
    Gesture,
    HapticSignal,
    IAiRefusal,
    IAudioResult,
    IGeoLocation,
    IHttpResult,
    IPrompt,
    ISpeechOptions,
    IVoxmatePromise,
    IVoxmateSettings,
    KeyKind,
    KeyNumber,
    RecordingId,
    Sound,
    SpeechOptionsFor,
    UserInput,
    VoiceInputMode,
    voxmate,
    VoxmateFeature,
    VoxmatePermission
} from "@voxmate/voxmate";

import {ControllablePromise, toArray} from "@voxmate/voxmate/utility/common";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {IDict} from "@voxmate/voxmate/utility/types";
import {zoning} from "@voxmate/voxmate/utility/zone";
import {AsyncAction} from "./types";
import {HALT_SENTINEL, INPUT_REPLAY_TTL_MS, InputChannel, type InputClaim, isLetter, isMove, isPoke, isWayOut, lastOf, type Wanted} from "./InputChannel";
import {segmentClauses, STREAM_SEGMENT_MAX_CHARS} from "./sayStream";

const ORC_LS_NAMESPACE = "__voxmate_orc";
const NO_KEY_YET = -1 as KeyNumber;
const LONGEST_WAIT_OF_LETTERS_MS = 10_000;
const OWN_GESTURES = [Gesture.CircleClockwise];

class HttpError extends Error {
    constructor(readonly code: string) {
        super();
    }
}


// region Interfaces

const orchestrator = Symbol("orchestrator");
export const CascadeEnd = Symbol("Cascade End");
export const RestartOrc = Symbol("Restart Orchestrator");
const UnWrap = Symbol("UnWrap");

const NOOP = () => {
};

const LOADING_PROMPT: IPrompt = {[EN]: "Loading, please wait"};
const LOADING_ERROR_PROMPT: IPrompt = {[EN]: "An error has occurred while loading"};
const NO_CONTEXTUAL_HELP: IPrompt = {[EN]: "There's no contextual help available right now."};
export const UPDATE_VOXMATE_FIRST = "Please update Voxmate to open this app.";
const NO_VOICE_COMMANDS: IPrompt = {[EN]: "There are no voice commands available."};


export class IntrinsicError extends Error {
    constructor(readonly code: string) {
        super();
    }

    override toString() {
        return this.code;
    }

    override valueOf() {
        return this.code;
    }
}

const MISSING_PERMISSION_CODE = "missing-permission-";

export function isMissingPermission(err: IntrinsicError): null | VoxmatePermission {
    const code = err.code;
    if (typeof code !== "string" || !code.startsWith(MISSING_PERMISSION_CODE))
        return null;

    const permission = code.slice(MISSING_PERMISSION_CODE.length);
    return permission ? permission as VoxmatePermission : null;
}

// The engine mints a PermissionDeniedError when a voxlet reaches for a grant the user withheld.
// It is a plain Error subclass created inside the VM runtime, so a conforming engine is only
// held to its shape — the `name` tag and the `permission` field — not to a shared constructor
// identity that would not survive a second engine or a cross-scope throw.
export type PermissionDenial = { permission?: string };

export function isPermissionDenied(e: any): e is PermissionDenial {
    if (!e || typeof e !== "object") return false;
    return e.name === "PermissionDeniedError" ||
        (typeof e.permission === "string" && typeof e.message === "string" && e.message.startsWith("permission denied: "));
}

export function isAiRefused(e: any): e is IAiRefusal {
    return !!e && typeof e === "object" && e.name === "AiRefusedError" && typeof e.message === "string";
}

// The consent vocabulary: the same action phrases system:boot asks the grant question with, so
// the refusal names the action in the words the user answered.
const DENIED_ACTIONS: IDict<string> = {
    "microphone": "use the microphone",
    "camera": "use the camera",
    "location": "know where you are",
    "network": "use the internet",
    "unrestricted-network": "use the internet freely",
    "notifications": "send you notifications",
    "clipboard": "use the clipboard",
    "apps": "open other apps",
    "storage": "use the files on your device",
    "ai": "ask an AI",
    "voice-actor": "speak in character voices",
    "calls": "make phone calls",
    "contacts": "read your contacts",
    "browser": "use the built-in browser",
    "secret": "use your saved secret",
};

export function isSecretPermissionDenied(e: any): boolean {
    if (!isPermissionDenied(e)) return false;
    return typeof e.permission === "string" && (e.permission === "secret" || e.permission.startsWith("secret:"));
}

export function permissionDeniedSentence(e: PermissionDenial, isAskedAgainNextTime = false): string {
    let action: string;
    if (e.permission && e.permission.startsWith("secret:")) {
        const rest = e.permission.slice("secret:".length);
        const [secretName, host] = rest.split("@");
        action = host && secretName
            ? `use your ${secretName} secret for ${host}`
            : secretName
                ? `use your ${secretName} secret`
                : "use your saved secret";
    } else {
        action = (e.permission && DENIED_ACTIONS[e.permission]) || "do that";
    }
    const name = voxmate.system.reflection.getVoxletManifest().name?.trim();
    const refusal = `${name || "This app"} can't ${action} because you didn't allow it.`;
    return isAskedAgainNextTime ? `${refusal} Open ${name || "it"} again to be asked again.` : refusal;
}

interface Link {
    previous: Link | null;
    activity: Activity;
    stack: Activity[];
}

export interface IExtendedSpeechOptions extends ISpeechOptions {
    forwardInterrupt?: boolean; // Recycles Interrupts, effectively re-throwing it in the future on same VM.
    stream?: boolean; // Accepted for streaming say; streaming is driven by an AsyncIterable text, not this flag.
}

export type ExtendedSpeechOptionsFor<T> = SpeechOptionsFor<T, IExtendedSpeechOptions>;

const ORC_SAY_ID_PREFIX = "__orc::";

/**
 * Qualifies a non-empty `sayId` with the active ORC activity scope (`__orc::<scope>::<sayId>`).
 * Already-qualified `__orc::...` identifiers are returned verbatim without double-prefixing.
 */
export function qualifyOrcSayId(scope: string, sayId?: string): string | undefined {
    if (typeof sayId !== "string")
        return undefined;
    const trimmed = sayId.trim();
    if (trimmed.length === 0)
        return undefined;
    if (trimmed.startsWith(ORC_SAY_ID_PREFIX))
        return trimmed;
    const cleanScope = scope.trim().length > 0 ? scope.trim() : "Activity";
    return `${ORC_SAY_ID_PREFIX}${cleanScope}::${trimmed}`;
}

// A stream of incrementally-arriving text fragments (e.g. LLM tokens) spoken as clause-buffered
// speech. Passing one to say() switches it into streaming mode. See TokenStream / sayStream.ts.
export type TokenStream = AsyncIterable<string>;

function isTokenStream(text: Sayable | TokenStream): text is TokenStream {
    return typeof text === "object" && text !== null && typeof (text as any)[Symbol.asyncIterator] === "function";
}

export interface IActivityConstructor<T extends Activity = Activity> {
    new(...parameters: any[]): T;
}


export interface IService {

}

export interface IServiceConstructor<TActivity = Activity> {
    new(root: Activity): IService;

    inject: symbol;
}

export interface IActivityOptions {
    voiceInputMode?: VoiceInputMode;
    loadingPrompt?: string | IPrompt;
    loadingErrorPrompt?: string | IPrompt;

    isSubordinate?: boolean;
    freezeQuietly?: boolean;
    cascade?: boolean;
    takesText?: boolean;
}

export type SimpleSayable = string | IPrompt
export type Sayable = SimpleSayable | Promise<string> | Promise<IPrompt>

export type Maker<T> = () => T | Promise<T>
export type NameFunction = () => (Promise<string> | Promise<IPrompt>)
export type ItemName = Sayable | NameFunction

export interface ISayItem {
    text: Sayable;
    actor: Actor;
    options?: ISpeechOptions;
}

export interface ISayRequest {
    text: Sayable;
    options?: ISpeechOptions;
}


export class Exit {
    constructor(readonly code: number) {
    }
}

interface Context {
    activity: Activity;
    turn?: SayTurn;
}

class SayTurn {

    private settled = false;

    get isLive(): boolean {
        return !this.settled;
    }

    settle() {
        this.settled = true;
    }

    interruptWith(ui: UserInput): never {
        throw new GroupInterruptToken(this, ui);
    }

    ownsToken(e: unknown): e is GroupInterruptToken {
        return e instanceof GroupInterruptToken && e.turn === this;
    }
}

class GroupInterruptToken extends Error {
    constructor(readonly turn: SayTurn, readonly ui: UserInput) {
        super("Group Interrupt Token");
    }
}

interface ISymbolicInjection {
    symbol: symbol;
    value: any;
}

export type CancellableOperationResult<T> =
    { cancelled: false, result: T }
    | { cancelled: true }

let GlobalOrchestrator: Orchestrator | undefined = undefined;

export class MissingVoxmatePermission extends Error {
    constructor(readonly permission: VoxmatePermission) {
        super(`Missing Permission ${permission}`);
    }
}

export class Orchestrator {

    private chain: Link | null = null;

    private stopReading: DeregisterFunction | null = null;
    private unsubscribeFromEvents: DeregisterFunction | null = null;
    private fail = new ControllablePromise();

    private readonly zones = zoning<Context>();
    private readonly requiredFeatures: VoxmateFeature[] = ["beta-update-6"];
    private readonly injections: IDict = {};
    private readonly symbolicInjections: ISymbolicInjection[] = [];

    private _isNavigationSuspended = false;
    private _lastUserInputSequence = NO_KEY_YET;
    private _keysRead = 0;
    private _lastUserInput: UserInput | null = null;
    private _isReading = false;
    private _lookAgain: DeregisterFunction | null = null;
    private _latestShown = NO_KEY_YET;
    private _seenUpTo = NO_KEY_YET;
    private _putBackSince: KeyNumber | null = null;
    private _handedOn: {sequence: KeyNumber, at: number} | null = null;
    private _lastReadAt = 0;
    private _skips: KeyNumber | null = null;
    private readonly _usedForGood = new Set<KeyNumber>();
    private _speaksOnOver: Gesture[] = [];
    private _cutLine: ((by: UserInput) => void) | null = null;
    private _cameBackAt = 0;
    private _spokeAt = 0;

    private _voxmateSettings: IVoxmateSettings | undefined = undefined;
    private _voxletSettings: any = undefined;

    readonly environment = voxmate.environment.info();

    private async delegateActionToActivity(activity: Activity, action: (activity: Activity) => Promise<any>): Promise<any> {
        try {
            return await this.wrap({activity: activity}, () => action(activity));
        } catch (e) {
            activity.endWithError(e);
        }
    }

    private async delegateToManagingActivity(action: (activity: Activity) => Promise<any>): Promise<any> {

        if (!this.chain)
            return;

        const activity = this.getManagingActivity()!;
        return this.delegateActionToActivity(activity, action);
    }

    private async delegateToTopActivity(action: (activity: Activity) => Promise<any>): Promise<any> {

        if (!this.chain)
            return;

        const activity = this.getTopActivity()!;
        return this.delegateActionToActivity(activity, action);
    }

    private async invokeHelp() {
        await this.delegateToManagingActivity(async (activity) => {

            if (activity.isRunningHelp)
                return;

            activity.isRunningHelp = true;
            await activity.haltIfEnded();

            await activity.runSubActivityInIsolation(async () => {
                await activity.invokeHelp();
                activity.isRunningHelp = false;
            });

            activity.poke();
        });
    }

    private rejectObject(any: any | undefined): any | undefined {
        if (any)
            voxmate.input.rejectObject(JSON.stringify(any));
        return any;
    }

    private async handleRecording(recordingId: RecordingId) {
        const obj = await this.delegateToManagingActivity(async (activity) => {
            if (activity.voiceInputMode === VoiceInputMode.RecordInput)
                return await activity.onRecording(recordingId);
        });
        return this.rejectObject(obj);
    }

    private async handleCommand(command: string) {
        const obj = await this.delegateToManagingActivity(async (activity) => {
            const commandMode = activity.voiceInputMode === VoiceInputMode.CommandInput;
            const dictationMode = activity.voiceInputMode === VoiceInputMode.DictationInput;
            if (commandMode || dictationMode)
                return await activity.onVoiceCommand(command);
        });
        return this.rejectObject(obj);
    }

    private updateSettings(settings: IVoxmateSettings) {
        this._voxmateSettings = settings;
    }

    private beginMonitoringEvents() {

        voxmate.input.setGestureScopingIntent(OWN_GESTURES);
        voxmate.input.setCommandScopingIntent(true);
        voxmate.input.setRecordingScopingIntent(true);

        this.stopReading = voxmate.input.onKey(() => this.readNewKeys());

        this.unsubscribeFromEvents = voxmate.events.subscribe(event => {
            if (event.kind === "settings")
                this.updateSettings(event.settings);
        });

        this.resumeNavigation();
    }

    async handleSpecialUserInput(ui: UserInput | null): Promise<boolean> {

        if (!ui)
            return false;

        try {

            if (ui.kind == "gesture") {
                if (!this._isNavigationSuspended) {
                    if (ui.gesture === Gesture.DoubleLeft || ui.gesture === Gesture.Left) {
                        this.popTopActivity();
                        return true;
                    }
                }

                if (ui.gesture === Gesture.CircleClockwise) {
                    await this.invokeHelp();
                    return true;
                }
            }

            if (ui.kind == "recording") {
                await this.handleRecording(ui.recordingId);
                return true;
            }

            if (ui.kind == "command") {
                await this.handleCommand(ui.transcript);
                return true;
            }

            return false;

        } catch (e) {
            this.fail.reject(e);
        }

        return false;
    }

    readNewKeys() {
        this.showNewKeys();
        this.readOn(true);
        const top = this.getTopActivity();
        if (top?._keys.isBusy)
            return;
        const cutsShort = this.newKeyThatCutsALineShort();
        this._seenUpTo = this._latestShown;
        this._putBackSince = null;
        if (cutsShort)
            this._cutLine?.(cutsShort);
    }

    private whatIsNewIn(keys: UserInput[]): (ui: UserInput) => boolean {
        const handedOn = this._handedOn;
        const isStillNew = !!handedOn && Date.now() - handedOn.at < INPUT_REPLAY_TTL_MS && keys.some(ui => ui.sequence === handedOn.sequence);
        return ui => ui.sequence > this._seenUpTo
            || this._putBackSince !== null && ui.sequence >= this._putBackSince
            || isStillNew && ui.sequence >= handedOn.sequence;
    }

    private newKeyThatCutsALineShort(): UserInput | undefined {
        const screen = this.getTopActivity()?._keys;
        const keys = voxmate.input.keys(), isNew = this.whatIsNewIn(keys);
        return keys.find(ui => isNew(ui) && this.cutsALineShort(ui) && !!screen?.mayCutALine(ui));
    }

    private cutsALineShort(ui: UserInput): boolean {
        return ui.kind === "keyPress" || ui.kind === "object"
            || ui.kind === "gesture" && !isPoke(ui) && ![...OWN_GESTURES, ...this._speaksOnOver].includes(ui.gesture);
    }

    async playUntilCut(line: IVoxmatePromise<IAudioResult>, playing: Promise<IAudioResult>): Promise<IAudioResult> {
        const cut = new ControllablePromise<IAudioResult>();
        let isOver = false;
        const end = () => {
            isOver = true;
        };
        line.then(end, end);
        const cutLine = (by: UserInput) => {
            if (isOver)
                return;
            cut.resolve({playedToCompletion: false, interrupted: true, interruptionInput: by} as IAudioResult);
            line.cancel();
        };
        playing.catch(() => undefined);
        this._cutLine = cutLine;
        this._spokeAt = Date.now();
        const handedOn = this.newKeyThatCutsALineShort();
        if (handedOn && handedOn.sequence <= this._latestShown)
            cutLine(handedOn);
        try {
            return await Promise.race([playing, cut]);
        } finally {
            if (this._cutLine === cutLine)
                this._cutLine = null;
        }
    }

    comesBack() {
        this._cameBackAt = Date.now();
    }

    private get waitingKeys(): UserInput[] {
        const readsItself = this._spokeAt >= this._cameBackAt;
        return voxmate.input.keys().filter(ui => !isPoke(ui) || !readsItself || ui.origin > this._cameBackAt);
    }

    private showNewKeys() {
        for (const ui of voxmate.input.keys()) {
            if (ui.sequence <= this._latestShown) continue;
            this._latestShown = ui.sequence;
            this.getTopActivity()?._keys.show(ui);
        }
    }

    readOn(isAtRest: boolean = false) {
        if (this._isReading)
            return;
        this._isReading = true;
        try {
            let top = this.getTopActivity();
            while (top && !top._keys.isBusy && this.readNextFor(top, isAtRest))
                top = this.getTopActivity();
        } finally {
            this._isReading = false;
        }
        this.lookAgainForAWayOut();
    }

    private readNextFor(top: Activity, isAtRest: boolean): boolean {
        const {isAsking} = top._keys;
        if (isAsking)
            this.strikeWhatChoosesUnheard(top);
        const keys = this.waitingKeys;
        const wanted = top._keys.wants(keys, this.whatIsNewIn(keys), ui => isAtRest || isAsking ? this.wantedByEveryScreen(ui) : null)
            ?? (isAtRest ? this.wayOutThatWaitedTooLong(keys) : null);
        if (!wanted)
            return false;
        this.read(wanted.ui);
        if (wanted.isFinal)
            this._usedForGood.add(wanted.ui.sequence);
        wanted.hand();
        return true;
    }

    private wayOutThatWaitedTooLong(keys: UserInput[]): Wanted | null {
        const wayOut = keys.find(isWayOut);
        const waitedMs = Date.now() - (wayOut?.origin ?? Infinity);
        return wayOut && waitedMs >= INPUT_REPLAY_TTL_MS && waitedMs < 2 * INPUT_REPLAY_TTL_MS ? this.wantedByEveryScreen(wayOut) : null;
    }

    private lookAgainForAWayOut() {
        this._lookAgain?.();
        this._lookAgain = null;
        const wayOut = this._isNavigationSuspended ? undefined : voxmate.input.keys().find(isWayOut);
        const leftMs = wayOut ? wayOut.origin + INPUT_REPLAY_TTL_MS - Date.now() : 0;
        if (leftMs <= 0)
            return;
        const timer = setTimeout(() => this.readOn(true), leftMs);
        this._lookAgain = () => clearTimeout(timer);
    }

    private wantedByEveryScreen(ui: UserInput): Wanted | null {
        const isForAll = ui.kind === "recording" || ui.kind === "command"
            || ui.kind === "gesture" && ui.gesture === Gesture.CircleClockwise
            || !this._isNavigationSuspended && isWayOut(ui);
        return isForAll ? {ui, isFinal: true, hand: () => void this.handleSpecialUserInput(ui)} : null;
    }

    waitingFor(screen: Activity): UserInput[] {
        const keys = this.waitingKeys;
        return screen._keys.relevant(keys, this.whatIsNewIn(keys));
    }

    strikeWhatChoosesUnheard(screen: Activity) {
        const struck = screen._keys.lastChoiceBehindLetters(voxmate.input.keys());
        if (!struck)
            return;
        this.read(struck);
        voxmate.audio.haptic(HapticSignal.Tick);
    }

    get keysRead(): number {
        return this._keysRead;
    }

    read(ui: UserInput) {
        this._keysRead += voxmate.input.keys().filter(waiting => waiting.sequence <= ui.sequence).length;
        voxmate.input.read(ui.sequence);
        this.getTopActivity()?._keys.hasTaken();
        this._lastReadAt = Date.now();
        this._lastUserInput = ui;
        this._lastUserInputSequence = ui.sequence;
    }

    putBack(ui: UserInput) {
        if (this._usedForGood.has(ui.sequence))
            return;
        if (this._putBackSince === null || ui.sequence < this._putBackSince)
            this._putBackSince = ui.sequence;
        const waiting = voxmate.input.keys().length;
        voxmate.input.putBack(ui.sequence);
        this._keysRead -= voxmate.input.keys().length - waiting;
    }

    handOn(ui: UserInput) {
        if (this._handedOn?.sequence !== ui.sequence)
            this._handedOn = {sequence: ui.sequence, at: Date.now()};
        this.putBack(ui);
    }

    skipWith(ui: UserInput) {
        this.putBack(ui);
        this._skips = ui.sequence;
    }

    takeWhatSkips(): UserInput | null {
        const top = this.getTopActivity();
        const next = top && this.waitingFor(top)[0];
        if (!next || next.sequence !== this._skips)
            return null;
        this._skips = null;
        this.read(next);
        return next;
    }

    takeWhatCutALineShort(cutBy: UserInput): UserInput | null {
        const top = this.getTopActivity();
        const keys = this.waitingKeys;
        const ui = top?._keys.relevant(keys, this.whatIsNewIn(keys), cutBy)[0];
        if (!ui)
            return null;
        this.read(ui);
        return ui;
    }

    private strikeWhatWaitedTooLong() {
        const latest = Date.now() - LONGEST_WAIT_OF_LETTERS_MS;
        const keys = voxmate.input.keys(), isNew = this.whatIsNewIn(keys);
        const old = lastOf(keys.filter(ui => !isNew(ui) && Math.max(ui.origin, this._lastReadAt) < latest));
        if (old)
            this.read(old);
    }

    async useWhatCutALineShort(cutBy: UserInput | null | undefined): Promise<UserInput | null> {
        if (!cutBy)
            return null;
        const taken = this.takeWhatCutALineShort(cutBy);
        await this.handleSpecialUserInput(taken);
        return taken ?? (this._usedForGood.has(cutBy.sequence) ? cutBy : null);
    }

    strikeWhatWaits(madeBefore: number = Infinity): UserInput[] {
        const keys = voxmate.input.keys().filter(ui => ui.origin < madeBefore);
        const latest = lastOf(keys);
        if (latest)
            this.read(latest);
        return keys;
    }

    get latestKey(): KeyNumber {
        return lastOf(voxmate.input.keys())?.sequence ?? this._lastUserInputSequence;
    }

    inject(property: string, value: any): this {
        this.injections[property] = value;
        return this;
    }

    injectAs(symbol: symbol, value: any): this {
        this.injections[symbol as any] = value;
        this.symbolicInjections.push({symbol: symbol, value: value});
        return this;
    }

    async startWithServices<TActivity extends Activity>(root: IActivityConstructor<TActivity>,
                                                        ...services: IServiceConstructor<TActivity>[]) {

        this.zones.start();
        await this.updateVoxmateSettings();

        const activity = new root();

        for (let serviceConstructor of services) {
            await this.wrap({activity: activity}, async () => {
                const service = new serviceConstructor(activity);
                this.injectAs(serviceConstructor.inject, service);
            });
        }

        return await this.start(activity);
    }

    require(feature: VoxmateFeature): this {
        this.requiredFeatures.push(feature);
        return this;
    }

    private stopMonitoringInputs() {
        this.suspendNavigation();

        this.stopReading?.();
        this.stopReading = null;
        this._lookAgain?.();
        this._lookAgain = null;

        if (this.unsubscribeFromEvents)
            this.unsubscribeFromEvents();

        voxmate.input.setCommandScopingIntent(false);
        voxmate.input.setRecordingScopingIntent(false);
        voxmate.input.setGestureScopingIntent([]);
    }

    async speakingOnOver<T>(gestures: Gesture[], speak: () => Promise<T>): Promise<T> {
        voxmate.input.setGestureScopingIntent([...OWN_GESTURES, ...gestures]);
        this._speaksOnOver = gestures;
        try {
            return await speak();
        } finally {
            this._speaksOnOver = [];
            voxmate.input.setGestureScopingIntent(OWN_GESTURES);
        }
    }

    async start(ac: IActivityConstructor<any> | Activity): Promise<any> {

        if (typeof ac === "function")
            return await Promise.race([this.fail, this.runMainLoop(ac)]);

        return await this.start(class extends Activity {
            protected async run(): Promise<void | any> {
                return await this.exec(ac);
            }
        });
    }

    private hasFeature(feature: VoxmateFeature): boolean {
        return this.environment.features.indexOf(feature) !== -1;
    }

    private async runMainLoop(ac: IActivityConstructor): Promise<any> {

        if (GlobalOrchestrator)
            throw Error("Only one Orchestrator is allowed at a time");

        GlobalOrchestrator = this;

        let restart = true;
        let result = undefined;

        while (restart) {
            restart = false;

            try {
                this.zones.start();
                if (!this._voxmateSettings)
                    await this.updateVoxmateSettings();

                this.beginMonitoringEvents();

                for (let feature of this.requiredFeatures) {
                    if (!this.hasFeature(feature)) {
                        this.suspendNavigation();
                        await voxmate.audio.say(UPDATE_VOXMATE_FIRST);
                        return;
                    }
                }

                result = await this.exec(new ac(), false);

            } catch (e) {
                if (e instanceof Exit) {
                    if (e.code !== 0) {
                        console.error("Exited with code: " + e.code);
                    }
                } else throw e;
            } finally {
                this.zones.stop();
                this.stopMonitoringInputs();
                GlobalOrchestrator = undefined;
            }
        }

        return result;
    }

    private prepareActivity(activity: Activity) {

        const activityObject = activity as any;
        activityObject[orchestrator] = this;

        for (let injection in this.injections)
            if (this.injections.hasOwnProperty(injection))
                activityObject[injection] = this.injections[injection];

        for (let si of this.symbolicInjections)
            activityObject[si.symbol] = si.value;
    }

    private popTopActivity() {

        const chain = this.chain;

        if (!chain)
            return;

        if (chain.stack.length) {
            let idx = chain.stack.length;
            let cascade;
            do {
                const activity = chain.stack[--idx];
                cascade = !!activity.activityOptions.cascade;
                activity.cancel();
            } while (cascade && idx > 0);

        } else {
            chain.activity.cancel();
        }
    }

    private startAndRunActivityToCompletion(activity: Activity): Promise<any | null | undefined> {
        return new Promise<any>((resolve, reject) => {
            activity.endPromise.then(resolve);
            activity.start().then(resolve, reject);
        });
    }

    async exec(activity: Activity, managing: boolean): Promise<any> {

        await this.prepareActivity(activity);

        managing = !this.chain || managing;
        if (activity._keys.takesText && this.getTopActivity()?._keys.takesText === false)
            this.strikeWhatWaitedTooLong();

        if (managing) {
            this.chain = {activity: activity, previous: this.chain, stack: []};
            voxmate.input.setVoiceInputMode(activity.voiceInputMode);
        } else this.chain!.stack.push(activity);
        activity._keys.comesToTheTop(this.latestKey);

        let result = null;
        let error = null;

        try {
            result = await this.zones.wrap({activity: activity}, () => this.startAndRunActivityToCompletion(activity));
        } catch (e) {

            const permission = e instanceof IntrinsicError ? isMissingPermission(e) : null;

            if (e instanceof MissingVoxmatePermission) {
                result = null;
            } else if (permission) {

                voxmate.system.telemetry.error(`Missing permission ${permission}`);
                await this.exec(new class extends Activity {
                    protected async run() {
                        this.sound(Sound.Bad);
                        await this.sayDynamicInfo(`Voxmate is missing ${permission} permission. Please enable it in Permission Settings.`);
                    }
                }, true);

            } else if (isPermissionDenied(e) || isAiRefused(e)) {

                // The class backstop behind the gated call sites: a denial that nobody caught
                // ends the activity with a spoken sentence instead of killing the VM.
                if (isPermissionDenied(e))
                    voxmate.system.telemetry.error(`Denied grant ${e.permission}`);
                const sentence = isAiRefused(e) ? e.message : permissionDeniedSentence(e);
                await this.exec(new class extends Activity {
                    protected async run() {
                        this.sound(Sound.Bad);
                        await this.sayDynamicInfo(sentence);
                    }
                }, true);

            } else {
                error = e;
            }
        }

        activity.concludeWith(error, result);

        const outcome = activity.outcome;
        if (outcome.kind === "failed")
            error = outcome.error;

        if (managing) {

            for (let activity of this.chain!.stack)
                activity.cancel("cascade");

            this.chain = this.chain!.previous;

            if (this.chain)
                voxmate.input.setVoiceInputMode(this.chain.activity.voiceInputMode);

        } else {
            removeArrayElement(this.chain!.stack, activity);
        }
        this.readOn();

        if (error)
            throw error;

        return result;
    }

    private getTopActivityOf(link: Link | null): Activity | null {
        if (!link) return null;

        const stack = link.stack;
        if (stack.length)
            return stack[stack.length - 1];

        return link.activity;
    }

    private walk(predicate: (activity: Activity) => Boolean): Activity | undefined {
        let node = this.chain;

        while (node) {
            for (let i = node.stack.length - 1; i >= 0; --i)
                if (predicate(node.stack[i]))
                    return node.stack[i];

            if (predicate(node.activity))
                return node.activity;

            node = node.previous;
        }

        return undefined;
    }

    private findLink(reference: Activity): Link | null {

        let link = this.chain;

        while (link) {
            if (link.activity === reference)
                return link;

            for (let activity of link.stack)
                if (activity === reference)
                    return link;

            link = link.previous;
        }

        return null;
    }

    getTopActivity(reference: Activity | null = null): Activity | null {

        let link = this.chain;
        if (reference)
            link = this.findLink(reference);

        return this.getTopActivityOf(link);
    }

    getManagingActivity(reference: Activity | null = null): Activity | null {

        let link = this.chain;
        if (reference)
            link = this.findLink(reference);

        return link?.activity ?? null;
    }

    hasActivity(ac: IActivityConstructor) {
        return this.walk((a) => a instanceof ac) !== undefined;
    }

    isAttached(target: Activity): boolean {
        return this.walk(a => a === target) !== undefined;
    }

    getActivitiesAbove(target: Activity): Activity[] {

        const above: Activity[] = [];

        if (!this.isAttached(target))
            return above;

        let node = this.chain;
        while (node) {
            for (let i = node.stack.length - 1; i >= 0; --i) {
                const activity = node.stack[i];
                if (activity === target)
                    return above;

                above.push(activity);
            }

            if (node.activity === target)
                return above;

            above.push(node.activity);
            node = node.previous;
        }

        return above;
    }

    get isNavigationSuspended(): boolean {
        return this._isNavigationSuspended;
    }

    get lastUserInputSequence(): KeyNumber {
        return this._lastUserInputSequence;
    }

    get lastUI(): UserInput | null {
        return this._lastUserInput;
    }

    get voxmateSettings(): IVoxmateSettings | undefined {
        return this._voxmateSettings;
    }

    async updateVoxmateSettings() {
        this._voxmateSettings = await voxmate.settings.getVoxmateSettings();
    }

    async getVoxletSettings(refresh: boolean): Promise<any> {
        if (!this._voxletSettings || refresh)
            this._voxletSettings = await this.wrap(this.getContext(), () => voxmate.settings.getVoxletSettings());
        return this._voxletSettings;
    }

    suspendNavigation() {
        this._isNavigationSuspended = true;
    }

    resumeNavigation() {
        this._isNavigationSuspended = false;
    }

    getContext(): Context {
        return this.zones.context;
    }

    wrap<T>(context: Context, fn: AnyFunction<T>): Promise<T> {
        return this.zones.wrap(context, fn);
    }

    static get global() {
        return GlobalOrchestrator;
    }

    interrupt(obj: any) {
        const activity = this.getManagingActivity();
        if (activity)
            activity.endWithError(obj);
    }
}

class ActivityHaltSentinel {
    constructor(readonly activity: Activity, readonly value: any) {
    }
}

function isAncestorUnwind(error: any, activity: Activity): boolean {
    return error instanceof ActivityHaltSentinel && error.activity !== activity;
}

export type CancelCause = "halt" | "navigation" | "cascade";

export type SettledOutcome<T> =
    | { readonly kind: "returned", readonly value: T | undefined }
    | { readonly kind: "cancelled", readonly by: CancelCause, readonly value?: any }
    | { readonly kind: "failed", readonly error: any };

export type Outcome<T> = { readonly kind: "running" } | SettledOutcome<T>;

const RUNNING: Outcome<any> = {kind: "running"};

function unwindsItsOwnStack<T>(outcome: SettledOutcome<T>): boolean {
    return outcome.kind === "cancelled" && outcome.by === "halt";
}

function settledValueOf<T>(outcome: SettledOutcome<T>): T | undefined {
    return outcome.kind === "failed" ? undefined : outcome.value;
}

function outcomeOfThrow<T>(err: any, activity: Activity): SettledOutcome<T> | null {

    if (err == null || err === UnWrap)
        return null;

    if (err instanceof ActivityHaltSentinel)
        return err.activity === activity ? {kind: "cancelled", by: "halt", value: err.value} : null;

    return {kind: "failed", error: err};
}

function outcomeAtBoundary<T>(err: any, activity: Activity, result: T | undefined): SettledOutcome<T> {

    if (isAncestorUnwind(err, activity))
        return {kind: "cancelled", by: "cascade"};

    return outcomeOfThrow<T>(err, activity) ?? {kind: "returned", value: result};
}

export class CooldownCounter {

    private _counter: number = 0;
    private _clear: DeregisterFunction | null = null;

    constructor(private readonly activity: Activity, private readonly timeout: number) {

    }

    get counter() {
        return this._counter;
    }

    trigger(): number {
        if (this._clear)
            this._clear();
        this._clear = this.activity.setTimeout(() => {
            this._counter = 0;
            this._clear = null;
        }, this.timeout);
        return ++this._counter;
    }
}

type InputLease = {
    readonly promise: Promise<UserInput>;
    awaitWithin(duration: number): Promise<UserInput | null>;
    commit(taken: UserInput): void;
    abandon(): void;
};

export abstract class Activity<T = any> {

    private readonly _loadingPrompt: string | IPrompt;
    private readonly _loadingErrorPrompt: string | IPrompt;
    private readonly _freezeQuietly: boolean;
    private readonly _promises: IVoxmatePromise<any>[] = [];
    private readonly _holds: DeregisterFunction[] = [];
    private readonly _ends: DeregisterFunction[] = [];
    private readonly _covers: (() => () => void)[] = [];

    private _outcome: Outcome<T> = RUNNING;
    private readonly _endPromise = new ControllablePromise<any>();

    readonly _keys: InputChannel;

    readonly isSubordinate: boolean;
    readonly voiceInputMode: VoiceInputMode = VoiceInputMode.NoInput;
    readonly activityOptions: IActivityOptions;

    private static freezing = false;

    isRunningHelp = false;

    constructor(options: IActivityOptions = {}) {

        this._endPromise.then(() => {
            for (let fn of this._ends) {
                try {
                    fn();
                } catch (e) {

                }
            }
            this._ends.length = 0;
        });

        this.activityOptions = options;
        this.voiceInputMode = options.voiceInputMode || VoiceInputMode.NoInput;
        this._loadingPrompt = options.loadingPrompt || LOADING_PROMPT;
        this._loadingErrorPrompt = options.loadingErrorPrompt || LOADING_ERROR_PROMPT;
        this.isSubordinate = !!options.isSubordinate;
        this._freezeQuietly = !!options.freezeQuietly;
        this._keys = new InputChannel(ui => this.orchestrator.putBack(ui), options.takesText);
    }

    get isSimulator() {
        return this.orchestrator.environment.device.platform === "simulator";
    }

    get orchestrator(): Orchestrator {
        return GlobalOrchestrator!;
    }

    async exec<Q>(activity: Activity<Q>): Promise<Q> {

        const newContext = !activity.isSubordinate;

        let suspendNavigationAfterExecute = false;
        if (this.orchestrator.isNavigationSuspended) {
            this.orchestrator.resumeNavigation();
            suspendNavigationAfterExecute = true;
        }

        const uncovers = this._covers.map(cover => cover());

        try {
            return await this.orchestrator.exec(activity as any, newContext);
        } catch (e) {
            throw e;

        } finally {
            if (suspendNavigationAfterExecute)
                this.orchestrator.suspendNavigation();
            for (const uncover of uncovers)
                uncover();
        }
    }

    onCovered(cover: () => () => void) {
        this._covers.push(cover);
    }

    /*
        Run this function when activity ends.
        Guaranteed (bugs not withstanding) to run the function even if the activity ends with an exception.
     */
    onEnd(fn: () => any): DeregisterFunction {
        const fnw = () => {
            fn();
        };
        this._ends.push(fnw);

        return () => {
            if (this.isActive)
                removeArrayElement(this._ends, fnw);
        };
    }

    race<T>(...promises: Promise<T>[]): Promise<T> {
        return this.wrapAny(Promise.race(promises));
    }

    async haltIfEnded() {
        if (this.ended)
            this.halt();

        const context = this.orchestrator.getContext();
        if (context && context.activity.ended)
            context.activity.halt();
    }

    protected async wrapAny<T>(promise: Promise<T>, hold: boolean = true): Promise<T> {

        Promise.resolve(promise).catch(() => undefined);
        await this.haltIfEnded();

        let release: DeregisterFunction | null = null;

        if (hold) {
            release = voxmate.task.hold();
            this._holds.push(release);
        }

        let cleared = false;
        const clearHold = () => {
            if (hold && !cleared) {
                cleared = true;
                try {
                    release!();
                } catch (e) {
                    console.error("RELEASE ERROR", e);
                } finally {
                    removeArrayElement(this._holds, release as any);
                }
            }
        };

        try {
            const result = await promise;
            await this.haltIfEnded();
            return result;
        } finally {
            clearHold();
        }
    }

    isFlowControl(e: any) {
        if (e === UnWrap) return true;
        if (e instanceof ActivityHaltSentinel) return true;
        return false;
    }

    async wrap<T>(promise: IVoxmatePromise<T>): Promise<T> {
        await this.haltIfEnded();

        const context = this.orchestrator.getContext().activity;
        context._promises.push(promise);

        return new Promise<T>(async (resolve, reject) => {
            try {
                await promise;
                removeArrayElement(context._promises, promise);
                if (context.isActive)
                    resolve(promise);
                else {
                    reject(UnWrap);
                }
            } catch (e) {
                removeArrayElement(context._promises, promise);
                if (context.isActive) {
                    if (typeof e === "string") {
                        reject(new IntrinsicError(e));
                    } else reject(e);
                } else reject(UnWrap);
            }
        });
    }

    async preloadAssets() {
        await this.wrap(voxmate.filestore.preloadAssets());
    }

    private endAllActivitiesAbove() {
        if (this.orchestrator.isAttached(this)) {
            const above = this.orchestrator.getActivitiesAbove(this);
            for (let activity of above)
                activity.cancel("cascade");
        }
    }

    private settle(outcome: SettledOutcome<T>) {

        if (this._outcome.kind !== "running") {
            if (unwindsItsOwnStack(this._outcome))
                this.endAllActivitiesAbove();
            return;
        }

        this._outcome = outcome;
        this._keys.dispose();

        try {
            if (!unwindsItsOwnStack(outcome))
                this.endAllActivitiesAbove();

            for (const promise of this._promises) {
                promise.cancel();
            }

            //NB. Deregister() modifies holds...
            for (const deregister of [...this._holds])
                deregister();

        } finally {
            this._endPromise.resolve(settledValueOf(outcome));
        }
    }

    end(value: T | undefined = undefined) {
        this.settle({kind: "returned", value});
    }

    cancel(by: CancelCause = "navigation") {
        this.settle({kind: "cancelled", by});
    }

    endWithError(err: any) {
        const outcome = outcomeOfThrow<T>(err, this);
        if (outcome)
            this.settle(outcome);
    }

    concludeWith(err: any, result: T | undefined) {
        this.settle(outcomeAtBoundary<T>(err, this, result));
    }

    getInterrupt(): UserInput | null {
        return this.orchestrator.takeWhatSkips();
    }

    async execOutsideNavigationalScope<T = void>(fn: () => Promise<T>): Promise<T> {
        try {
            this.orchestrator.suspendNavigation();
            return await fn();
        } finally {
            this.orchestrator.resumeNavigation();
        }
    }

    get managingActivity(): Activity | null {
        return this.orchestrator.getManagingActivity(this);
    }

    get endPromise(): Promise<any> {
        return this._endPromise;
    }

    get outcome(): Outcome<T> {
        return this._outcome;
    }

    get ended(): boolean {
        return this._outcome.kind !== "running";
    }

    get isActive(): boolean {
        return this._outcome.kind === "running";
    }

    get error() {
        return this._outcome.kind === "failed" ? this._outcome.error : undefined;
    }

    get isAttached() {
        return this.orchestrator.isAttached(this);
    }

    bindContext<T>(fn: AnyFunction<T>) {

        if (this.ended)
            return;

        const context = this;
        const currentContext = this.orchestrator.getContext();
        if (currentContext && currentContext.activity == context)
            return fn();

        return this.orchestrator.wrap({activity: context}, fn);
    }

    private makeActivityScopedTimer(timerFunction: any, fn: AnyFunction, timeout: number, context: Context | null = null): DeregisterFunction {

        if (this.ended)
            return NOOP;

        let repeated = timerFunction === setInterval;

        context = context ?? this.orchestrator.getContext();

        const zoneAwareTimerFunction = (fn: AnyFunction, timeout: number) => {
            return timerFunction(async () => {
                try {
                    await this.orchestrator.wrap(context, fn);
                } catch (e) {

                    if (e === UnWrap)
                        return;
                    if (e instanceof ActivityHaltSentinel && e.activity === this) {
                        this.end(e.value);
                    } else {
                        throw e;
                    }
                }
            }, timeout);
        };

        let clearOnEndHandler: DeregisterFunction = NOOP;

        const handle = zoneAwareTimerFunction(async () => {
            try {
                await fn();
            } catch (e) {
                this.endWithError(e);
            } finally {
                if (!repeated)
                    clearOnEndHandler();
            }
        }, timeout);

        let cleared = false;
        const clearTimer = () => {
            if (cleared)
                return;
            cleared = true;
            if (repeated)
                clearInterval(handle);
            else
                clearTimeout(handle);
            clearOnEndHandler();
        };

        const clearOnContextEnd = context.activity.onEnd(clearTimer);
        const clearOnSelfEnd = context.activity === this ? NOOP : this.onEnd(clearTimer);
        clearOnEndHandler = () => {
            clearOnContextEnd();
            clearOnSelfEnd();
        };

        return clearTimer;
    }

    get voxmateSettings(): IVoxmateSettings | undefined {
        return this.orchestrator.voxmateSettings;
    }

    async getVoxletSettings(refresh: boolean = false) {
        return this.orchestrator.getVoxletSettings(refresh);
    }

    // The whole-blob write: every key the caller holds, including the ones it read a while ago.
    // Right for an import or a reset, wrong for changing one field — use patchVoxletSettings.
    async saveVoxletSettings(settings: any) {
        await this.wrap(voxmate.settings.setVoxletSettings(settings));
        await this.getVoxletSettings(true);
    }

    // Writes only the keys the partial names; the host merges under the store's lock, so a
    // change that landed since this activity last read is not reverted.
    async patchVoxletSettings(partial: any) {
        await this.wrap(voxmate.settings.patchVoxletSettings(partial));
        await this.getVoxletSettings(true);
    }

    protected makeCooldownCounter(timeout: number): CooldownCounter {
        return new CooldownCounter(this, timeout);
    }

    // Utility Functions

    async delay(timeout: number): Promise<undefined> {
        return await this.delayUnless(null, timeout);
    }

    private async delayUnless(isOver: Promise<unknown> | null, timeout: number): Promise<undefined> {

        const orIsOver = <T>(waiting: Promise<T>) => isOver ? this.race<T | null>(waiting, isOver.then(() => null)) : waiting;

        if (!this.orchestrator.getContext().turn?.isLive) {
            await orIsOver(this.wrap(voxmate.task.delay(timeout)));
            return undefined;
        }

        const carried = this.getInterrupt();
        if (carried) {
            this.routeInterrupt(carried);
            return undefined;
        }

        const lease = this.leaseInput();
        try {
            const ui = await orIsOver(lease.awaitWithin(timeout));
            const turn = this.orchestrator.getContext().turn;
            if (ui && turn?.isLive) {
                lease.commit(ui);
                turn.interruptWith(ui);
            }
        } finally {
            lease.abandon();
        }

        return undefined;
    }

    /* Make SAY_ Cohesive */

    rejectUI(ui: Partial<UserInput> | undefined | null, delay: number = 0, soft: boolean = true) {
        if (ui?.sequence !== undefined)
            this.orchestrator.handOn(ui as UserInput);
        else if (ui?.kind == "gesture" && ui.gesture !== undefined)
            voxmate.input.rejectGesture(ui.gesture, delay, soft);
        else if (ui?.kind == "keyPress" && ui.char !== undefined)
            voxmate.input.rejectKey(ui.char, ui.keyKind, ui.shift, delay, soft);
    }

    protected routeInterrupt(ui: UserInput | null): UserInput | null {

        if (!ui)
            return null;

        const turn = this.orchestrator.getContext().turn;
        if (turn?.isLive)
            turn.interruptWith(ui);

        return ui;
    }

    protected async runIgnoringGroupInterrupts<T extends any>(fn: AsyncAction<T>): Promise<T | null> {
        try {
            return await fn();
        } catch (e) {

            if (this.isFlowControl(e))
                throw e;

            if (e instanceof GroupInterruptToken)
                return null;
            throw e;
        }
    }

    async asSayGroup<T>(fn: AsyncAction<void>, unwrap: boolean = true): Promise<UserInput | null> {

        const turn = new SayTurn();
        const ctx = this.orchestrator.getContext();

        try {
            const ui = await this.orchestrator.wrap({activity: ctx.activity, turn: turn}, async () => {
                try {
                    await fn();
                } catch (e) {
                    if (!turn.ownsToken(e))
                        throw e;

                    await this.haltIfEnded();
                    return e.ui;
                }

                await this.haltIfEnded();
                return null;
            });

            if (unwrap)
                return this.routeInterrupt(ui);
            return ui;
        } finally {
            turn.settle();
        }
    }

    protected getSayScope(): string {
        const ctor = this.constructor as { sayScope?: unknown; name?: unknown } | undefined;
        if (typeof ctor?.sayScope === "string" && ctor.sayScope.trim().length > 0)
            return ctor.sayScope.trim();
        if (typeof ctor?.name === "string" && ctor.name.trim().length > 0)
            return ctor.name.trim();
        return "Activity";
    }

    private qualifySpeechOptions(options?: IExtendedSpeechOptions): IExtendedSpeechOptions | undefined {
        if (!options || options.sayId === undefined)
            return options;
        const qualified = qualifyOrcSayId(this.getSayScope(), options.sayId);
        if (qualified === options.sayId)
            return options;
        if (qualified === undefined) {
            const {sayId: _dropped, ...rest} = options;
            return rest;
        }
        return {...options, sayId: qualified};
    }

    protected async sayOnce(text: Sayable, options?: IExtendedSpeechOptions): Promise<IAudioResult> {
        const result = await this.wrap(voxmate.audio.say(await text, this.qualifySpeechOptions(options)));
        if (!result.interruptionInput)
            return result;
        const interruptionInput = await this.orchestrator.useWhatCutALineShort(result.interruptionInput);
        await this.haltIfEnded();
        return {...result, interruptionInput};
    }

    async say<T extends Sayable | TokenStream>(text: T, options?: ExtendedSpeechOptionsFor<T>): Promise<UserInput | null> {

        const qualifiedOptions = this.qualifySpeechOptions(options as IExtendedSpeechOptions | undefined);

        if (isTokenStream(text))
            return this.sayStream(text, qualifiedOptions);

        if (this.ended)
            return null;

        let speech: IAudioResult | null = null;
        let retry = true;
        while (speech == null && retry) {
            try {
                const line = voxmate.audio.say(await text, qualifiedOptions);
                speech = qualifiedOptions?.channel ? await this.wrap(line) : await this.orchestrator.playUntilCut(line, this.wrap(line));
            } catch (e) {
                if (this.isFlowControl(e))
                    throw e;

                if (e == "tts-error") {
                    const lease = this.leaseInput();
                    try {
                        lease.commit(await lease.promise);
                    } finally {
                        lease.abandon();
                    }
                    retry = true;
                } else throw e;
            }
        }

        if (speech && speech.interrupted) {

            const ui = await this.orchestrator.useWhatCutALineShort(speech.interruptionInput);
            await this.haltIfEnded();

            if (qualifiedOptions?.forwardInterrupt && ui) {
                this.rejectUI(ui);
                return null;
            }

            return this.routeInterrupt(ui);
        }

        return null;
    }

    // Speaks incrementally-arriving text (e.g. LLM tokens) as natural clause-buffered speech.
    // Tokens accumulate in a buffer; a member say flushes at a sentence boundary, a maxChars cap,
    // or iterator end (see sayStream.ts). The whole stream is one dynamic say-group, so a barge-in
    // interrupts the current clause, drops the unflushed buffer, cancels the iterator, and resolves
    // with the interrupting input — no subsequent clause is spoken. Activity/scope end mid-stream
    // tears the group down the same way, and the ended-guard stops pulling tokens promptly.
    private async sayStream(tokens: TokenStream, options?: IExtendedSpeechOptions): Promise<UserInput | null> {

        if (this.ended)
            return null;

        const qualifiedOptions = this.qualifySpeechOptions(options);
        const {stream: _stream, forwardInterrupt, ...clauseOptions} = qualifiedOptions ?? {};
        const iterator = tokens[Symbol.asyncIterator]();

        const ui = await this.asSayGroup(async () => {
            let buffer = "";
            try {
                while (this.isActive) {
                    const {value, done} = await iterator.next();
                    if (done)
                        break;

                    buffer += value;
                    const {clauses, rest} = segmentClauses(buffer, STREAM_SEGMENT_MAX_CHARS);
                    buffer = rest;

                    for (const clause of clauses)
                        await this.say(clause, clauseOptions);
                }

                const tail = buffer.trim();
                if (tail.length > 0)
                    await this.say(tail, clauseOptions);
            } finally {
                if (iterator.return)
                    await iterator.return();
            }
        }, false);

        if (forwardInterrupt && ui) {
            this.rejectUI(ui);
            return null;
        }

        return this.routeInterrupt(ui);
    }

    async sayInfo<T extends Sayable | TokenStream>(text: T, options?: ExtendedSpeechOptionsFor<T>): Promise<UserInput | null> {
        return await this.say(text, {actor: Actor.Informational, ...(options as any)});
    }

    async sayContent<T extends Sayable | TokenStream>(text: T, options?: ExtendedSpeechOptionsFor<T>) {
        return await this.say(text, {actor: Actor.Content, ...(options as any)});
    }

    async sayDynamicContent<T extends Sayable | TokenStream>(text: T, options?: ExtendedSpeechOptionsFor<T>): Promise<UserInput | null> {
        return await this.say(text, {actor: Actor.DynamicContent, ...(options as any)});
    }

    async sayDynamicInfo<T extends Sayable | TokenStream>(text: T, options?: ExtendedSpeechOptionsFor<T>): Promise<UserInput | null> {
        return await this.say(text, {actor: Actor.DynamicInformational, ...(options as any)});
    }

    protected async sayUntilTyping(text: Sayable): Promise<void> {
        const ui = this.orchestrator.waitingFor(this).some(isLetter) ? null : await this.sayDynamicInfo(text);
        if (isLetter(ui))
            this.rejectUI(ui);
    }

    // TODO: Remove Say Skipping, prefer SayGroups, or {forwardInterrupt: true} option
    async saySkipping<T extends Sayable>(text: T, options?: ExtendedSpeechOptionsFor<T>): Promise<UserInput | null> {

        {
            const interrupt = this.getInterrupt();
            if (interrupt)
                return interrupt;
        }

        const interrupt = await this.say(text, options);
        this.setInterrupt(interrupt);

        return interrupt;
    }

    async saySkippingMultiple(actor: Actor, ...texts: Sayable[]): Promise<UserInput | null> {

        {
            const interrupt = this.getInterrupt();
            if (interrupt)
                return interrupt;
        }

        const group: ISayItem[] = [];
        for (let text of texts)
            group.push({actor: actor, text: text});

        const interrupt = await this.sayMultiple(group, false);
        this.setInterrupt(interrupt);

        return interrupt;
    }

    async saySkippingDynamicContent(...texts: Sayable[]) {
        return await this.saySkippingMultiple(Actor.DynamicContent, ...texts);
    }

    async saySkippingContent(...texts: Sayable[]) {
        return await this.saySkippingMultiple(Actor.Content, ...texts);
    }

    async sayMultiple(texts: ISayItem[], block: boolean = true): Promise<UserInput | null> {

        const interrupt = this.getInterrupt();
        if (interrupt)
            return interrupt;

        for (let i = 0; i < texts.length; ++i) {
            const item = texts[i];

            const opts = item.options || {};
            let ui = await this.say(item.text, {"actor": item.actor, ...opts});

            if (ui)
                return ui;
        }

        if (block) {
            return await this.get();
        }

        return null;
    }

    protected takeWaiting(isWanted: (ui: UserInput) => boolean = () => true): UserInput | null {
        this.orchestrator.readOn(true);
        if (this.ended)
            return null;
        this.orchestrator.strikeWhatChoosesUnheard(this);
        const waiting = this.orchestrator.waitingFor(this);
        const ui = this._keys.takesText ? waiting.slice(0, 1).find(isWanted) : waiting.find(isWanted);
        if (!ui)
            return null;
        this.orchestrator.read(ui);
        return this.routeInterrupt(ui);
    }

    protected takeWaitingMove(): UserInput | null {
        return this.takeWaiting(isMove);
    }

    protected takeWaitingInput(): UserInput | null {
        return this.takeWaiting();
    }

    offer(ui: UserInput) {
        this._keys.offer(ui);
    }

    showsSomethingElse() {
        this._keys.changes(this.orchestrator.latestKey);
    }

    protected strikeWhatWaits(madeBefore?: number): UserInput[] {
        return this.orchestrator.strikeWhatWaits(madeBefore);
    }

    private leaseInput(): InputLease {

        const own = this._keys.claim();
        const ctx = this.orchestrator.getContext();

        if (this === ctx.activity) {
            this.orchestrator.readOn();
            return this.leaseOver([own], this.haltOwnerWhenLaneCloses(this, this.wrapAny(own.promise)));
        }

        const other = ctx.activity._keys.claim();
        this.orchestrator.readOn();
        return this.leaseOver([own, other], this.race(
            this.haltOwnerWhenLaneCloses(this, this.wrapAny(own.promise, false)),
            this.haltOwnerWhenLaneCloses(ctx.activity, this.wrapAny(other.promise, false))));
    }

    private leaseOver(claims: InputClaim[], promise: Promise<UserInput>): InputLease {
        return {
            promise: promise,
            awaitWithin: async duration => {
                const deadline = this.timeout<UserInput | null>(null, duration);
                try {
                    const settled = await this.race<UserInput | null>(promise, deadline.promise);
                    if (settled)
                        return settled;
                    for (const claim of claims)
                        if (claim.held)
                            return claim.held;
                    return null;
                } finally {
                    deadline.cancel();
                }
            },
            commit: taken => {
                for (const claim of claims) {
                    if (claim.held === taken)
                        claim.commit();
                    else
                        claim.abandon();
                }
            },
            abandon: () => {
                for (const claim of claims)
                    claim.abandon();
            },
        };
    }

    private async haltOwnerWhenLaneCloses(owner: Activity, lane: Promise<UserInput>): Promise<UserInput> {
        try {
            return await lane;
        } catch (e) {
            if (e === HALT_SENTINEL)
                owner.halt();
            throw e;
        }
    }

    async getWithTimeout(timeout: number): Promise<UserInput | null> {

        const interrupt = this.getInterrupt();
        if (interrupt)
            return this.routeInterrupt(interrupt);

        const lease = this.leaseInput();
        try {
            const ui = await lease.awaitWithin(timeout);
            if (!ui)
                return null;
            lease.commit(ui);
            return this.routeInterrupt(ui);
        } finally {
            lease.abandon();
        }
    }

    async get(): Promise<UserInput> {

        const interrupt = this.getInterrupt();
        if (interrupt)
            return this.routeInterrupt(interrupt)!;

        const lease = this.leaseInput();
        try {
            const ui = await lease.promise;
            lease.commit(ui);
            return this.routeInterrupt(ui)!;
        } finally {
            lease.abandon();
        }
    }

    tapInput(predicate: (ui: UserInput) => boolean, handler: (ui: UserInput) => void): DeregisterFunction {
        return this.autoClearing(this._keys.tap(predicate, this.guardedInputHandler(handler), this.orchestrator.latestKey));
    }

    observeInput(handler: (ui: UserInput) => void): DeregisterFunction {
        return this.autoClearing(this._keys.observe(this.guardedInputHandler(handler)));
    }

    private guardedInputHandler(handler: (ui: UserInput) => void): (ui: UserInput) => void {
        return ui => {
            Promise.resolve(this.bindContext(() => handler(ui))).catch(e => {
                if (!this.isFlowControl(e))
                    console.error("Input handler error", e);
            });
        };
    }

    private autoClearing(deregister: DeregisterFunction): DeregisterFunction {
        const unhook = this.onEnd(deregister);
        return () => {
            unhook();
            deregister();
        };
    }

    setInterrupt(ui: UserInput | null) {
        if (ui)
            this.orchestrator.skipWith(ui);
    }

    haptic(signal: HapticSignal) {
        if (this.ended)
            return;

        return voxmate.audio.haptic(signal);
    }

    sound(sound: Sound) {
        if (this.ended)
            return;
        return voxmate.audio.sound(sound);
    }

    async myLocation(retying: boolean = false): Promise<IGeoLocation | null> {
        await this.haltIfEnded();
        try {
            return await this.wrap(voxmate.location.get());
        } catch (e) {

            if (this.isFlowControl(e))
                throw e;

            if (e == "missing")
                console.warn("Location is missing");

            if (e instanceof IntrinsicError && isMissingPermission(e) == "location")
                console.warn("Location permission is missing");

            if (retying == false)
                return null;

            const loader = new class extends Activity<IGeoLocation> {
                constructor() {
                    super({loadingPrompt: "Trying to get your location. Swipe left to cancel."});
                }

                protected async run(): Promise<IGeoLocation | undefined> {
                    while (this.isActive) {
                        try {
                            const location = await this.wrap(voxmate.location.get());
                            if (location != null)
                                return location;
                        } catch (e) {
                            if (this.isFlowControl(e))
                                throw e;
                            await this.delay(250);
                        }
                    }
                }
            };

            return await this.exec(loader) ?? null;
        }
    }

    async httpGet(url: string, headers: any = {}, sign: boolean = false): Promise<IHttpResult> {
        await this.haltIfEnded();
        try {
            return await this.wrap(voxmate.http.request(url, "GET", null, headers, sign));
        } catch (e) {

            if (this.isFlowControl(e))
                throw e;

            if (e instanceof IntrinsicError)
                throw new HttpError(e.code);
            throw e;
        }
    }

    async httpPostJson(url: string, payload: any) {
        await this.haltIfEnded();
        const task = voxmate.http.request(url, "POST", JSON.stringify(payload), {}, true);
        try {
            const data = await this.wrap(task);
            if (!data.ok)
                throw new HttpError(`Unable to load URL: ${url}`);
            return data;
        } catch (e) {

            if (this.isFlowControl(e))
                throw e;

            if (e instanceof IntrinsicError)
                throw new HttpError(e.code);

            throw e;
        }
    }

    async httpMakeRequest(url: string, method: "GET" | "POST", payload: string | null,
                          headers: { [header: string]: string }, sign: boolean = false) {
        await this.haltIfEnded();
        try {
            const data = await this.wrap(voxmate.http.request(url, method, payload, headers, sign));
            if (!data.ok)
                throw new HttpError(`Unable to load URL: ${url}`);
            return data;

        } catch (e) {
            if (this.isFlowControl(e))
                throw e;
            if (e instanceof IntrinsicError)
                throw new HttpError(e.code);
            throw e;
        }
    }


    async freeze<Q>(task: Promise<Q> | (() => Promise<Q>), message: string | null = null): Promise<Q | null> {
        let activatedFrost = false;
        try {
            await this.haltIfEnded();

            if (task == null)
                return null;

            if (typeof task == "function")
                task = task();

            if (this._freezeQuietly || Activity.freezing) {
                return await task;
            }

            activatedFrost = true;
            Activity.freezing = true;

            let soundedTimes = 0;
            let delayDuration = 500;

            const watcher = new ControllablePromise();
            const end = () => {
                watcher.resolve();
            };
            task.then(end, end);

            const ctx = this.orchestrator.getContext();
            ctx.activity;

            while (this.isActive) {

                await this.delayUnless(this.race<unknown>(watcher, ctx.activity.endPromise, this.endPromise), delayDuration);

                if (watcher.resolved) {
                    break;
                } else {
                    delayDuration = 1500;
                    if (soundedTimes < 3) {
                        this.sound(Sound.Loading);
                        soundedTimes++;
                    } else {
                        soundedTimes = 0;

                        let loadingPrompt = this._loadingPrompt;
                        if (message !== null)
                            loadingPrompt = message;

                        await this.sayDynamicContent(loadingPrompt, {visuallyHidden: true});
                    }
                }
            }

            return await task;

        } finally {
            if (activatedFrost)
                Activity.freezing = false;
        }
    }

    private get wasTypedAhead(): boolean {
        return this.orchestrator.waitingFor(this).some(ui => !isPoke(ui) && (this._keys.takesText || ui.kind === "keyPress"));
    }

    async invokeHint(): Promise<boolean> {
        const hint = await this.hint();

        if (hint === null)
            return false;

        const blocks = hint instanceof Array ? hint : [hint];

        if (blocks.length > 0)
            this.sound(Sound.Hint);

        let ui = await this.asSayGroup(async () => {
            for (let part of blocks) {
                if (this.wasTypedAhead) break;
                await this.sayDynamicInfo(part);
            }
        });
        if (ui) this.rejectUI(ui);
        return true;
    }

    async invokeHelp() {
        const help = await this.help();
        if (!help)
            return;

        for (let item of toArray(help))
            await this.sayInfo(item, {forwardInterrupt: true});
        this.sound(Sound.EndContent);
        await this.get();
    }

    async hasAPILevel(level: number): Promise<boolean> {
        return this.orchestrator.environment.device.version >= level;
    }

    // Activities should consider implementing
    async hint(): Promise<null | SimpleSayable | SimpleSayable[]> {
        return null;
    }

    // Override without super call OK
    async help(): Promise<void | null | undefined | string | string[]> {
        await this.sayInfo(NO_CONTEXTUAL_HELP);
    }

    async onVoiceCommand(transcript: string): Promise<any> {
        await this.haltIfEnded();
        await this.sayInfo(NO_VOICE_COMMANDS);
    }

    async onRecording(recordingId: RecordingId): Promise<any> {
        await this.haltIfEnded();
    }

    async configuration(): Promise<any> {
        await this.haltIfEnded();
        return await this.wrap(voxmate.settings.getVoxletSettings());
    }

    protected async init() {

    }

    // Abstract Entry Point

    async start(): Promise<T | void | null> {

        const initializationTask = this.init();

        try {
            const initializationFreeze = this.freeze(initializationTask);
            await this.race(initializationFreeze, this._endPromise);
        } catch (e) {

            if (e === UnWrap)
                return null;

            if (e instanceof ActivityHaltSentinel)
                throw e;

            if (this.orchestrator.environment.device.platform == "simulator") {
                console.warn("Throwing Init Simulator Only", e);
                throw e;
            }

            this.sound(Sound.Bad);
            await this.sayDynamicContent(this._loadingErrorPrompt);
            console.error(e);
            return null;
        }

        try {

            await this.haltIfEnded();

            // If help shown more than 3 times, do not show help
            if (!this.isSubordinate && !this.wasTypedAhead) {
                const key = "___voxmate_hint_for_" + this.constructor.name;
                await this.repeatAtMost(key, async () => {
                    await this.invokeHint();
                }, 3);
            }

            this.getInterrupt();
            this._keys.open();
            return await this.run();

        } catch (e) {
            if (e === UnWrap)
                return null;
            else if (e instanceof ActivityHaltSentinel && e.activity === this) {
                return e.value;
            } else {
                throw e;
            }
        }
    }

    halt(value: any = undefined): never {
        this.settle({kind: "cancelled", by: "halt", value: value});
        const outcome = this._outcome;
        throw new ActivityHaltSentinel(this, outcome.kind === "cancelled" ? outcome.value : value);
    }

    async repeatAtMost(key: string, action: () => Promise<void>, times: number = 3) {
        const count = parseInt(localStorage.getItem(key, ORC_LS_NAMESPACE) ?? "0");
        if (count < times) {
            localStorage.setItem(key, (count + 1).toString(), ORC_LS_NAMESPACE);
            await action();
        }
    }

    async runSubActivity<T>(fn: (activity: Activity) => Promise<T>): Promise<T> {
        class IsolationActivity extends Activity<T> {

            constructor() {
                super({isSubordinate: true, cascade: true});
            }

            protected async run(): Promise<T> {
                return await fn(this);
            }
        }

        return await this.exec(new IsolationActivity());
    }

    async runSubActivityInIsolation<T>(fn: (activity: Activity) => Promise<T>): Promise<T> {
        return this.runInIsolation(async () => {

            class IsolationActivity extends Activity<T> {

                constructor() {
                    super({isSubordinate: true, cascade: true});
                }

                protected async run(): Promise<T> {
                    return await fn(this);
                }
            }

            return await this.exec(new IsolationActivity());
        });
    }

    async runInIsolation<T>(fn: () => Promise<T>): Promise<T> {
        return await new Promise<T>(async (resolve, reject) => {
            await voxmate.task.isolate(async (scopeId) => {

                if (!this.orchestrator)
                    return;

                const isolated = this.orchestrator.wrap({activity: this}, async () => {
                    try {
                        await this.haltIfEnded();
                        return fn();
                    } finally {
                        await this.haltIfEnded();
                    }
                });

                const settle = await isolated.then(
                    result => () => resolve(result),
                    error => () => reject(error));

                await voxmate.task.ground(scopeId);

                settle();
            });
        });
    }

    poke() {
        voxmate.input.rejectGesture(Gesture.Poke, 200, false);
    }

    setInterval(fn: AnyFunction, timeout: number = 100): DeregisterFunction {
        return this.makeActivityScopedTimer(setInterval, fn, timeout);
    }

    setTimeout(fn: AnyFunction, timeout: number = 1): DeregisterFunction {
        return this.makeActivityScopedTimer(setTimeout, fn, timeout);
    }

    /**
     Sets a timer to run @param {func} fn once in the context of the current activity.
     @param {AnyFunction} fn - Function to be called.
     @return DeregisterFunction - Call this to cancel execution. Note that the timeout parameter is 0, so cancel quickly.
     */
    runOnceInBackground(fn: AnyFunction): DeregisterFunction {
        return this.makeActivityScopedTimer(setTimeout, fn, 0, {activity: this});
    }

    private timeout<T>(value: T, timeout: number, resolving: boolean = true): { promise: Promise<T>; cancel: DeregisterFunction } {
        const promise = new ControllablePromise<T>();
        const cancel = this.setTimeout(() => {
            if (resolving) promise.resolve(value);
            else promise.reject(value);
        }, timeout);
        return {promise, cancel};
    }

    async withTimeout<T>(timeoutValue: T, duration: number, ...promises: Promise<T>[]): Promise<T> {
        const deadline = this.timeout(timeoutValue, duration);
        try {
            return await this.race(deadline.promise, ...promises);
        } finally {
            deadline.cancel();
        }
    }

    async withCancellation<T, TCancellation = any>(cancellation: Promise<TCancellation>, task: Promise<T>): Promise<CancellableOperationResult<T>> {
        const cancelled = Symbol("cancellation-token");
        const cancellationTask = new ControllablePromise();
        const end = () => {
            cancellationTask.resolve(cancelled);
        };

        cancellation.then(end, end);

        const result = await this.race(cancellationTask, task);
        if (result === cancelled)
            return {cancelled: true};

        await this.haltIfEnded();
        return {cancelled: false, result: result};
    }

    async getNextInput(): Promise<UserInput> {
        const lease = this.leaseInput();
        try {
            const ui = await lease.promise;
            lease.commit(ui);
            return ui;
        } finally {
            lease.abandon();
        }
    }

    async resolveOrTimeout<T>(duration: number, promise: Promise<T>, throws: any = null): Promise<T> {
        const deadline = this.timeout(throws ?? new Error("Timed out"), duration, false);
        try {
            return await this.race(deadline.promise, promise);
        } finally {
            deadline.cancel();
        }
    }

    protected async run(): Promise<T | null | undefined | void> {
        return undefined;
    }
}

export class ThunkActivity<T = any> extends Activity<T> {

    constructor(private readonly body: () => Promise<T>,
                options: IActivityOptions = {isSubordinate: true}) {
        super(options);
    }

    protected async run(): Promise<T> {
        return await this.body();
    }
}
