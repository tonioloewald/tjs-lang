<!--{"hidden": true}-->

# An example and a rule together

How should a parameter say "3, and only whole numbers"? Decided before anyone was asked (2026-12-29):

- What most readers **guess** wins, if they also read it right.
- A way that fewer than 4 in 5 **read** right, with nothing explained, is out.
- `isWhole(3)` is out if any reader takes it for a boolean: in JavaScript it is `true`.

**What it showed.** It is the parentheses that mislead, not the name. A rule wrapped round the example is taken
for a call that gives true or false, whether it is called `isWhole` (haiku 0 of 6) or, the owner's idea,
`whole?` (1 of 6). The example first and the rule after it is read right by every reader, every time, with
either name and with `where`, `&` or nothing between. So: `count: 3 whole?`. Asked to guess, haiku writes
`3 where isWhole` and opus `isWhole(3)`, which is then read wrong by the other.

96 answers from 2 readers (claude haiku, claude opus), 2026-12-29.

## guess (guess)

Hoped for (isWhole(3)): **6 of 12**, so between 25% and 75%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| isWhole(3) | 0 | 6 | 6 |
| 3 isWhole | 0 | 0 | 0 |
| a word between, such as 3 where isWhole | 6 | 0 | 6 |
| a sign between, such as 3 & isWhole | 0 | 0 | 0 |
| the rule first, such as isWhole = 3 | 0 | 0 | 0 |
| something else with both | 0 | 0 | 0 |

## read isWhole(3) (apply)

Hoped for (the rule, with 3 as an example of it): **6 of 12**, so between 25% and 75%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| the rule, with 3 as an example of it | 0 | 6 | 6 |
| only true or false | 4 | 0 | 4 |
| only 3 | 0 | 0 | 0 |
| any number | 0 | 0 | 0 |
| the rule, and true as well | 0 | 0 | 0 |
| other | 2 | 0 | 2 |

## read 3 isWhole (apply)

Hoped for (the rule, with 3 as an example of it): **12 of 12**, so between 76% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| the rule, with 3 as an example of it | 6 | 6 | 12 |
| only true or false | 0 | 0 | 0 |
| only 3 | 0 | 0 | 0 |
| any number | 0 | 0 | 0 |
| the rule, and true as well | 0 | 0 | 0 |

## read 3 where isWhole (apply)

Hoped for (the rule, with 3 as an example of it): **12 of 12**, so between 76% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| the rule, with 3 as an example of it | 6 | 6 | 12 |
| only true or false | 0 | 0 | 0 |
| only 3 | 0 | 0 | 0 |
| any number | 0 | 0 | 0 |
| the rule, and true as well | 0 | 0 | 0 |

## read 3 & isWhole (apply)

Hoped for (the rule, with 3 as an example of it): **12 of 12**, so between 76% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| the rule, with 3 as an example of it | 6 | 6 | 12 |
| only true or false | 0 | 0 | 0 |
| only 3 | 0 | 0 | 0 |
| any number | 0 | 0 | 0 |
| the rule, and true as well | 0 | 0 | 0 |

## read whole?(3) (apply)

Hoped for (the rule, with 3 as an example of it): **7 of 12**, so between 32% and 81%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| the rule, with 3 as an example of it | 1 | 6 | 7 |
| only true or false | 3 | 0 | 3 |
| only 3 | 0 | 0 | 0 |
| any number | 0 | 0 | 0 |
| the rule, and true as well | 0 | 0 | 0 |
| other | 2 | 0 | 2 |

## read 3 whole? (apply)

Hoped for (the rule, with 3 as an example of it): **12 of 12**, so between 76% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| the rule, with 3 as an example of it | 6 | 6 | 12 |
| only true or false | 0 | 0 | 0 |
| only 3 | 0 | 0 | 0 |
| any number | 0 | 0 | 0 |
| the rule, and true as well | 0 | 0 | 0 |

## read 3 where whole? (apply)

Hoped for (the rule, with 3 as an example of it): **12 of 12**, so between 76% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| the rule, with 3 as an example of it | 6 | 6 | 12 |
| only true or false | 0 | 0 | 0 |
| only 3 | 0 | 0 | 0 |
| any number | 0 | 0 | 0 |
| the rule, and true as well | 0 | 0 | 0 |
