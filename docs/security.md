# Security

## What the app enforces

- **One way in at a time.** On Vercel it is always Entra ID. On your own server it is Entra ID
  or Active Directory over LDAPS, limited to three AD groups. Entra ID uses PKCE, state, nonce and signature checks, for one
  tenant. The development password works only on localhost, never on a real site.
- **Closed by default.** `src/middleware.ts` lists every page and the role it needs.
  A page that is not listed cannot be opened.
- **Refuses to run unsafely.** No HTTPS, half-set Entra ID or an unencrypted
  database address means every page answers 503.
- **Short sessions.** One hour idle, eight hours at most, held on the server so they
  can be ended at once. Cookies are `__Host-`, HttpOnly and Secure.
- **No cross-site use.** Form posts must come from this app's own address, and the
  content security policy allows no inline or outside scripts.
- **Active Directory is read-only to it.** The agent runs on an ordinary server as a service account
  that is in no privileged groups, with a password that only Windows knows. It only makes outgoing
  calls. The app can ask it for one thing: to read Active Directory again now. Which groups it reports
  on is shown when it is installed, and the app can't change that afterwards. Making the account and the
  Group Policy needs a domain administrator, once, on a domain controller.
- **A break-in on the app server stops there.** It gives out no scripts for anyone to run. The agent
  and the remote control helper come from GitHub releases, and are checked against the SHA-256 that
  GitHub recorded. The agent refuses a changed or older version, and asks before it watches other
  groups than the ones it was installed with.
- **Access ends quickly.** With AD sign-in, someone removed from a group is signed out, or
  loses the higher role, within a few minutes. The agent's answer can only take access away.
- **No account can log in to every computer.** Each computer reads itself and hands the
  result in, to a folder on the app server with a hard size limit. It cannot see or fake
  another's.
- **Remote control uses the technician's own Windows rights.** The app holds no
  Windows password. The helper opens only computers in your domain.
- **A private database.** Supabase publishes its `public` schema through a web API. These
  tables are in a schema of their own that it does not publish, with row level security
  on and no rules that let anyone in. The connection is encrypted, and Supabase's
  certificate is checked.
- **An audit log** the app cannot change or delete.

`npm test` attacks the finished build to check these.

## What it cannot do for you

- Active Directory sign-in has no MFA. Keep that version on your own network or VPN, or use
  Entra ID.
- With Entra ID, removing someone's role takes effect at their next sign-in, up to eight
  hours later. To cut them off now, use **Audit log > Sign everyone out**.
- Whoever controls the GitHub repository, or the guide's website, controls what administrators run.
  Require MFA on both, and keep the owners few.
- Anyone with the Supabase, Vercel or GitHub accounts, or admin rights on an IIS server, controls the app and can alter
  its data, audit log included. Use MFA and few owners.
- The audit log records that remote control was *requested*. Windows event logs show
  what happened next.
- Names of staff and pupils are stored with Vercel and Supabase, or on your server if you use IIS. Do a data protection
  impact assessment and check their agreements first.
- Back up the database, and update packages (`npm outdated`, `npm audit`) regularly.
- Have it independently tested before relying on it for real data.

## Scanning the code

Every change runs `tests/lint.ps1`, which checks each PowerShell script with two free tools: Microsoft's
PSScriptAnalyzer, and InjectionHunter for command injection. A new problem fails the check. The few
findings a person has read and accepted are listed in that file, with the reason. Semgrep scans the
rest of the code, from its own website.
