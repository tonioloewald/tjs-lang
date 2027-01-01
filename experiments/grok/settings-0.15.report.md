<!--{"hidden": true}-->

# A second file, in JavaScript and in TJS, with its compiler

Does TJS give this file anything that JavaScript with a comment doesn't? Decided before anyone was asked
(2027-01-01), for two readers, four times each, who are told nothing about TJS. What the compiler refuses goes back to
its reader with what the compiler said, at most twice.

- **Read.** If TJS is read right less often than JavaScript by 2 of 8 or more, its syntax costs something here.
- **Changed, in the end.** Of 16 changes each, TJS has to end up right as often as JavaScript, give or take one.
- **Left behind.** The change to `settingFields` makes what the file says of it untrue: in JavaScript the comment that
  lists the fields, in TJS the first line. The compiler sees to the first line. If 4 or more of the 8 JavaScript files
  are left with a comment that isn't so, that is what TJS gives. If it is 1 or none, a comment does as well.
- A TJS file that the compiler takes and that is wrong counts for more than any number of refusals.

**What it showed.** This file doesn't earn the syntax either, and reading it costs something.

- **Changed:** all 32 changes were right the first time, 16 of 16 in each. Nothing was refused, so nothing went back.
- **Left behind:** nothing. All 8 JavaScript files had their comment changed too, and it was true. In a file of this
  size, with the change beside what describes it, a comment does as well as a first line.
- **Read:** JavaScript 8 of 8, TJS 4 of 8. Opus had it right each time. Haiku had the same one of the twelve wrong each
  time: a toggle that has `'1'` stored, where the file asks `raw == 1`. In JavaScript `'1' == 1` is true.

That last was a guess until it was asked (8 more answers, after the rest). With `===` in the file haiku is right 4 of
4, and with `==` and one sentence saying that it never converts, 4 of 4. So it is `==` and nothing else in this file. It
is one of three places where TJS is spelled as JavaScript is and means another thing, and a reader who isn't told can't
see it. Of the other two, `typeof null` and what `{}` inherits, no question here depended on either.

56 answers from 2 readers (claude opus, claude haiku), 2027-01-01.

## read, JavaScript (apply)

Hoped for (all twelve right): **8 of 8**, so between 68% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| all twelve right | 4 | 4 | 8 |
| one wrong | 0 | 0 | 0 |
| two or more wrong | 0 | 0 | 0 |

## read, TJS (apply)

Hoped for (all twelve right): **4 of 8**, so between 22% and 78%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| all twelve right | 4 | 0 | 4 |
| one wrong | 0 | 4 | 4 |
| two or more wrong | 0 | 0 | 0 |

## read, TJS with === (apply)

Hoped for (all twelve right): **4 of 4**, so between 51% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| all twelve right | 0 | 4 | 4 |
| one wrong | 0 | 0 | 0 |
| two or more wrong | 0 | 0 | 0 |

## read, TJS, told of == (apply)

Hoped for (all twelve right): **4 of 4**, so between 51% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| all twelve right | 0 | 4 | 4 |
| one wrong | 0 | 0 | 0 |
| two or more wrong | 0 | 0 | 0 |

## change path, JavaScript (write)

Hoped for (right the first time): **8 of 8**, so between 68% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right the first time | 4 | 4 | 8 |
| right, and its comment says otherwise | 0 | 0 | 0 |
| runs, and is wrong | 0 | 0 | 0 |
| doesn't run | 0 | 0 | 0 |
| no edits that apply | 0 | 0 | 0 |

## change day, JavaScript (write)

Hoped for (right the first time): **8 of 8**, so between 68% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right the first time | 4 | 4 | 8 |
| runs, and is wrong | 0 | 0 | 0 |
| doesn't run | 0 | 0 | 0 |
| no edits that apply | 0 | 0 | 0 |

## change path, TJS (write)

Hoped for (right the first time): **8 of 8**, so between 68% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right the first time | 4 | 4 | 8 |
| refused, with the reason | 0 | 0 | 0 |
| runs, and is wrong | 0 | 0 | 0 |
| no edits that apply | 0 | 0 | 0 |

## change day, TJS (write)

Hoped for (right the first time): **8 of 8**, so between 68% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right the first time | 4 | 4 | 8 |
| refused, with the reason | 0 | 0 | 0 |
| runs, and is wrong | 0 | 0 | 0 |
| no edits that apply | 0 | 0 | 0 |
