# Site admins activate their role when they need it

A site admin is *eligible* for the role but does not hold it all the time, like Privileged Identity Management (PIM) in Azure. They activate it themselves on the web with a reason and a time limit. Each activation is logged and the other site admins are notified.

- **No approval by a second person:** it could leave us locked out in the middle of a competition.
- **No standing access to competitions:** seeing inside one takes temporary access, with its own reason and time limit, visible to the owners.
- **Appointing:** existing site admins make others eligible on the web, and that is logged too. The server's command line is kept for the first site admin and for emergencies.

**Partly built.** Temporary access to a competition works as described. In v0.1 the site admin role itself is always on and can only be granted on the command line. That was a shortcut, not a principle, and it assumes command-line access that a future host may not give us (ADR-0002).

Details: [architecture 04 §10](../architecture/04-security-and-operations.md).
