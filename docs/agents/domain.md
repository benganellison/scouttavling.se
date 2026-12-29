# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. Some record a decision that isn't built yet; they say so.
- **`docs/architecture/`**: start with `README.md`, then the section for your area. `01-overview.md` §0 says what is actually built; much of the rest is the original proposal and its reasoning. Where an ADR and an architecture section disagree, the ADR wins.

New terms and decisions are added through the `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`).

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids. In UI text, use the Swedish word given beside the term.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR or a decision in `docs/architecture/`, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0009 (ranking follows gokapp), but worth reopening because…_
