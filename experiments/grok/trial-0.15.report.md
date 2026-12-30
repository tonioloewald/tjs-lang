<!--{"hidden": true}-->

# One file in JavaScript, with a schema, and in TJS

Is there anything here that JavaScript with tosijs-schema doesn't give? Decided before anyone was asked
(2026-12-29), for two readers, four times each, who are told nothing about TJS:

- If TJS is **read** right less often than JavaScript with a schema by 2 of 8 or more, the page's syntax isn't
  ready, whatever else it gives.
- If the two are within 1 of 8 in reading and in **changing**, the syntax isn't earned by this file, and what
  TJS has left to offer is what can't be forgotten: the check that runs, and the example that is tested.
- A change that runs and is wrong is the worst way to fail. One that is refused, with the reason, is a repair.

**What it showed.** Plain JavaScript was read right 8 of 8 and changed right 8 of 8, and nothing beats that. So this
file doesn't earn the syntax. With the schema, haiku read 3 of 4 wrong: nothing in the file says that
`.optional` also takes `null`. TJS was read right 7 of 8. Opus changed it right 4 of 4 and haiku 0 of 4: what
haiku wrote does what was asked, and each time left the first line's example untrue. No version was changed into one
that runs and is wrong.

Judged first, those four of haiku's didn't compile: it wrote `explicit: true | false | null`, under a line that
says `playing: true | null`, and the reader of TJS refused two of a kind. It takes them now, and the same answers
were judged again.

48 answers from 2 readers (claude haiku, claude opus), 2026-12-29.

## read, JavaScript (apply)

Hoped for (all twelve right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 4 | 4 | 8 |
| one wrong | 0 | 0 | 0 |
| two or more wrong | 0 | 0 | 0 |

## read, JavaScript and tosijs-schema (apply)

Hoped for (all twelve right): **5 of 8**, so between 31% and 86%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 1 | 4 | 5 |
| one wrong | 0 | 0 | 0 |
| two or more wrong | 3 | 0 | 3 |

## read, TJS (apply)

Hoped for (all twelve right): **7 of 8**, so between 53% and 98%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 3 | 4 | 7 |
| one wrong | 1 | 0 | 1 |
| two or more wrong | 0 | 0 | 0 |

## change, JavaScript (write)

Hoped for (right the first time): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| right the first time | 4 | 4 | 8 |
| runs, and is wrong | 0 | 0 | 0 |
| doesn't run | 0 | 0 | 0 |
| no edits that apply | 0 | 0 | 0 |

## change, JavaScript and tosijs-schema (write)

Hoped for (right the first time): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| right the first time | 4 | 4 | 8 |
| runs, and is wrong | 0 | 0 | 0 |
| doesn't run | 0 | 0 | 0 |
| no edits that apply | 0 | 0 | 0 |

## change, TJS (write)

Hoped for (right the first time): **4 of 8**, so between 22% and 78%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| right the first time | 0 | 4 | 4 |
| refused: the first line’s example isn’t true any more | 4 | 0 | 4 |
| runs, and is wrong | 0 | 0 | 0 |
| doesn't run | 0 | 0 | 0 |
| no edits that apply | 0 | 0 | 0 |
