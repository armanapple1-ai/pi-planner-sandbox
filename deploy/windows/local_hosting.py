"""CMD/Python entry point for local shared hosting; never invokes PowerShell."""
import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import urllib.request

if os.name != 'nt':
    raise SystemExit('This hosting launcher is for Windows.')
from hosting_windows import make_certificate, owner_sid, private_directory, process_identity

APP = Path(__file__).absolute().parents[2] / 'app'
DATABASE = Path(os.environ.get('PI_PLANNER_DB') or APP / 'planner.sqlite3').resolve()
IDENTIFIER = hashlib.sha256(str(APP).lower().encode()).hexdigest()[:16].upper()
RUNTIME = Path(os.environ['USERPROFILE']) / '.pi-planner-hosting' / IDENTIFIER


def read_settings():
    local = Path(os.environ['LOCALAPPDATA'])
    candidates = [RUNTIME/'settings.json',local/'PIPlanner3-hosting/settings.json',
                  local/'Packages/OpenAI.Codex_2p2nqsd0c76g0/LocalCache/Local/PIPlanner3-hosting/settings.json']
    for file in candidates:
        if not file.is_file():
            continue
        config = json.loads(file.read_text(encoding='utf-8-sig'))
        if os.path.normcase(config['AppFolder']) != os.path.normcase(str(APP)):
            continue
        if config.get('Machine',os.environ['COMPUTERNAME']).casefold() != os.environ['COMPUTERNAME'].casefold():
            continue
        if config.get('OwnerSid',owner_sid()) != owner_sid():
            continue
        for field in ['Certificate','PrivateKey']:
            actual = file.parent/'tls'/Path(config[field]).name
            if actual.is_file():
                config[field] = str(actual)
        config['Runtime'] = str(file.parent)
        return config
    raise RuntimeError('This PC/account is not configured. Run Start PI Planner 5.bat here and choose 4 (Shared website: set up) first.')


def environment():
    return {**os.environ,'PI_PLANNER_DB':str(DATABASE),
            'PI_PLANNER_ACCESS_POLICY':str(APP/'access-policy.json'),
            'PYTHONUNBUFFERED':'1','PYTHONIOENCODING':'utf-8'}


def assigned(address):
    ipaddress.IPv4Address(address)
    with socket.socket() as probe:
        probe.bind((address,0))


def choose_address(requested):
    if requested:
        assigned(requested)
        return requested
    choices = []
    # UDP connect selects a local route; no datagram is sent.
    with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as probe:
        try:
            probe.connect(('192.0.2.1',9))
            choices.append(probe.getsockname()[0])
        except OSError:
            pass
    try:
        choices.extend(info[4][0] for info in socket.getaddrinfo(socket.gethostname(),None,socket.AF_INET))
    except OSError:
        pass
    valid = []
    for address in dict.fromkeys(choices):
        ip = ipaddress.IPv4Address(address)
        if ip.is_loopback or ip.is_link_local or ip.is_unspecified:
            continue
        try:
            assigned(address)
            valid.append(address)
        except OSError:
            continue
    if not valid:
        raise RuntimeError('No reachable local IPv4 address was found. Connect to the internal network first.')
    if len(valid)==1:
        return valid[0]
    print('Choose the address colleagues can reach:')
    for index,address in enumerate(valid,1):
        print(f'{index}. {address}')
    selection = int(input('Connection number: '))
    if not 1<=selection<=len(valid):
        raise ValueError('Invalid connection number.')
    return valid[selection-1]


def arguments(config):
    runtime = Path(config['Runtime'])
    return [config['Python'],'-B','-u','server.py','--edition','sandbox',
            '--public-url',config['Url'],'--host',config['Address'],'--port',str(config['Port']),
            '--tls-cert',config['Certificate'],'--tls-key',config['PrivateKey'],
            '--backup-dir',str(runtime/'backups'),'--log-dir',str(runtime/'logs')]


def validate(config):
    try:
        assigned(config['Address'])
    except OSError as error:
        raise RuntimeError('This PC no longer has the configured address. Update its URL/certificate deliberately.') from error
    for path in [config['Python'],config['Certificate'],config['PrivateKey'],DATABASE]:
        if not Path(path).is_file():
            raise FileNotFoundError(f'Required file is missing on THIS PC: {path}')
    ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(config['Certificate'],config['PrivateKey'])


def check(config):
    validate(config)
    print(f"Colleagues' address: {config['Url']}",flush=True)
    return subprocess.call(arguments(config)+['--check-offline'],cwd=APP,env=environment())


