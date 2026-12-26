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

## Leaving a form

Somebody who knows a form doesn't have to hear it out: what they type goes into the current field, from the first letter on, even before the form has spoken.

When somebody leaves a form after entering something, `fillForm` asks "Leave without saving?" and starts at No. After a yes it returns `undefined`. Screens of your own can ask the same:

```ts
if (await this.mayLeave(text !== savedText))
    return;
```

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
