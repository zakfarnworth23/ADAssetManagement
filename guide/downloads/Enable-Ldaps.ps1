# Turns on encrypted LDAP (LDAPS) on this domain controller, using a certificate it makes itself.
# In PowerShell, as administrator, on each domain controller:
#
#   irm https://<this site>/downloads/Enable-Ldaps.ps1 | iex
#
# If you run your own certificate authority (AD CS), use a certificate from that instead.
& {
    $ErrorActionPreference = 'Stop'
    $me = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Open PowerShell with "Run as administrator", then paste the command again.'
    }
    $computer = Get-CimInstance Win32_ComputerSystem
    if ($computer.DomainRole -lt 4) { throw 'Run this on a domain controller.' }
    $name = "$($computer.DNSHostName).$($computer.Domain)".ToLower()

    # Connects the way the app does, and returns the certificate that the domain controller shows.
    function Get-LdapsCertificate {
        $tcp = New-Object Net.Sockets.TcpClient
        try {
            if (-not $tcp.ConnectAsync($name, 636).Wait(5000)) { return }
            $stream = New-Object Net.Security.SslStream($tcp.GetStream(), $false, [Net.Security.RemoteCertificateValidationCallback] { $true })
            $stream.AuthenticateAsClient($name, $null, [Security.Authentication.SslProtocols]::Tls12, $false)
            New-Object Security.Cryptography.X509Certificates.X509Certificate2 $stream.RemoteCertificate
        }
        catch { Write-Verbose "LDAPS is not answering yet: $_" }
        finally { $tcp.Close() }
    }

    $certificate = Get-LdapsCertificate
    if ($certificate) {
        Write-Host "$name already offers LDAPS, so nothing was changed on it."
        if ($certificate.Subject -ne $certificate.Issuer) {
            Write-Host "Its certificate comes from: $($certificate.Issuer)"
            Write-Host 'The app server needs to trust that issuer. Add the issuer''s root certificate to its Trusted Root store.'
            return
        }
    }
    else {
        Write-Host "Making a certificate for $name..."
        $certificate = New-SelfSignedCertificate -Subject "CN=$name" -DnsName $name -CertStoreLocation Cert:\LocalMachine\My `
            -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy NonExportable `
            -Provider 'Microsoft RSA SChannel Cryptographic Provider' -KeySpec KeyExchange -KeyUsage DigitalSignature, KeyEncipherment `
            -TextExtension '2.5.29.37={text}1.3.6.1.5.5.7.3.1' -NotAfter (Get-Date).AddYears(2)
        # Active Directory uses a certificate only if this computer trusts it.
        $root = New-Object Security.Cryptography.X509Certificates.X509Store 'Root', 'LocalMachine'
        $root.Open('ReadWrite')
        $root.Add((New-Object Security.Cryptography.X509Certificates.X509Certificate2 (, $certificate.RawData)))
        $root.Close()

        # Ask Active Directory to pick it up now, without a restart.
        try {
            $rootDse = [ADSI]"LDAP://$name/RootDSE"
            $rootDse.Put('renewServerCertificate', 1)
            $rootDse.SetInfo()
        }
        catch { Write-Host 'Waiting for Active Directory to notice the certificate...' }
        for ($try = 0; $try -lt 20; $try++) {
            $shown = Get-LdapsCertificate
            if ($shown -and $shown.Thumbprint -eq $certificate.Thumbprint) { break }
            Start-Sleep -Seconds 3
        }
        if (-not $shown) {
            throw "The certificate is in place, but LDAPS is not answering yet. Restart this domain controller when it is safe to, then run this again."
        }
        Write-Host "LDAPS is working on $name." -ForegroundColor Green
    }

    # Only the public half goes to the app server. The private key never leaves this computer.
    $public = [Convert]::ToBase64String($certificate.RawData)
    Write-Host "`nNow paste this on the APP SERVER, in PowerShell as administrator:`n" -ForegroundColor Cyan
    Write-Host "`$s = New-Object Security.Cryptography.X509Certificates.X509Store 'Root','LocalMachine'; `$s.Open('ReadWrite'); `$s.Add([Security.Cryptography.X509Certificates.X509Certificate2][Convert]::FromBase64String('$public')); `$s.Close(); 'Trusted $name'"
    Write-Host "`nThen run the Asset Desk installer again. This certificate lasts until $($certificate.NotAfter.ToString('d MMMM yyyy'))."
}