def setup(address,port):
    if (RUNTIME/'settings.json').exists():
        config = read_settings()
        print(f"Already configured: {config['Url']}. Existing keys are retained.",flush=True)
        return check(config)
    if not DATABASE.is_file():
        raise FileNotFoundError(f'Existing planner database is missing: {DATABASE}')
    address = choose_address(address)
    with socket.socket() as probe:
        probe.bind((address,port))
    private_directory(RUNTIME)
    tls = RUNTIME/'tls'
    tls.mkdir(exist_ok=True)
    cert_path,key_path = tls/'server.crt.pem',tls/'server.key.pem'
    if cert_path.exists() or key_path.exists():
        raise RuntimeError('An incomplete setup left key material. Existing keys will not be overwritten; investigate before retrying.')
    share = APP.parent/'Share with colleagues'
    share.mkdir(exist_ok=True)
    # Prove the public folder is writable before generating the private material.
    import tempfile
    with tempfile.TemporaryFile(dir=share):
        pass
    print('Creating this PC\'s HTTPS certificate with Windows cryptography...',flush=True)
    certificate,cert_pem,key_pem,expiry = make_certificate(address)
    cert_path.write_text(cert_pem,encoding='ascii')
    key_path.write_text(key_pem,encoding='ascii')
    fingerprint = hashlib.sha256(certificate).hexdigest().upper()
    config = dict(AppFolder=str(APP),Machine=os.environ['COMPUTERNAME'],OwnerSid=owner_sid(),
                  Address=address,Port=port,Url=f'https://{address}:{port}',Python=sys.executable,
                  Certificate=str(cert_path),PrivateKey=str(key_path),CertificateSha256=fingerprint,
                  Expires=expiry,Runtime=str(RUNTIME))
    validate(config)
    (share/'PI-Planner.cer').write_bytes(certificate)
    (share/'README.txt').write_text(f'''PI PLANNER ON {config['Machine']}
{config['Url']}

Send only these public files to colleagues. Keep the host PC awake and connected.
On each Windows account, including the host: double-click PI-Planner.cer,
Install Certificate > Current User > Place all certificates > Browse >
Trusted Root Certification Authorities > Next > Finish.
Confirm this certificate with the host through a separate trusted channel before
accepting Windows' warning. Reopen Chrome/Edge and use the URL above.
Do not ignore a remaining HTTPS warning. Company policies may block installation.

SHA-256 fingerprint: {fingerprint}
CMD verification: certutil -hashfile PI-Planner.cer SHA256
Expires: {expiry[:10]}
Address changes require a new URL/certificate. Never share a private key or database.
''',encoding='utf-8')
    (RUNTIME/'settings.json').write_text(json.dumps(config,indent=2),encoding='utf-8')
    print(f"HTTPS configured for THIS PC: {config['Url']}",flush=True)
    return check(config)


def recorded(config):
    file = Path(config['Runtime'])/'python-server-process.json'
    if not file.is_file():
        return None
    record = json.loads(file.read_text())
    if record['app'].lower()!=str(APP).lower() or record['url']!=config['Url']:
        raise RuntimeError('Process record belongs to a different installation. No process was stopped.')
    expected = record['identity']
    if expected['python'] != os.path.normcase(config['Python']):
        raise RuntimeError('Process record names a different Python installation.')
    actual = process_identity(expected['pid'])
    if actual is None:
        return None
    if actual!=expected:
        raise RuntimeError('Recorded PID has been reused. No process was stopped.')
    return expected


def start(config):
    validate(config)
    if recorded(config):
        print(f"Shared PI Planner is already running: {config['Url']}")
        return 0
    with socket.socket() as probe:
        try:
            probe.bind((config['Address'],config['Port']))
        except OSError as error:
            raise RuntimeError('The port is in use. Stop the older server in its own window first. No process was stopped.') from error
    # A lifetime lease prevents two launchers racing to overwrite the PID record.
    import msvcrt
    lock = Path(config['Runtime'])/'python-launcher.lock'
    with lock.open('a+b') as lease:
        lease.seek(0,2)
        if not lease.tell():
            lease.write(b'0'); lease.flush()
        lease.seek(0)
        msvcrt.locking(lease.fileno(),msvcrt.LK_NBLCK,1)
        print(f"Colleagues' address: {config['Url']}",flush=True)
        print('Keep this CMD window open and this PC awake. Ctrl+C stops the server.',flush=True)
        child = subprocess.Popen(arguments(config),cwd=APP,env=environment())
        try:
            identity = process_identity(child.pid)
            if identity is None:
                return child.wait()
            record = dict(identity=identity,app=str(APP),url=config['Url'])
            (Path(config['Runtime'])/'python-server-process.json').write_text(json.dumps(record),encoding='utf-8')
            return child.wait()
        except KeyboardInterrupt:
            if child.poll() is None:
                child.terminate()
            return child.wait()
        finally:
            if child.poll() is None:
                child.terminate(); child.wait()


def stop(config):
    identity = recorded(config)
    if not identity:
        print('No server started by this CMD launcher is running. Stop any older server in its own window.')
        return 0
    process_identity(identity['pid'],kill=True,expected=identity)
    print('Shared PI Planner stopped. Saved data is retained.')
    return 0


def main():
    parser = argparse.ArgumentParser(description='PI Planner shared hosting through CMD and Python, without PowerShell.')
    parser.add_argument('action',choices=['setup','start','stop','check'])
    parser.add_argument('--address','-Address',default='')
    parser.add_argument('--port','-Port',type=int,default=8443)
    args = parser.parse_args()
    if sys.version_info<(3,11):
        raise RuntimeError('Python 3.11 or newer is required on THIS PC.')
    if not 1<=args.port<=65535:
        raise ValueError('Port must be between 1 and 65535.')
    if args.action=='setup':
        return setup(args.address,args.port)
    config = read_settings()
    return {'start':start,'stop':stop,'check':check}[args.action](config)


if __name__=='__main__':
    try:
        raise SystemExit(main())
    except (OSError,RuntimeError,ValueError,KeyError,EOFError) as error:
        print(f'PI Planner hosting error: {error}',file=sys.stderr)
        print('No security policy was changed. Copy this full message if setup cannot continue.',file=sys.stderr)
        raise SystemExit(1)
