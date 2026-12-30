# What has changed

## 0.7.0

**What you have to change**

1. Take `@voxmate/voxmate` `^0.5.0` together with `@voxmate/orc` `^0.7.0`.
2. Write `"requiredEngineVersion": 8` into `voxlet.json`. The build refuses a lower number, whichever parts of ORC you use.
3. If you call one of these yourself, use what stands beside it:

| Gone | Instead |
|---|---|
| `Activity.input(ui)` | `rejectUI(ui)`, which puts a key back for the next one who asks |
| `Activity.takeInputsAfter`, `dropInputsBefore`, `takeEarliestInput` | `takeWaiting(isWanted)` takes a key that waits, and `strikeWhatWaits()` drops everything that does |
| `Orchestrator.input`, `lastUsedInput`, `markUsed`, `leaveUnused`, `keepPlaceOf`, `forgetInputFromBefore`, `everythingBefore`, `everythingHandedBack` | nothing. Keys that nobody uses stay for the next one by themselves |
| the type `ChatOptions` | `IChatOptions` |

**Build your voxlet anew, also if you change nothing else.** ORC up to 0.6.0 loses keys on a phone with the new Voxmate when somebody types ahead. In a form, letters can then go missing or land in a wrong field, also those of a password. Somebody who waits for each line notices nothing.

**What people notice**

- Two swipes to the left in a row leave a rolodex that runs with `runBlockingLeft`, also if a key for another voxlet came in between.
- Somebody who knows a form can type and swipe through it without waiting for anything. Every letter arrives in its field, in the right order.
- A screen that opened another voxlet itself, such as the text field, reads itself once when that one closes. It sometimes did so twice. If your screen says only a short line after coming back, such as "Saved", let it say itself where the user is.
- A sound that can't be loaded, for example without a connection, no longer closes your voxlet. `playInBackground` always returns a controller now. Without a sound its `unableToStartPlayback` is `true`, and `done` and `stop` return at once. If you asked whether it returned anything, ask for `unableToStartPlayback` instead.
- `confirm` accepts a yes only after the question was read to its end. If a hasty yes does no harm, pass `{canAnswerAtOnce: true}`.
- A tap or a swipe right that was made before a screen opened chooses nothing in it.

**New**

- `strikeWhatWaits(madeBefore)` drops only what was made before a moment, such as `endedAt` of a line.
- `ScreenActivity` puts buttons, keys, text and pictures on the screen.
- `nameOnCompass` names the squares of a board.
- `isAiRefused` tells whether an AI refused, and `chatTokens` takes `mode` and `maxTokens`.
