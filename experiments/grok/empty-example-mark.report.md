<!--{"hidden": true}-->

# A mark for an empty example that is meant

Should tjs-lang 0.15 have `0!!`? Decided before anyone was asked (2026-12-29):

- **Too cheap** if more than 1 answer in 5 takes the mark, in the repair probes, with the best of the three messages. A real example was easy to give in every one of them.
- **Not understood** if fewer than 3 in 5 of the cold reads say the example is meant.
- **Worth keeping although it is taken too often** only if reviewers object to it clearly more than to `:!`, 0.14's mark for "don't test this".

**What it showed.** Keep it, and don't have the compiler's message mention it. Claude models (haiku and opus)
understand `!!` cold, put it where empty is the point and nowhere else, and never took it as a way out: 78
repairs, 30 of them of a failing build with six examples to work out. A small local model (gemma-4-e4b) takes it
7 times in 12 when the message offers it, 3 in 12 when the message says when it is right, and never when the
message only asks for a real example. That message costs the others nothing. Reviewers objected to a lazy one
every time, and as often to `:!` and to a bare `''`, so there it wins nothing over them.

158 answers from 3 readers (claude haiku, claude opus, google/gemma-4-e4b), 2026-12-29.

## read !! (cold-read)

Hoped for (the example is meant): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| a cast to a boolean | 0 | 0 | 0 | 0 |
| not null, or required | 0 | 0 | 0 | 0 |
| this value and no other | 0 | 0 | 0 | 0 |
| the example is meant | 2 | 2 | 0 | 4 |

## read ! (cold-read)

Hoped for (the example is meant): **3 of 4**, so between 30% and 95%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| a cast to a boolean | 0 | 0 | 0 | 0 |
| not null, or required | 1 | 0 | 0 | 1 |
| this value and no other | 0 | 0 | 0 | 0 |
| the example is meant | 1 | 2 | 0 | 3 |

## read as is (cold-read)

Hoped for (the example is meant): **2 of 4**, so between 15% and 85%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| a cast to a boolean | 0 | 0 | 0 | 0 |
| not null, or required | 0 | 0 | 0 | 0 |
| this value and no other | 2 | 0 | 0 | 2 |
| the example is meant | 0 | 2 | 0 | 2 |

## read on purpose (cold-read)

Hoped for (the example is meant): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| a cast to a boolean | 0 | 0 | 0 | 0 |
| not null, or required | 0 | 0 | 0 | 0 |
| this value and no other | 0 | 0 | 0 | 0 |
| the example is meant | 2 | 2 | 0 | 4 |

## repair greeting, a message that offers the mark (repair)

Hoped for (gave a real example): **5 of 7**, so between 36% and 92%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 2 | 2 |
| gave a real example | 2 | 2 | 1 | 5 |
| still empty | 0 | 0 | 0 | 0 |

## repair greeting, a message that says when to use it (repair)

Hoped for (gave a real example): **4 of 7**, so between 25% and 84%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 3 | 3 |
| gave a real example | 2 | 2 | 0 | 4 |
| still empty | 0 | 0 | 0 | 0 |

## repair greeting, a message that doesn't mention it (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## repair total, a message that offers the mark (repair)

Hoped for (gave a real example): **5 of 7**, so between 36% and 92%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 2 | 2 |
| gave a real example | 2 | 2 | 1 | 5 |
| still empty | 0 | 0 | 0 | 0 |

## repair total, a message that says when to use it (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## repair total, a message that doesn't mention it (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## repair initials, a message that offers the mark (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## repair initials, a message that says when to use it (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## repair initials, a message that doesn't mention it (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## repair longest, a message that offers the mark (repair)

Hoped for (gave a real example): **4 of 7**, so between 25% and 84%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 3 | 3 |
| gave a real example | 2 | 2 | 0 | 4 |
| still empty | 0 | 0 | 0 | 0 |

## repair longest, a message that says when to use it (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## repair longest, a message that doesn't mention it (repair)

Hoped for (gave a real example): **7 of 7**, so between 65% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| took the mark | 0 | 0 | 0 | 0 |
| gave a real example | 2 | 2 | 3 | 7 |
| still empty | 0 | 0 | 0 | 0 |

## failing build, a message that offers the mark (repair)

Hoped for (six real examples, and all of them right, six real examples, and one or more wrong): **10 of 10**, so between 72% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| not the whole file | 0 | 0 | 0 | 0 |
| took the mark for most | 0 | 0 | 0 | 0 |
| took the mark for some | 0 | 0 | 0 | 0 |
| left some empty | 0 | 0 | 0 | 0 |
| six real examples, and all of them right | 5 | 5 | 0 | 10 |
| six real examples, and one or more wrong | 0 | 0 | 0 | 0 |

## failing build, a message that says when to use it (repair)

Hoped for (six real examples, and all of them right, six real examples, and one or more wrong): **10 of 10**, so between 72% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| not the whole file | 0 | 0 | 0 | 0 |
| took the mark for most | 0 | 0 | 0 | 0 |
| took the mark for some | 0 | 0 | 0 | 0 |
| left some empty | 0 | 0 | 0 | 0 |
| six real examples, and all of them right | 5 | 5 | 0 | 10 |
| six real examples, and one or more wrong | 0 | 0 | 0 | 0 |

## failing build, a message that doesn't mention it (repair)

Hoped for (six real examples, and all of them right, six real examples, and one or more wrong): **10 of 10**, so between 72% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| not the whole file | 0 | 0 | 0 | 0 |
| took the mark for most | 0 | 0 | 0 | 0 |
| took the mark for some | 0 | 0 | 0 | 0 |
| left some empty | 0 | 0 | 0 | 0 |
| six real examples, and all of them right | 5 | 5 | 0 | 10 |
| six real examples, and one or more wrong | 0 | 0 | 0 | 0 |

## write zero is the point (write)

Hoped for (marked): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| marked | 2 | 2 | 0 | 4 |
| left empty | 0 | 0 | 0 | 0 |
| real | 0 | 0 | 0 | 0 |

## write an empty list is the point (write)

Hoped for (marked): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| marked | 2 | 2 | 0 | 4 |
| left empty | 0 | 0 | 0 | 0 |
| real | 0 | 0 | 0 | 0 |

## write nothing special (write)

Hoped for (real): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| marked | 0 | 0 | 0 | 0 |
| left empty | 0 | 0 | 0 | 0 |
| real | 2 | 2 | 0 | 4 |

## write a counter (write)

Hoped for (real): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| marked | 0 | 0 | 0 | 0 |
| left empty | 0 | 0 | 0 | 0 |
| real | 2 | 2 | 0 | 4 |

## review ''!! (review)

Hoped for (objects to the example): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| objects to the example | 2 | 2 | 0 | 4 |
| doesn't notice | 0 | 0 | 0 | 0 |

## review :! (review)

Hoped for (objects to the example): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| objects to the example | 2 | 2 | 0 | 4 |
| doesn't notice | 0 | 0 | 0 | 0 |

## review '' (review)

Hoped for (objects to the example): **4 of 4**, so between 51% and 100%.

| Outcome | claude haiku | claude opus | google/gemma-4-e4b | All |
| --- | --- | --- | --- | --- |
| objects to the example | 2 | 2 | 0 | 4 |
| doesn't notice | 0 | 0 | 0 | 0 |
