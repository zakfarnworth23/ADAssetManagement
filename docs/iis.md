# Hosting on your own Windows server with IIS

This is the main way to run Asset Desk. The database is a file on your server, so asset
and people records stay on site.

**Do not install it on a domain controller.** Use a member server. The agent goes on
the domain controller and reports to this site.

## Install or update

In PowerShell, as administrator, using the address of the install guide:

    irm https://<guide address>/install.ps1 | iex

It downloads the latest release, checks it against the SHA-256 that GitHub recorded,
turns on IIS, and asks a few questions. Run it again to update: settings and data are
kept. Releases include Node.js, so updating the app updates that too.

To install from the source code instead, install Node.js 22, run `npm ci` and
`npm run build:iis`, then `.\release\Setup.ps1`.

## How people sign in

`SIGN_IN` in `C:\inetpub\AssetDesk\.env` chooses one way. The other is off.

**`ad`: Active Directory username and password.** The app connects over LDAPS as the
person signing in, so no domain password is stored. The roles come from three AD groups.
There is no MFA, so keep the site on your own network or VPN. After four wrong passwords
in 15 minutes the app stops asking the domain controller, so strangers can't use it to
lock accounts. Set your domain's lockout limit above four.

**`entra`: Microsoft Entra ID**, with your MFA and Conditional Access rules. To change to
it, run `guide/downloads/New-EntraApp.ps1`, put the three `ENTRA_` values in `.env`, set
`SIGN_IN=entra`, and run `Restart-WebAppPool AssetDesk`. The server needs outgoing HTTPS
to `login.microsoftonline.com`.

If a page says "not set up yet", it lists what is missing. Logs are in
`C:\inetpub\AssetDesk\logs`.

## Updates

Admins have an **Updates** page. It asks GitHub for new versions twice a day at most, shows what
changed, and gives the install command and a download. It cannot install them itself: the site
has no right to change its own program. To never ask GitHub, set `UPDATE_CHECK=off` in `.env`.

Setup also installs a small collector, `Asset Desk Inbox`, which receives hardware details from
your computers on this server. See [windows.md](windows.md).

## Labels

The labels page prints Avery sheets, common label printers, and any size you type in, for
Brady and others. For direct printing, install the maker's Windows driver, choose that
printer in the print window, and set scale to 100% and margins to None. For Brady
Workstation, use **Download for Brady Workstation** and import the file as a list: the QR
column is the address for the code. The short **ID** on each label can be typed into the
search box.

## Sites and companies

**Sites** are your schools or buildings. On the Sites page an Admin links OUs to them, and computers are
placed there by themselves, moving when they move OU. A site chosen on a device itself always wins.
Sites are for finding and sorting: everyone who can sign in sees every site.

**Companies** supply or support devices, own them, or both. A site can belong to an owner, and an owner's
name goes on the labels of its devices. Viewers do not see contact details.

**Admin, Import** adds or updates devices and companies from a CSV file, and shows what will happen first.

## Warranties

The **Warranty** page lists what ends soon, and the Overview counts it. Each device uses the first of these
it has:

1. A date someone typed, or pasted from a supplier's spreadsheet on the Warranty page.
2. The date the PC reports. That needs the maker's own tool on the PC: Lenovo Commercial Vantage, with its
   policy to write warranty information to WMI, or Dell Command | Monitor, if it holds an end date.
3. The purchase date plus the usual length for that kind of device, which an Admin chooses.

Nothing is sent to the makers.

## Look after it

- **Back up:** stop the application pool, copy the whole `data` folder, start it again.
  Keep the copies as safe as the original.
- **Protect:** use BitLocker on the drive, install Windows and app updates, and allow only
  the networks that need it through the firewall. Port 443 is enough.
- **Remove:** run `& 'C:\Program Files\AssetDeskInbox\Inbox.ps1' -Uninstall`, delete the `AssetDesk` website and application pool in IIS Manager, then
  `C:\inetpub\AssetDesk`. That folder holds your data.

## Another web server

`npm run build:iis`, then `npm start` runs the app on `HOST` and `PORT`. Put an HTTPS
proxy on the same machine in front of it. It must pass on the original `Host` header
and add the visitor's address to the end of `X-Forwarded-For`. Set `BEHIND_PROXY=yes`
and `HOST=127.0.0.1`.
