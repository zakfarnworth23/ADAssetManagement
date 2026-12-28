# Setting up stage and prod

Do every step twice, once for stage and once for prod. Keep them separate: their
own database, their own Entra ID app and their own secrets. Start with stage.

## 1. Entra ID

In the [Entra admin centre](https://entra.microsoft.com):

1. **App registrations > New registration.** Name it `Asset Desk (stage)`. Choose
   *Accounts in this organizational directory only*.
2. Add these **Web** redirect URIs, using the address for this environment:
   - `https://assetmanagement.stage.farnworth.org.uk/auth/callback`
   - `https://assetmanagement.stage.farnworth.org.uk/login` (used after signing out)
3. **App roles > Create app role**, three times, for *Users/Groups*. The value must
   match exactly: `Viewer`, `Technician`, `Admin`.
4. **Certificates & secrets > New client secret.** Copy the value. Put its expiry
   date in your calendar, because sign-in stops when it runs out.
5. **Enterprise applications > Asset Desk (stage) > Properties**: set *Assignment
   required* to **Yes**.
6. **Users and groups**: assign people or groups to a role. Nested groups do not count.
7. **Conditional Access**: require MFA for this app, and a compliant device if you can.

| Role | Can |
|---|---|
| Viewer | Look up assets and who has them |
| Technician | Also add, edit, assign, export, print labels, start remote control |
| Admin | Also manage the agent, read the audit log, sign everyone out |

`guide/downloads/New-EntraApp.ps1` does all of this except steps 6 and 7. For stage:
`.\New-EntraApp.ps1 -Address https://assetmanagement.stage.farnworth.org.uk -Name 'Asset Desk (stage)'`

## 2. Supabase

In the Vercel project, open **Storage** and create one Supabase database for stage and
one for prod, in London. Connect the stage one to **Preview** only and the prod one to
**Production** only. That sets `POSTGRES_URL`. Tables are made on first use.

Supabase pauses free databases after about a week without use, and free plans have no
backups to restore from. Use a paid plan for prod before you rely on it.

## 3. Vercel

1. Import the GitHub repository.
2. **Settings > Environments > Production**: set the branch to `prod`.
3. **Settings > Domains**: add `assetmanagement.prod.farnworth.org.uk` for
   Production, and `assetmanagement.stage.farnworth.org.uk` for Preview with the
   branch `stage`. Add the DNS records Vercel shows you to `farnworth.org.uk`.
4. **Settings > Environment Variables**: set these for Production, then again for
   Preview limited to the branch `stage`. Mark the secrets as *Sensitive*.

| Variable | Value |
|---|---|
| `PUBLIC_URL` | This environment's `https://` address |
| `ENVIRONMENT_NAME` | `Stage` on stage. Leave it out on prod |
| `ORG_NAME`, `ASSET_PREFIX` | Printed on labels, such as `My School` and `IT-` |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` | From Entra ID. The last one is secret |

5. Redeploy. If you see "not set up yet", the function log says what is missing.

Vercel's own `*.vercel.app` addresses always answer "This address is not in use".
That is deliberate.

In GitHub, protect `prod` so it changes only by pull request with the *Check*
workflow passing.
