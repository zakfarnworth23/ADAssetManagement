# The install guide

The `guide` folder is a small website that takes someone through installing their
own copy. It is plain files, with no server and no database, and it never asks for
a password or secret.

1. In `guide/config.js`, set the repository, such as `'your-name/ADAssetManagement'`.
2. In `guide/install.ps1`, `guide/agent.ps1` and `agent/AssetDeskAgent.ps1`, set the repository to the
   same name. In `guide/index.html` and `src/lib/updates.ts`, change the addresses too.
3. The repository must be **public**, with `prod` as its default branch. The Windows
   installer uses its latest release, and Vercel copies are made from its default branch. Add a licence, or nobody has the right to use it.
4. Put it on your website, either way:
   - copy the contents of `guide` to a folder on any web server, or
   - in Vercel, import this repository as a second project, set **Root Directory**
     to `guide`, and give it an address in **Settings > Domains**.

## Releasing

1. Merge `stage` into `prod` and wait for the checks to pass.
2. In GitHub, open **Releases > Draft a new release**. Type a new tag such as `v1.0.1`,
   choose the target `prod`, and publish.

GitHub tests it, builds it on Windows and attaches the download, which takes a few
minutes. The install command then uses it.

The text of `TERMS.md` is what installers and Admins accept. If you change it, change
`TERMS_VERSION` in `src/lib/terms.ts` too, and every installation asks its Admin again. Have a
solicitor read it before you rely on it.

Whoever controls this site and repository controls what other organisations run
beside their domain controllers. Protect both with MFA, and review every change.
