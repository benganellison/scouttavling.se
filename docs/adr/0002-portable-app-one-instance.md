# Portable app, one instance, hosting open

Hosting is **not decided**. We hope to run on Scouterna's own web services, so the app must not depend on any particular host: it is one container plus one PostgreSQL database, configured through environment variables. The Docker Compose setup for a VPS in this repo is one way to run it, not the hosting decision.

Exactly **one instance** of the app runs at a time. Live streams, caches and rate limits are kept in its memory, which is simple and is plenty for the load we expect.

## Consequences

- Any host must run a single replica and stop the old one before starting the new, never two side by side. On Kubernetes that means the `Recreate` strategy, not a rolling update.
- Each deploy causes a short interruption. That is acceptable: volunteers' phones keep working offline and sync afterwards.
- A second instance would first require moving that in-memory state to the database (list in [architecture 01 §0](../architecture/01-overview.md)).
- A host must also allow long-lived requests, data in the EU, scheduled jobs and backups ([architecture 04 §7.2](../architecture/04-security-and-operations.md)). Its requirements about scaling to zero and several instances predate this decision.
