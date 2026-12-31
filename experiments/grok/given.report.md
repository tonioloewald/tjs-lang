<!--{"hidden": true}-->

# What stands between a case of `given` and its value

Decided before anyone was asked (2026-12-31):

- A way that is read or written worse than the chained ternary, by ranges that don't overlap, is out.
- `then` stands, unless another way is read or written better than it by ranges that don't overlap: `:` says
  that an example follows, everywhere else in TJS, and `=>` makes a function.
- What readers guess is only told: they haven't been told what `:` and `=>` mean here.

**What it showed.** Nothing that tells the ways apart. All five, the chained ternary too, were read right 8 times of 8
and written right 8 of 8, so the program was too easy for these readers, and 8 answers can't show a small
difference. By the rule above `then` stands. It doesn't show that `given` is read better than a chained ternary.

Asked to guess, every reader wrote `:` every time, and `else:`. And the reason given above against `:` is weaker than
it says: in `{ name: 'Ada' }` a colon has a value after it in TJS too. So `:` is a question for the owner, on what it is like
to write and to teach, and not settled here.

88 answers from 2 readers (claude haiku, claude opus), 2026-12-31.

## guess (guess)

Hoped for (then): **0 of 8**, so between 0% and 32%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| then | 0 | 0 | 0 |
| => | 0 | 0 | 0 |
| : | 4 | 4 | 8 |
| -> | 0 | 0 | 0 |

## read then (cold-read)

Hoped for (all six right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all six right | 4 | 4 | 8 |
| one or more wrong | 0 | 0 | 0 |

## read => (cold-read)

Hoped for (all six right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all six right | 4 | 4 | 8 |
| one or more wrong | 0 | 0 | 0 |

## read : (cold-read)

Hoped for (all six right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all six right | 4 | 4 | 8 |
| one or more wrong | 0 | 0 | 0 |

## read -> (cold-read)

Hoped for (all six right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all six right | 4 | 4 | 8 |
| one or more wrong | 0 | 0 | 0 |

## read ternary (cold-read)

Hoped for (all six right): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| all six right | 4 | 4 | 8 |
| one or more wrong | 0 | 0 | 0 |

## write then (write)

Hoped for (does what was asked): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| does what was asked | 4 | 4 | 8 |
| runs, and does something else | 0 | 0 | 0 |
| isn't the language | 0 | 0 | 0 |

## write => (write)

Hoped for (does what was asked): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| does what was asked | 4 | 4 | 8 |
| runs, and does something else | 0 | 0 | 0 |
| isn't the language | 0 | 0 | 0 |

## write : (write)

Hoped for (does what was asked): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| does what was asked | 4 | 4 | 8 |
| runs, and does something else | 0 | 0 | 0 |
| isn't the language | 0 | 0 | 0 |

## write -> (write)

Hoped for (does what was asked): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| does what was asked | 4 | 4 | 8 |
| runs, and does something else | 0 | 0 | 0 |
| isn't the language | 0 | 0 | 0 |

## write ternary (write)

Hoped for (does what was asked): **8 of 8**, so between 68% and 100%.

| Outcome | claude haiku | claude opus | All |
| --- | --- | --- | --- |
| does what was asked | 4 | 4 | 8 |
| runs, and does something else | 0 | 0 | 0 |
| isn't the language | 0 | 0 | 0 |
