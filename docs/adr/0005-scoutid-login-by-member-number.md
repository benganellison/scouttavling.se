# ScoutID login on the server, people identified by member number

Login goes through ScoutID, and its tokens never reach the browser: the server handles the exchange and gives the browser only its own session cookie. A script flaw in a page therefore can't leak ScoutID tokens.

People are identified by their Scoutnet **member number**, not by `sub`, which is what OpenID Connect normally prescribes. ScoutID documents the member number as the stable identifier, while `sub` is internal to its Keycloak and may change in a migration. The member number also lets an organiser enter a patrol's contact before that person has ever logged in.

Details: [architecture 04 §2](../architecture/04-security-and-operations.md).
