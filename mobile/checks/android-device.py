"""APK checks on a *fresh* disposable AOSP emulator. No grants or CA changes."""
from copy import deepcopy
import os
import pathlib
import re
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET

APK, output = map(pathlib.Path, sys.argv[1:])
package = 'app.crewbot.shell'
serial = os.environ['ANDROID_SERIAL']
assert re.fullmatch(r'emulator-\d+', serial) and APK.is_file()
output.mkdir(parents=True, exist_ok=True)


def adb(*args, timeout=90):
    return subprocess.check_output(['adb', '-s', serial, *map(str, args)], timeout=timeout).decode().strip()


def shell(*args):
    return adb('shell', *args)


def key(name):
    shell('input', 'keyevent', 'KEYCODE_' + name)


def wait(check, timeout=50):
    end = time.monotonic() + timeout
    while not check():
        if time.monotonic() > end:
            raise TimeoutError(check)
        time.sleep(1)


def tree():
    file = '/data/local/tmp/crewbot-ui.xml'
    shell('rm', '-f', file)
    shell('uiautomator', 'dump', file)
    return ET.fromstring(shell('cat', file))


def node(root, name):
    return root.find(f".//node[@resource-id='{package}:id/{name}']")


def capture(label, name, contains=''):
    global last
    def ready():
        global last
        try:
            last = tree()
        except (ET.ParseError, subprocess.CalledProcessError):
            return False
        element = node(last, name)
        return element is not None and contains in element.get('text', '')

    try:
        wait(ready)
    except TimeoutError:
        if 'last' in globals():
            reason = node(last,'config_status')
            if reason is not None:
                print('Current state:', reason.get('text',''), flush=True)
        raise AssertionError('Expected Android control: ' + label + ' / ' + name) from None
    # All input is synthetic. Never export the secret field, even when masked.
    snapshot = deepcopy(last)
    secret = node(snapshot, 'secret_input')
    if secret is not None:
        assert secret.get('password') == 'true'
        secret.set('text', '')
    ET.ElementTree(snapshot).write(output / (label + '.xml'), encoding='utf-8')
    subprocess.run(['adb','-s', serial,'exec-out','screencap','-p'], check=True,
                   stdout=(output / (label + '.png')).open('wb'), timeout=60)
    print('PASS', label, flush=True)


def tap(name):
    target = node(last, name)
    assert target is not None and target.get('enabled') == 'true', name
    x, y, right, bottom = map(int, re.findall(r'\d+', target.get('bounds')))
    shell('input', 'tap', (x+right)//2, (y+bottom)//2)


def launch(*args):
    result = shell('am', 'start', '-W', '-n', package+'/.MainActivity', *args)
    assert 'Status: ok' in result, result


def check_tls(folder):
    # Only an untrusted localhost server. Nothing is installed on the Android trust store.
    keyfile, cert = folder + '/key.pem', folder + '/cert.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
                    '-keyout', keyfile, '-out', cert], check=True, stderr=subprocess.DEVNULL)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, keyfile)
    failed = threading.Event()
    def accept():
        sock, _ = listener.accept()
        sock.settimeout(15)
        try:
            with context.wrap_socket(sock, server_side=True):
                return
        except ssl.SSLError:
            failed.set()

    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        port = 'tcp:' + str(listener.getsockname()[1])
        adb('reverse', '--no-rebind', 'tcp:18741', port)
        try:
            threading.Thread(target=accept, daemon=True).start()
            tap('save_button')
            capture('05-untrusted-https', 'config_status', '连接失败')
            assert failed.wait(5), 'expected TLS handshake rejection at loopback server'
        finally:
            adb('reverse', '--remove', 'tcp:18741')


assert shell('getprop', 'ro.kernel.qemu') == '1'
assert not shell('pm', 'list', 'packages', package), 'requires a fresh emulator'
print(serial, shell('getprop','ro.build.fingerprint'), flush=True)
assert 'Success' in adb('install', str(APK), timeout=150)
installed = shell('dumpsys', 'package', package)
assert 'versionName=0.2.0-rc.6' in installed
print('PASS installed 0.2.0-rc.6', flush=True)
key('WAKEUP')
shell('wm', 'dismiss-keyguard')
launch()
capture('01-first-open', 'save_button', '保存并连接')
assert node(last, 'mode_direct').get('checked') == 'true'
tap('mode_relay')
capture('02-relay', 'secret_label', '配对码')
tap('addr_input')
shell('input','text','http://127.0.0.1')
time.sleep(1)
if 'mInputShown=true' in shell('dumpsys','input_method'):
    key('BACK')
capture('03-key-input','addr_input','http://127.0.0.1')
tap('save_button')
capture('04-http-rejected','config_status','HTTPS')
launch('-a', 'android.intent.action.VIEW', '-d', 'crewbot://pair?server=wss://127.0.0.1:18741')
capture('04-link','addr_input','https://127.0.0.1:18741')
tap('mode_direct')
capture('04-direct','secret_label','32')
tap('secret_input')
shell('input', 'text', 'x'*32)
time.sleep(2)
if 'mInputShown=true' in shell('dumpsys','input_method'):
    key('BACK')
capture('04-masked','save_button')
with tempfile.TemporaryDirectory() as tmp:
    check_tls(tmp)

pid = shell('pidof',package)
key('HOME')
wait(lambda: package not in next((line for line in shell('dumpsys','window').splitlines()
                                 if 'mCurrentFocus=' in line), package))
key('SLEEP')
wait(lambda: 'mWakefulness=Asleep' in shell('dumpsys','power') or 'mWakefulness=Dozing' in shell('dumpsys','power'))
key('WAKEUP')
wait(lambda: 'mWakefulness=Awake' in shell('dumpsys','power'))
shell('wm','dismiss-keyguard')
launch()
capture('06-resumed','config_status','连接失败')
assert pid == shell('pidof',package)
print('PASS HOME, sleep, wake and resume same process')
shell('am','force-stop',package)
launch()
capture('07-reopened','save_button')
assert node(last,'addr_input').get('text') in ('','https://crewbot.example.internal')
assert not node(last,'secret_input').get('text')
assert 'Success' in adb('uninstall',package)
print('PASS no connection after force-stop, uninstalled')
