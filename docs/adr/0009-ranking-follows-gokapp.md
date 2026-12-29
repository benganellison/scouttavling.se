# Ranking follows gokapp, except that ties share a place

Patrols are ranked within their class by total points, then by points without style points, then by who has the most best-possible scores, then the most next-best, and so on. This reproduces gokapp's order, because it is what organisers know and trust.

The one deliberate difference is that patrols still equal after that **share the place** (1, 2, 2, 4). gokapp left them in arbitrary order.

gokapp is the starting point, not a constraint. The rules may change, but only on purpose: the parity tests in `packages/domain` exist to catch accidental changes.
