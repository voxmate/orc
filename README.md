# @voxmate/orc

What voxlets are written with: an `Orchestrator` that keeps a stack of activities, and activities with menus, questions, forms, players and sockets. Voxlets are apps for [Voxmate](https://voxmate.com) that blind people use by ear.

```
npm install @voxmate/orc @voxmate/voxmate
```

[`@voxmate/voxmate`](https://www.npmjs.com/package/@voxmate/voxmate) is the engine's API below it. Its README explains private lines, voices, and which Voxmate a voxlet needs. Both packages contain TypeScript, which is compiled together with the voxlet.

## A small voxlet

`voxlet.json`:

```json
{
    "name": "Door codes",
    "description": "Keeps the code of your front door.",
    "permissions": {}
}
```

`main.ts`:

```ts
import {Orchestrator} from "@voxmate/orc/orc";
import {RichActivity} from "@voxmate/orc/RichActivity";

class DoorCodes extends RichActivity {
    protected async run() {
        const menu = this.roll();
        menu.add("Front door").reveals(async () => localStorage.getItem("front"));
        menu.add("Change the code", () => this.change());
        await menu.run();
    }

    private async change() {
        const answers = await this.fillForm({
            prompt: "The code of your front door.",
            fields: {
                code: {type: "text", name: "Code", require: "yes", sensitive: true}
            }
        });
        if (!answers)
            return;
        localStorage.setItem("front", answers.code);
        await this.sayInfo("Saved.");
    }
}

export async function main() {
    await new Orchestrator().start(DoorCodes);
}
```

`tsconfig.json`:

```json
{
    "compilerOptions": {
        "module": "esnext",
        "moduleResolution": "bundler",
        "target": "es2015",
        "lib": ["es2019"],
        "types": ["@voxmate/voxmate/types"],
        "experimentalDecorators": true,
        "strict": false,
        "noEmit": true
    },
    "include": ["**/*.ts"]
}
```

`strict` is off because a few files of the two packages don't pass it.

Voxmate builds only voxlets that have a `README.md` and at least one test. `tests/01_smoke.jaml`:

```yaml
name: the code is only read when it is asked for
storage:
  front: "aB3"
steps:
  - await:
      text: "Front door"
  - await:
      text: "Swipe right to read out loud."
  - gesture: right
  - await:
      text: "A, capital B, 3"
```

To check the types and bundle the voxlet on your computer:

```
npm install --save-dev typescript esbuild
npx tsc
npx esbuild main.ts --bundle --format=iife --global-name=mainlib --target=es2015 --keep-names --outfile=main.js
```

## Secrets in a menu

An entry that `reveals` a secret says only its name, followed by a sound of its own, `Sound.SecretHint`, and "Swipe right to read out loud." Swiping right reads the secret as a private line and sign by sign.

```ts
menu.add("Card number").reveals(async () => (await loadCard()).number);
menu.add("Recovery phrase").reveals(phrase, {spell: false});
```

Give a function to fetch the secret only when it is asked for. `{spell: false}` is for ordinary words. An entry can't both `expand` and reveal.

`sensitive()` keeps the name of an entry private, and `sensitive({showText: name})` lets the screen show it.

A text field of a form with `sensitive: true` works the same way: once it is filled in, the form says only its name and plays the sound. Swiping right offers to read it out loud, to change it and, unless it is required, to clear it.

## Screens

A `ScreenActivity` puts buttons, keys, text and pictures on the screen, for people who see a little and for fingers that listen. You say what is there, and Voxmate decides where: it fills any phone, in the contrast the user has chosen, with type as large as fits.

```ts
import {ScreenActivity} from "@voxmate/orc/ScreenActivity";
import {button, grid, IScreen, key, text} from "@voxmate/orc/screen";

class Tip extends ScreenActivity<number> {
    private amount = "";
    private isRounded = false;

    protected screen(): IScreen {
        return {
            title: "How much was the meal?",
            rows: [
                [text(this.amount || "0")],
                grid(3, [..."123456789"].map(digit => key(digit, () => this.enter(digit)))),
                [key("0", () => this.enter("0")), button("Clear", () => void (this.amount = ""))],
                [button("Round up", () => void (this.isRounded = !this.isRounded), {chosen: this.isRounded})],
                [button("Done", () => this.end(Number(this.amount)))]
            ]
        };
    }

    private enter(digit: string) {
        this.amount += digit;
        return digit;
    }
}
```

- `screen()` describes what is there now. It is asked again after every press, so there is nothing to update by hand. `redraw()` does the same when something else has changed.
- A `button` takes a double-tap. A `key` works when the finger lifts, and the same character from a computer keyboard presses it too.
- What a handler returns is spoken, and typing goes on meanwhile. After a button its name is read again, with its new state.
- `chosen` and `disabled` are said after the name and shown without relying on colour. `name` is what to say when it differs from what to show.
- `framed` draws a frame around a text, or leaves it away from a button or key.
- `onOpened()` runs one time, after the title.
- `row(parts, 2)` is twice as tall as the others, and `{wide: 2}` twice as wide.
- `picture("~cat.png", "A cat asleep")` always needs its description.
- `quiet: true` keeps the phone from saying a part's name, for example because `enter` plays a sound of its own when a finger comes in. `feel` chooses the vibration, or `"none"`.
- `enter` also gets the point where the finger came in, in thousandths of the screen's width and height.
- `swipes: false` on the screen gives a finger's every stroke to the parts, at once. Leaving then takes a swipe left with two fingers.
- `speakAfterMs` on the screen lets a finger rest before a name is spoken.
- `sensitive: true` keeps the whole screen private. Keys still show their own character. Buttons, text and pictures show "Private", unless you give them a harmless `showText`.

Nobody has to touch the screen: swiping up and down goes through the parts, swiping right or a double-tap anywhere chooses, and swiping left or Escape leaves. When a press puts other buttons on the screen, hasty presses that came before are dropped, so that nobody chooses what they haven't heard.

While another activity runs on top, the screen steps aside, so that a menu gets every swipe and double-tap as usual.

An activity with swipes of its own shows a `Screen` beside them: `show()` it, give every input to `takes()` first, and call `moveAway()` before reading out a place that isn't a part of the screen. `sudoku` does this with its board.

In a test, `touch` presses a part by its name:

```yaml
  - touch: "7"
  - touch: "Done"
```

## Naming a square

`nameOnCompass({i, j})` from `@voxmate/orc/navigation/compass` names a square of a grid of 3 by 3: "North Western" for the first column of the first row, "Central" for the middle. It fits `NavGrid` and `NavigatorActivity`, in which a swipe right leads to the next column. Never write such a list yourself: three of our games had left and right swapped that way.

## Leaving a form

Somebody who knows a form doesn't have to hear it out: what they type goes into the current field, from the first letter on, even before the form has spoken.

When somebody leaves a form after entering something, `fillForm` asks "Leave without saving?" and starts at No. After a yes it returns `undefined`. Screens of your own can ask the same:

```ts
if (await this.mayLeave(text !== savedText))
    return;
```

## Asking for a yes

```ts
if (await this.confirm(`Delete ${note.title}?`))
    this.notes.delete(note);
```

`confirm` accepts a yes only after the question was read to its end. Whoever swipes right earlier feels and hears a tick, and the question goes on. A swipe left is a no at any time, and so is a question that the phone can't play. With `confirm(question, true)` the choice starts at "No", which suits everything that can't be undone.

If nothing is lost by a hasty yes, let people who know the question answer while it is being read: `confirm("Another game?", false, false, {canAnswerAtOnce: true})`. Don't use it where something is deleted, sent, called or paid.

## Asking an AI

```ts
import {chatTokens} from "@voxmate/orc/agent";

await this.sayInfo("Let me think.");
await this.say(chatTokens([{role: "user", content: `Explain ${word} in two sentences.`}], {mode: "fast", maxTokens: 200}));
```

`say` speaks the answer sentence by sentence, and a swipe stops it. The voxlet needs the permission `ai`, and `"requiredEngineVersion": 4`.

Without credits, a connection or an answer, `chatTokens` throws. If nobody catches that, the activity ends, and the user hears why. To go on without the AI, ask `isAiRefused(e)` from `@voxmate/orc/orc`, or `driverErrorCode(e)` for the word, such as `"credits"` or `"offline"`. The README of `@voxmate/voxmate` lists the words, the limits and what a question costs.

## Opening another voxlet

`await this.goto(ident, payload)` returns what the other voxlet hands back. When it can't be opened, `goto` tells the user why and returns `undefined`: "This voxlet is no longer shared." if its maker has withdrawn it, or "Please update Voxmate to open this app."

## Calling your backend

```ts
const forum = useBackend<typeof Forum>({reads: ["getFeed", "getThread"]});
```

When the connection drops during a call named in `reads`, the engine waits for the network and sends it once more. Every other action is sent once: its error satisfies `isUnanswered(e)`, and the server may or may not have carried it out, so say so instead of sending it again.

## Games in a world of sound

`@voxmate/orc/spatial` builds audio games in which the player walks through a place and finds their way by ear. It works on top of `voxmate.world`, which moves everybody, stops them at walls and makes the sound.

- `SpatialWorld` holds a map with walls, doors, rooms and landmarks, the villagers, and a day of phases in which they walk about and talk. It needs no controls and can be tested without any.
- `SpatialWorldActivity` puts it on the phone: gestures, menu, help, and pausing the world while something else is open.
- Drivers decide how the player moves, and can be changed during play: `SwipeTurnUx`, `CompassWalkUx` and `ExploratoryPlaneUx`, a map to touch.

```ts
import {ExploratoryPlaneUx, IInteractable, SpatialWorld, SpatialWorldActivity, SwipeTurnUx} from "@voxmate/orc/spatial";

class Village extends SpatialWorldActivity {
    constructor() {
        super(
            timers => new SpatialWorld({map, villagers, day, sounds, durations, prefetch, player, timers}),
            timers => [new SwipeTurnUx(), new ExploratoryPlaneUx(timers)]);
    }

    protected async onInteract(target: IInteractable) {
        if (target.kind === "villager")
            await this.aside(() => this.talkTo(target.id));
        else
            await super.onInteract(target);
    }

    // openJournal() and openSettings() are the game's too.
}
```

Whatever speaks at length or shows a `Rolodex` belongs in `aside()`. It pauses the world, puts the controls away, and brings everything back afterwards.
