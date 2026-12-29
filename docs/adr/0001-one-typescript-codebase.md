# One TypeScript codebase

gokapp is a Java/Spring application. We rebuilt it as one TypeScript codebase, a single SvelteKit app that serves both the pages and the API, because the maintainer does not know Java, and because the phone and the server must apply the same scoring and validation rules, offline and online. Those rules live once, in `packages/domain`.

## Considered Options

- **Java/Spring:** gokapp's rules would port almost line by line, but in a language the maintainer can't maintain, with a second codebase for the client.
- **Rust or Python for the server:** the shared rules would have to be written twice.

Moving to another language again is possible but unlikely. Details: [architecture 02 §1](../architecture/02-backend-and-domain.md).
