# Windows: the agent and remote control

Try both on a test machine first.

## The Active Directory agent

The agent reads Active Directory and sends it to the app. It runs on an ordinary server, such as the
app server, as a **service account that can read Active Directory but not change it**. Nothing of
Asset Desk needs to keep running on a domain controller.

It is the same command everywhere, in PowerShell as administrator:

    irm https://assetdesk.farnworth.org.uk/agent.ps1 | iex

1. **On a domain controller, as a domain administrator.** Say which server will run the agent. It
   makes the service account `AssetDeskAgent$`, which only that server can use, and offers to make the
   Group Policy for hardware details. If your forest has no key for service accounts it offers to
   create one. With more than one domain controller, that takes ten hours to be ready.
2. **In the app**, open **Admin, Agent** and choose **New token**.
3. **On the server you named, with a domain account that is an administrator of that server, but not a
   domain administrator.** An account that exists only on that server can't read Active Directory. Yours
   is used only while setting up: from then on the agent uses the service account. It installs the Active Directory tools if
   they are missing, asks for the app's address and token, and shows your domain as a tree. Tick the
   OUs whose computers belong in the register. You can change this later on the **Agent** page: the
   newest choice counts.

If the server does not know the site's certificate, it shows the fingerprint and asks.

### Moving it off a domain controller

Before version 1.7.0 the agent ran on a domain controller as NETWORK SERVICE, which there means the
domain controller itself. That can do far more than read. Follow the same three steps. A new token
stops the old agent from sending. When the Agent page shows the new server, run the command on the
domain controller once more, and it removes the old one.

### What the account can do

It is a group managed service account, in no groups but the one every computer is in. Windows makes and changes its
password, and nobody sees it. It can read what any ordinary account can: no password data, and nothing
it can change, unless your domain gives ordinary accounts more. The agent refuses an account that is in an administrators' or operators' group.
It can't notice rights that someone gave the account directly on an OU, so give it none.

Without the service account, the agent can use the server's own computer account, which is also an
ordinary one, but is shared with other Windows services on that server.

### If the agent does not start

- **0x80070569** (logon type): a Group Policy controls **Log on as a batch job** or **Log on as a
  service** on that server. Add `AssetDeskAgent$` to it.
- **0x8007052E** (password): the server can't use the account. Run the command on a domain controller
  again and choose this server. Then run `klist purge -li 0x3e7` on the server, or restart it.
- **"can't see which people are disabled"**: your domain hides that from ordinary accounts. In Active
  Directory Users and Computers, give `AssetDeskAgent$` **Read** access to the user objects in your
  OUs. The agent stops rather than report everyone as having left.

### Updating

Run the command on the server that runs the agent. Now and then, run it on a domain controller too:
the Group Policy carries the script that computers run. The agent can also update itself, without
that website:

    & 'C:\Program Files\AssetDesk\AssetDeskAgent.ps1' -Update

**Never run a command on a domain controller that points at the app server.** The agent and the
remote control helper come only from GitHub, so that a break-in on the app server can't spread.

Without internet access, download `AssetDeskAgent.ps1` from the release on another PC. Check that
`Get-FileHash` gives the SHA-256 shown beside it on GitHub, copy it over, and run it with `-Setup`.

It checks for work every two minutes and reads Active Directory every hour. Its log is
`C:\ProgramData\AssetDesk\agent.log`. If people sign in with AD, it also says who is in the app's three
groups, so that someone removed from one loses access within a few minutes. If you change which groups
the app uses, install the agent again.

To send only some people, add `-UserOU 'OU=Staff,DC=school,DC=local'`. Send no more than
you need: pupils' names are personal data.

If your organisation signs its scripts, sign this one too.

## Hardware details

No server logs in to your computers, and nothing is installed on them. The Group Policy
**Asset Desk inventory** has each computer run a short script that reads its own maker,
model, serial number, processor, memory, drives, battery, monitors, network and security
settings, and hands them in once a day. It does not read files or
installed programs.

It can also show who is signed in to each computer, or was last. The agent asks before turning
this on, because it is personal data: tell your staff and pupils. Computers report when someone
signs in, unlocks or signs out, which shows within a minute or two, and only the latest is kept, not a history. Technicians and Admins see it.

- The script is in the policy's folder in SYSVOL, where only domain administrators can
  change it. Its source is `agent/Get-DeviceDetails.ps1`.
- Computers hand details in to the encrypted share `AssetDesk$` on the **app server**, never
  on a domain controller. The Asset Desk installer sets it up there. It holds at most 500 MB,
  so no computer can fill the server's disk. Each computer can add a file but not see, change or delete another's. Windows records which
  computer wrote each file, and the agent ignores a file about any other computer.
- Opening a device's page as a Technician, or pressing **Refresh**, leaves a note there.
  Computers keep a light watch for it, so the answer usually shows within half a minute.

To change which OUs hand in details, download `AssetDeskAgent.ps1` from GitHub, and on a domain controller run
`.\AssetDeskAgent.ps1 -ChooseOUs`

To stop, delete the policy in Group Policy Management. A computer whose details do not
arrive: run `gpupdate /force` on it, then look for the task *Asset Desk inventory*. On the app
server, look in `C:\ProgramData\AssetDeskInbox\inbox.log`, and check that computers can reach
it on port 445.

The cloud version on Vercel has no server for computers to send to, so it has no hardware
details.

## Remote control

Download `Install-RemoteControl.ps1` from the latest GitHub release. On each technician's PC, as
administrator:

    .\Install-RemoteControl.ps1 -Domain school.local

### Technicians on a Mac

Windows App for Mac cannot join someone's live session: only `mstsc` can, and an RDP
file has no setting for it. So a Windows computer does the joining, and the Mac shows
its window.

1. Choose a Windows Server that is always on and is **not** a domain controller. Two
   technicians can use it at once for administration. For more, it needs Remote
   Desktop Services licences.
2. Turn on Remote Desktop, with a certificate the Macs trust, and allow only your
   technicians to sign in. Require MFA through your VPN or gateway.
3. On it, run `.\Install-RemoteControl.ps1 -Domain school.local -MacHost`
4. Set `REMOTE_CONTROL_HOST` in the web app to its full name, then redeploy or restart.
5. Put [Windows App](https://apps.apple.com/app/windows-app/id1295203466) on each Mac.

**Start remote control** then downloads an RDP file and copies the computer's name.
Open the file, sign in, and press Enter when it suggests the computer. The person is
asked for permission in the same way.

This is for technicians who *use* a Mac. A Mac cannot be controlled this way.

### The computers to be controlled

Then use Group Policy on them:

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
