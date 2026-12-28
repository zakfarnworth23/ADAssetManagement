# Windows: the agent and remote control

Try both on a test machine first.

## The domain controller agent

It needs the ActiveDirectory PowerShell module, which most domain controllers
already have, and outgoing HTTPS to this app.

1. In the app, open **Agent** and choose **New token**.
2. Copy `AssetDeskAgent.ps1` to the server, read it, and run as administrator:

       .\AssetDeskAgent.ps1 -Install -ServerUrl https://assetmanagement.prod.farnworth.org.uk

   To send only some people, add `-UserOU 'OU=Staff,DC=school,DC=local'`. Send no
   more than you need: pupils' names are personal data.

It runs every hour as NETWORK SERVICE, not as an administrator. Its log is
`C:\ProgramData\AssetDesk\agent.log`. A server can report to one environment, so
use `npm run demo-data` for stage instead of real people.

If your organisation signs its scripts, sign this one too.

## Remote control

On each technician's PC, as administrator:

    .\Install-RemoteControl.ps1 -Domain school.local

Then use Group Policy on the computers to be controlled:

| Setting | Value |
|---|---|
| Computer Configuration > Administrative Templates > Windows Components > Remote Desktop Services > Remote Desktop Session Host > Connections > **Set rules for remote control of Remote Desktop Services user sessions** | Enabled, **Full Control with user's permission** |
| Same folder > **Allow users to connect remotely by using Remote Desktop Services** | Enabled |
| Windows Firewall, inbound | Allow *Remote Desktop - Shadow (TCP-In)* and *File and Printer Sharing (SMB-In)*, **only from technicians' addresses** |
| Registry `HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server`, `AllowRemoteRPC` | DWORD `1` |

Technicians must be administrators of those computers, and both computers must be
on the school network or VPN. Someone must be signed in to accept. The Group
Policy is what enforces permission, so do not choose a "without user's
permission" option.
