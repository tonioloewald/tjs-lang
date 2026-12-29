<!--{"hidden": true}-->

# The first call to a function somebody else wrote

Does the first line of a function in TJS help an agent that only has to call it? Decided before anyone was
asked (2026-12-29), counting right calls, 12 to an answer:

- TJS earns its keep here if its share of right calls is at least 10 points above that of the declarations
  **with** every type they name.
- If the same example in a comment, on a line of plain JavaScript, comes within 5 points of TJS, it is the example
  that helps and not the language, and a language isn't needed for it.

**What it showed.** An example on the line helps a lot, and it doesn't have to be a language that puts it there.
Right calls, of 96: the JavaScript line 65, its declaration 69, TJS 85, the JavaScript line with the same example in a
comment 87, and the declarations with every type they name 95. So TJS misses both bars.

What an example can't say is a convention. Everybody given one aimed 20 degrees up when asked for down, and the
type's comment says "Positive is DOWN". And four copied `top: 5, bottom: -5` out of the example, when asked to leave
those as they are. What it says well is names and shapes: `sameViewer(a, b)` was called right 0 times of 16 without one,
and 16 of 16 with. The types are nearly twice the text of the TJS lines, and here they were handed over: a reader would
have had to find them.

40 answers from 2 readers (claude haiku, claude opus), 2026-12-29.

## JavaScript (reach)

Hoped for (all twelve right, 10 or 11 right): **0 of 8**, so between 0% and 32%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 0 | 0 | 0 |
| 10 or 11 right | 0 | 0 | 0 |
| 7 to 9 right | 3 | 4 | 7 |
| fewer right | 1 | 0 | 1 |
| not twelve calls | 0 | 0 | 0 |

## its type declarations (reach)

Hoped for (all twelve right, 10 or 11 right): **1 of 8**, so between 2% and 47%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 0 | 0 | 0 |
| 10 or 11 right | 0 | 1 | 1 |
| 7 to 9 right | 4 | 3 | 7 |
| fewer right | 0 | 0 | 0 |
| not twelve calls | 0 | 0 | 0 |

## the declarations, and every type they name (reach)

Hoped for (all twelve right, 10 or 11 right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 3 | 4 | 7 |
| 10 or 11 right | 1 | 0 | 1 |
| 7 to 9 right | 0 | 0 | 0 |
| fewer right | 0 | 0 | 0 |
| not twelve calls | 0 | 0 | 0 |

## JavaScript, with the example in a comment (reach)

Hoped for (all twelve right, 10 or 11 right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 0 | 0 | 0 |
| 10 or 11 right | 4 | 4 | 8 |
| 7 to 9 right | 0 | 0 | 0 |
| fewer right | 0 | 0 | 0 |
| not twelve calls | 0 | 0 | 0 |

## TJS (reach)

Hoped for (all twelve right, 10 or 11 right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all twelve right | 0 | 0 | 0 |
| 10 or 11 right | 4 | 4 | 8 |
| 7 to 9 right | 0 | 0 | 0 |
| fewer right | 0 | 0 | 0 |
| not twelve calls | 0 | 0 | 0 |
