# Hosting on your own Windows server with IIS

Use this in place of Vercel. The app and its security rules are the same, and the
database is a file on your server, so asset and people records stay on site. Sign-in
still uses Entra ID, so the server needs outgoing HTTPS to `login.microsoftonline.com`.

**Do not install it on a domain controller.** Use a member server. The agent goes on
the domain controller and reports to this site.

## Before you start

- Windows Server with IIS, including the *Management Scripts and Tools* feature
- [Node.js 22](https://nodejs.org), 64-bit, installed for all users
- Microsoft's [HttpPlatformHandler](https://www.iis.net/downloads/microsoft/httpplatformhandler) 1.2 or later
- A DNS name for the site, and a certificate for it in the computer's *Personal*
  store. One from your internal certificate authority is fine, if your PCs and the
  domain controller trust it.
- An Entra ID app, as in [deploy.md](deploy.md) step 1, with this site's address in
  the redirect URIs. The address does not have to be reachable from the internet.

## Install

In an elevated PowerShell window, in the project folder:

    .\deploy\iis\Install-Site.ps1 -HostName assets.school.local -CertificateThumbprint <thumbprint>

To fill in sign-in at the same time, add `-EntraTenantId`, `-EntraClientId` and
`-OrganisationName`. It asks for the client secret. Otherwise, edit `C:\inetpub\AssetDesk\.env`:

- `ORG_NAME` and `ASSET_PREFIX`
- `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID` and `ENTRA_CLIENT_SECRET` (remove the `#`)
- leave `DATABASE_URL=file:data/assets.db` as it is

and restart it with `Restart-WebAppPool AssetDesk`.

If a page says "not set up yet", look in `C:\inetpub\AssetDesk\logs`.

## Look after it

- **Update:** get the new code and run the same install command. Settings and data are kept.
- **Back up:** stop the application pool, copy the whole `data` folder, start it again.
  Keep the copies as safe as the original.
- **Protect:** use BitLocker on the drive, install Windows, Node.js and app updates,
  and allow only the networks that need it through the firewall. Port 443 is enough.

## Another web server

`npm run build:iis`, then `npm start` runs the app on `HOST` and `PORT`. Put an HTTPS
proxy on the same machine in front of it. It must pass on the original `Host` header
and add the visitor's address to the end of `X-Forwarded-For`. Set `BEHIND_PROXY=yes`
and `HOST=127.0.0.1`.
