# The install guide

The `guide` folder is a small website that takes someone through installing their
own copy. It is plain files, with no server and no database, and it never asks for
a password or secret.

1. In `guide/config.js`, set the repository, such as `'your-name/ADAssetManagement'`.
2. In `guide/install.ps1`, set `$repository` to the same name.
3. The repository must be **public**, with `prod` as its default branch. The Windows
   installer uses its latest release, and Vercel copies are made from its default branch. Add a licence, or nobody has the right to use it.
4. Put it on your website, either way:
   - copy the contents of `guide` to a folder on any web server, or
   - in Vercel, import this repository as a second project, set **Root Directory**
     to `guide`, and give it an address in **Settings > Domains**.

## Releasing

    git switch prod && git merge --ff-only stage && git push
    git tag v1.0.0 && git push origin v1.0.0

GitHub tests it, builds it on Windows and publishes it. The install command uses it at once.

Whoever controls this site and repository controls what other organisations run
beside their domain controllers. Protect both with MFA, and review every change.
