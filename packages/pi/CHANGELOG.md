# Changelog

## Unreleased

- Add embedded Pi session tools, customer callbacks and a fake-provider example for Runtime and Agents.
- Route allowlisted tools through Submilli by default. Set `toolAccess` to `shared` to retain direct Pi access or `strict` to expose only the six Submilli tools.
- Append tool guidance and trusted External Channel instructions to Pi’s system prompt by default. Set `systemPrompt: false` to disable both additions.
