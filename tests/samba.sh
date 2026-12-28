#!/bin/bash
# Starts a throwaway Active Directory domain controller (Samba) for tests/ad.test.ts.
# Needs root, and: apt-get install samba samba-ad-dc winbind
# Usage: tests/samba.sh <new folder>
set -euo pipefail
folder=$1
mkdir -p "$folder"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout "$folder/key.pem" -out "$folder/cert.pem" 2>/dev/null
chmod 600 "$folder/key.pem"
# The system's own Python has Samba's modules. Another Python may be first on the path.
tool() { /usr/bin/python3${PYTHON_MINOR:-} /usr/bin/samba-tool "$@"; }
tool domain provision --realm=SCHOOL.TEST --domain=SCHOOL --adminpass='Adm1n-Pass!' --server-role=dc \
  --dns-backend=NONE --targetdir="$folder/dc" --host-name=dc1 >"$folder/provision.log" 2>&1
conf="$folder/dc/etc/smb.conf"
sed -i "/^\[global\]/a tls keyfile = $folder/key.pem\ntls certfile = $folder/cert.pem\ntls cafile = $folder/cert.pem\nserver services = ldap, kdc, cldap" "$conf"
db=(-H "$folder/dc/private/sam.ldb")
tool user create mallory 'Mallory-Pass1!' --given-name=mallory --surname=Person "${db[@]}"
for user in tech teacher admin viewer victim gone; do
  tool user create "$user" 'Right-Pass1!' --given-name="$user" --surname=Person "${db[@]}"
done
for group in Admins Technicians Viewers Inner; do tool group add "Desk $group" "${db[@]}"; done
tool group addmembers 'Desk Admins' admin,victim "${db[@]}"
tool group addmembers 'Desk Viewers' viewer,mallory,gone,tech "${db[@]}"
tool group addmembers 'Desk Inner' tech "${db[@]}"
tool group addmembers 'Desk Technicians' 'Desk Inner' "${db[@]}"
tool user disable gone "${db[@]}"
samba -D -s "$conf" --debuglevel=1 --option="log file=$folder/samba.log"
for _ in $(seq 40); do (exec 3<>/dev/tcp/localhost/636) 2>/dev/null && exit 0; sleep 0.5; done
echo 'Samba did not start.' >&2
tail -n 40 "$folder/samba.log" >&2 || true
exit 1
