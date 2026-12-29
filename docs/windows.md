# Windows: the agent and remote control

Try both on a test machine first.

## The domain controller agent

It needs Windows PowerShell and the ActiveDirectory module, which most domain
controllers already have, and outgoing HTTPS to this app.

1. In the app, open **Agent** and choose **New token**.
2. On the domain controller, in PowerShell as administrator:

       irm https://assetdesk.farnworth.org.uk/agent.ps1 | iex

   It downloads the agent from the latest GitHub release and checks it, then asks for your app's
   address, such as `https://assets.school.local`.
3. If it does not know the site's certificate, it shows the fingerprint and asks.
4. A window shows your domain as a tree. Tick the OUs whose computers belong in the
   register. You can change this later here or on the **Agent** page: the
   newest choice counts.
5. It offers to make a Group Policy for hardware details. See below.

Run the same command to update it. It keeps the token and OUs, and asks nothing. From version 1.6.0
the agent can also update itself, without that website:

    & 'C:\Program Files\AssetDesk\AssetDeskAgent.ps1' -Update

**Never run a command on a domain controller that points at the app server.** The agent and the
remote control helper come only from GitHub, so that a break-in on the app server can't spread.

If the domain controller has no internet access, download `AssetDeskAgent.ps1` from the release on
another PC. Check that `Get-FileHash` gives the SHA-256 shown beside it on GitHub, copy it over, and
run it there with `-Update`, or with `-Install -ServerUrl https://assets.school.local`.

It checks for work every two minutes and reads Active Directory every hour, as NETWORK
SERVICE, not as an administrator. Its log is `C:\ProgramData\AssetDesk\agent.log`. If people
sign in with AD, it also says who is in the app's three groups, so that someone removed from
one loses access within a few minutes. If you change which groups the app uses, install the
agent again.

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

To change which OUs hand in details, on the domain controller:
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
