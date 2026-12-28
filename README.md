# AD Asset Management (Asset Desk)

IT asset register for a school: assets, who has them, printable labels, Active
Directory people and computers, and one-click remote control. Built with Astro.
Host it on Vercel with a Supabase database, or on your own Windows server with IIS.

| Branch | Address |
|---|---|
| `prod` | https://assetmanagement.prod.farnworth.org.uk |
| `stage` | https://assetmanagement.stage.farnworth.org.uk |

Work on `stage`. When it is right, merge `stage` into `prod`.

- [docs/guide.md](docs/guide.md): the guided install website, for other organisations
- [docs/deploy.md](docs/deploy.md): Entra ID, Supabase and Vercel
- [docs/iis.md](docs/iis.md): hosting on your own Windows server instead
- [docs/windows.md](docs/windows.md): the domain controller agent and remote control
- [docs/security.md](docs/security.md): how it is protected, and what is still up to you

## Run it on your own computer

You need Node 22.

    npm install
    cp .env.example .env     # then set LOCAL_PASSWORD
    npm run demo-data        # optional made-up data
    npm run dev              # http://localhost:4321

## Test it

    npm run check && npm run build && npm test
    npm run build:iis && npm run test:iis
    pwsh tests/agent.test.ps1
