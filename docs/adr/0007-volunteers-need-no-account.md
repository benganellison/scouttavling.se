# Volunteers need no account; each phone signs its reports

Many volunteers are parents without ScoutID, and stations can be without coverage for hours. A volunteer therefore joins by scanning an invite's QR code. The phone creates its own key, which can't be exported, and signs every report with it, so reports can be stored offline and verified when they arrive later.

## Considered Options

- **ScoutID for everyone:** shuts out many volunteers and needs a network to log in.
- **A shared password or bare token per station:** anyone who got hold of it could send reports, and one phone could not be cut off without cutting off all of them.

## Consequences

- A report is traceable to a phone and to the name the volunteer typed, not to a verified person. We consider that enough.
- One phone can be disconnected on its own. What it sends afterwards goes to quarantine (ADR-0008).

Details: [architecture 04 §3](../architecture/04-security-and-operations.md).
