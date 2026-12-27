# pastekeyboard.com

Cloudflare Workers Builds watches `main` for production releases. Preview builds are disabled.

## Check a change locally

Use Node.js 24 and run the following from the repository root.

```sh
npm ci
npm test && npm run build
```

The build recreates `public/` from the allowlist in `stage.mjs`. Add new public paths there and keep credentials out of the repository and static assets.

## Release

After a push to `main`, Workers Builds runs the tests and build, then runs `npx wrangler deploy` for `pastekeyboard-landing`. Check the commit status and the active deployment before verifying https://pastekeyboard.com/ko/.

Database migrations and changes to the separate www redirect Worker (`www.jsonc`) require separate release steps.
