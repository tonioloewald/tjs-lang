<!--{"hidden": true}-->

# A stranger reads the page, and writes a module

Is the page enough to write TJS by? Modules to write, two readers, and the page is all they are given. First four, three times each.
Decided before anyone was asked (2027-01-01):

- **18 of 24** right the first time, and **22 of 24** once the refused ones have been given back, with what the compiler
  said. Fewer, and the page or the compiler's words have to change before there is a release candidate.
- Each refusal is read. One of something that the page seems to allow is a fault of the page or of the compiler, and not
  of the reader, however it was put right.
- A module that compiles and is wrong is read too. Where the page led there, that counts for more than a refusal.

**What the first page showed** (`stranger-0.15.first.report.md`): 14 of 24, and 22 of 24 in the end. So it fell short.

- All six who wrote `address` wrote `port = 80 port?`, a default with a rule. The page says that a rule comes after the
  example, and the compiler took none after a default. Told so, they wrote the check by hand.
- Two wrote `{ rating = 3 }` for a field that may be left out. The page didn't say that `=` is for a parameter, and the
  compiler asked for an example.
- Two had worked out their own example wrong, which is what the first line is for.

None compiled and was wrong. A default may have a rule now, the page says what `=` is for, and the compiler says what to
write for a field.

**The second round** is of the page and the compiler as they are now, with those four and four more that were written
afterwards, twice each. The same bar: **24 of 32** the first time, and **30 of 32** in the end.

**What it showed: 26 of 32, and 31 in the end.** Opus had all 16 right, and haiku 10. Of haiku's six:

- Three had worked out their own example wrong, and two wrote `{ count = 1 }` again, now with the page against it. Each was
  right when it was given back.
- One compiled, and refuses `level('low')`: it has one rule for numbers and words alike, whose own example is a number, so
  the words are refused before its body is asked. `tjs check` said only that it couldn't try the function.

37 answers from 2 readers (claude opus, claude haiku), 2027-01-01.

## total (write)

Hoped for (right): **4 of 4**, so between 51% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 2 | 4 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## unread (write)

Hoped for (right): **3 of 4**, so between 30% and 95%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 1 | 3 |
| refused | 0 | 1 | 1 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## badge (write)

Hoped for (right): **4 of 4**, so between 51% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 2 | 4 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## address (write)

Hoped for (right): **3 of 4**, so between 30% and 95%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 1 | 3 |
| refused | 0 | 1 | 1 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## slug (write)

Hoped for (right): **4 of 4**, so between 51% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 2 | 4 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## basket (write)

Hoped for (right): **2 of 4**, so between 15% and 85%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 0 | 2 |
| refused | 0 | 2 | 2 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## warmest (write)

Hoped for (right): **4 of 4**, so between 51% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 2 | 4 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## level (write)

Hoped for (right): **2 of 4**, so between 15% and 85%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 2 | 0 | 2 |
| refused | 0 | 1 | 1 |
| compiles, and is wrong | 0 | 1 | 1 |
| no module | 0 | 0 | 0 |

## again: claude haiku, unread 1 (repair)

Hoped for (right): **1 of 1**, so between 21% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 0 | 1 | 1 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## again: claude haiku, basket 1 (repair)

Hoped for (right): **1 of 1**, so between 21% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 0 | 1 | 1 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## again: claude haiku, level 1 (repair)

Hoped for (right): **1 of 1**, so between 21% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 0 | 1 | 1 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## again: claude haiku, address 2 (repair)

Hoped for (right): **1 of 1**, so between 21% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 0 | 1 | 1 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |

## again: claude haiku, basket 2 (repair)

Hoped for (right): **1 of 1**, so between 21% and 100%.

| Outcome | claude opus | claude haiku | All |
| --- | --- | --- | --- |
| right | 0 | 1 | 1 |
| refused | 0 | 0 | 0 |
| compiles, and is wrong | 0 | 0 | 0 |
| no module | 0 | 0 | 0 |
