# Changelog

## Unreleased

- Install `createSubmilliExtension` directly in Pi. The first prompt opens or attaches a Submilli session and follow-ups reuse it. Pi supplies the delivery ID and prompt. Configure variables, secrets and an optional `inputType` on the extension.
- Run selected Agents entries locally through Pi hooks. Successful active entries answer without a customer model call. Trials continue to the configured model for review. Agents execution is provisional.
- Offer all eligible tools by default or restrict them with `allowTools`. Set `toolAccess` to `shared` to retain direct Pi access or `strict` to expose only the six Submilli tools.
- Append tool guidance and trusted External Channel instructions to Pi’s system prompt by default. Set `systemPrompt: false` to disable both additions.
