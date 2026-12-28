# The install guide

The `guide` folder is a small website that takes someone through installing their
own copy. It is plain files, with no server and no database, and it never asks for
a password or secret.

1. In `guide/config.js`, set the repository, such as `'your-name/ADAssetManagement'`.
2. The repository must be **public**, with `prod` as its default branch. People's
   copies are made from it. Add a licence, or nobody has the right to use it.
3. Put it on your website, either way:
   - copy the contents of `guide` to a folder on any web server, or
   - in Vercel, import this repository as a second project, set **Root Directory**
     to `guide`, and give it an address in **Settings > Domains**.

Whoever controls this site and repository controls what other organisations run
beside their domain controllers. Protect both with MFA, and review every change.
