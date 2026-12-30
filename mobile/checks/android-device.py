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


def wait(check, timeout=145):
    end = time.monotonic() + timeout
    while not check():
        if time.monotonic() > end:
            raise TimeoutError(check)
        time.sleep(1)


def tree():
    # The software AVD can fall asleep between the screenshot and the next
    # interaction. Only foreground checks use tree(), never the sleep assertion.
    if re.search(r'mWakefulness=(Asleep|Dozing)', shell('dumpsys', 'power')):
        print('Waking the idle AVD before reading foreground controls', flush=True)
        key('WAKEUP')
        wait(lambda: 'mWakefulness=Awake' in shell('dumpsys', 'power'))
        shell('wm', 'dismiss-keyguard')
    file = '/data/local/tmp/crewbot-ui.xml'
    # The bridge returns success with no file during focus transitions.
    # Every caller polls a fresh tree, including the cold-start ANR handler.
    try:
        shell('rm', '-f', file)
        message = adb('shell', 'uiautomator', 'dump', file, timeout=140)
        if 'ERROR:' in message:
            return None
        return ET.fromstring(shell('cat', file))
    except (ET.ParseError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return None


def node(root, name):
    return root.find(f".//node[@resource-id='{package}:id/{name}']")


def wait_system_dialog(root):
    # In software emulation the launcher or System UI can stall on first boot.
    # Never click through an app failure, a permission prompt or an unknown dialog.
    if not any(n.get('package') == 'android' for n in root.iter('node')):
        return False
    button = root.find(".//node[@resource-id='android:id/aerr_wait']")
    heading = next((n.get('text','') for n in root.iter('node')
                    if "responding" in n.get("text","")), '')
    focus = next((v.strip() for v in shell('dumpsys','window').splitlines() if 'mCurrentFocus=' in v), '')
    print('Android dialog:',focus,flush=True)
    assert not (package in focus and 'Responding' in focus), 'CrewBot ANR'
    os_process = re.search(r'Not Responding: (?:system|com\.android\.(?:systemui|launcher3|inputmethod\.latin))([} ]|$)', focus)
    if button is None or not os_process:
        print('System window controls:', [n.get('resource-id','').split('/')[-1]
              for n in root.iter('node') if n.get('resource-id')], flush=True)
        return False
    print('Waiting for slow AOSP process:', heading, flush=True)
    touch(button)
    time.sleep(5)
    return True


def reveal(ui, name):
    # A small screen or the soft keyboard can clip controls out of the
    # accessibility tree. Scroll the native panel, never guess a button.
    panel = node(ui,'config_panel')
    if panel is None or panel.get('scrollable') != 'true':
        return False
    l, t, r, b = map(int,re.findall(r'\d+',panel.get('bounds')))
    x, top, bottom = (l+r)//2, t+(b-t)//4, b-(b-t)//4
    if name in ('mode_direct','mode_relay','addr_input'):
        top, bottom = bottom, top
    shell('input','swipe',x,bottom,x,top,420)
    time.sleep(1)
    return True


def capture(label, name, contains=''):
    global last
    retried_mode = False
    def ready():
        global last
        nonlocal retried_mode
        ui = tree()
        if ui is None:
            return False
        last = ui
        if wait_system_dialog(last):
            return False
        # During first boot Android may still be drawing the launcher when
        # input starts. Only retry selecting an unchecked mode, never submit.
        if name == 'secret_label' and not retried_mode:
            choice = 'mode_relay' if label == '02-relay' else 'mode_direct'
            radio = node(last, choice)
            if radio is not None and radio.get('checked') == 'false':
                retried_mode = True
                tap(choice)
                return False
        element = node(last, name)
        if element is None:
            if name in ('save_button','config_status','addr_input'):
                reveal(last, name)
            return False
        return contains in element.get('text', '')

    try:
        wait(ready, 220)
    except TimeoutError:
        print('Timeout waiting for screen', label, flush=True)
        print('Window state:',
              next((v.strip() for v in shell('dumpsys','power').splitlines() if 'mWakefulness=' in v), ''),
              next((v.strip() for v in shell('dumpsys','window').splitlines() if 'mCurrentFocus=' in v), ''), flush=True)
        if 'last' in globals():
            print('Visible packages:', sorted({e.get('package','') for e in last.iter('node')}), flush=True)
            for key_id in ('mode_direct','mode_relay'):
                control = node(last, key_id)
                if control is not None:
                    print(key_id,control.get('checked'),control.get('bounds'),flush=True)
            reason = node(last,'config_status')
            if reason is not None:
                print('Current state:', reason.get('text',''), flush=True)
        raise AssertionError('Expected Android control: ' + label + ' / ' + name) from None
    assert shell('pidof',package).isdigit(), 'activity process missing: ' + label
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
    global last
    def available():
        global last
        ui = tree()
        if ui is None or wait_system_dialog(ui):
            return False
        last = ui
        target = node(ui, name)
        if target is None:
            reveal(ui, name)
            return False
        if name == 'save_button':
            # Read the current form after a system dialog. Never retry a submit.
            if not any('mCurrentFocus=' in line and package+'/' in line
                       for line in shell('dumpsys', 'window').splitlines()):
                return False
        return target.get('enabled') == 'true'
    target = node(last, name)
    if name == 'save_button' or target is None or target.get('enabled') != 'true':
        print('Locating visible control:',name,flush=True)
        wait(available, 220)
    target = node(last, name)
    assert target is not None and target.get('enabled') == 'true', name
    touch(target)


def touch(target):
    x, y, right, bottom = map(int, re.findall(r'\d+', target.get('bounds')))
    assert right>x and bottom>y
    shell('input', 'tap', (x+right)//2, (y+bottom)//2)


def type_into(name, value):
    # Only edit the unsubmitted synthetic field, never retry a connection.
    # An OS stall can consume all or part of an Android input sequence.
    tap(name)
    entries = 0
    def entered():
        nonlocal entries
        ui = tree()
        if ui is None or wait_system_dialog(ui):
            return False
        field = node(ui, name)
        if field is None:
            reveal(ui, name)
            return False
        secret = field.get('password') == 'true'
        shown = field.get('text','')
        if entries:
            if not secret and shown == value:
                return True
            # Some images suppress even the number of dots. A failed or
            # incomplete code then fails the separate server-side TLS check.
            if secret and len(shown) in (0,len(value)):
                return True
        if field.get('focused') != 'true':
            touch(field)
            return False
        if not any('mCurrentFocus=' in line and package+'/' in line for line in shell('dumpsys','window').splitlines()):
            return False
        if entries >= 3:
            raise AssertionError('Android did not accept the full input')
        if entries:
            print('Re-entering interrupted form field, attempt',entries+1,flush=True)
            shell('input','keyevent','KEYCODE_MOVE_END',*(['KEYCODE_DEL']*len(value)))
        shell('input','text',value)
        entries += 1
        time.sleep(2)
        return False
    wait(entered, 300)
    if 'mInputShown=true' in shell('dumpsys','input_method'):
        if any('mCurrentFocus=' in line and package+'/' in line for line in shell('dumpsys','window').splitlines()):
            key('BACK')


def launch(*args):
    # am start -W has a short framework deadline. Use the visible app window,
    # exact Android controls and a live process to verify readiness instead.
    result = adb('shell', 'am', 'start', '-n', package+'/.MainActivity', *args, timeout=160)
    assert 'Error:' not in result and 'Exception' not in result, result
    def visible():
        focus = next((line for line in shell('dumpsys','window').splitlines()
                      if 'mCurrentFocus=' in line), '')
        if 'Application Not Responding' in focus or 'Not Responding:' in focus:
            print('Foreground during launch:',focus,flush=True)
            assert package not in focus, 'CrewBot ANR'
            ui = tree()
            if ui is not None:
                wait_system_dialog(ui)
        return package+'/' in focus and 'MainActivity' in focus
    wait(visible, 220)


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
        sock.settimeout(30)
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
# Use the AVD keyboard for text input, like a physical keyboard on Android.
# The separate AOSP 10 run exercises the on-screen keyboard.
shell('settings','put','secure','show_ime_with_hard_keyboard','0')
print(serial, shell('getprop','ro.build.fingerprint'), flush=True)
webview = re.search(r'versionName=([\d.]+)', shell('dumpsys','package','com.android.webview'))
legacy29 = (shell('getprop','ro.build.version.sdk') == '29' and webview
            and webview[1] == '74.0.3729.185')
if webview:
    print('AOSP WebView', webview[1], flush=True)
assert 'Success' in adb('install', str(APK), timeout=150)
installed = shell('dumpsys', 'package', package)
assert 'versionName=0.2.0-rc.6' in installed
print('PASS installed 0.2.0-rc.6', flush=True)
key('WAKEUP')
shell('wm', 'dismiss-keyguard')


def launcher_ready():
    # dumpsys can list a package before the foreground user can launch it.
    # Require the same entry point the launcher sees. Never retry am start.
    result = shell('cmd', 'package', 'resolve-activity', '--brief', '--user', 'current',
                   '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER',
                   '-p', package)
    if result.splitlines()[-1:] == [package+'/.MainActivity']:
        return True
    print('Waiting for user launcher resolution:', result[-100:], flush=True)
    return False


wait(launcher_ready)
print('PASS current user resolves CrewBot launcher', flush=True)
launch()
capture('01-first-open', 'save_button', '保存并连接')
assert node(last, 'mode_direct').get('checked') == 'true'
tap('mode_relay')
capture('02-relay', 'secret_label', '配对码')
assert node(last,'mode_relay').get('checked') == 'true'
type_into('addr_input','http://127.0.0.1')
capture('03-address','addr_input','http://127.0.0.1')
tap('save_button')
capture('04-http-rejected','config_status','HTTPS')
launch('-a', 'android.intent.action.VIEW', '-d', 'crewbot://pair?server=wss://127.0.0.1:18741')
capture('04-link','addr_input','https://127.0.0.1:18741')
tap('mode_direct')
capture('04-direct','secret_label','32')
assert node(last,'mode_direct').get('checked') == 'true'
type_into('secret_input','x'*32)
capture('04-masked','save_button')
# Google AOSP's x86 API 29 r08 image has WebView 74 without document-start code.
# It must reject the obsolete WebView before trying to pair. API 35 must test TLS.
if legacy29:
    refusal = '更新 Android System WebView'
    tap('save_button')
    capture('05-legacy-webview-blocked', 'config_status', refusal)
    print('TLS test not run on WebView 74. Use the API 35 image for TLS refusal.')
else:
    refusal = '连接失败'
    with tempfile.TemporaryDirectory() as tmp:
        check_tls(tmp)

pid = shell('pidof',package)
key('HOME')
def background():
    focus = next((line for line in shell('dumpsys','window').splitlines()
                  if 'mCurrentFocus=' in line), '')
    return 'Window{' in focus and package+'/' not in focus
wait(background)
key('SLEEP')
wait(lambda: 'mWakefulness=Asleep' in shell('dumpsys','power') or 'mWakefulness=Dozing' in shell('dumpsys','power'))
key('WAKEUP')
wait(lambda: 'mWakefulness=Awake' in shell('dumpsys','power'))
shell('wm','dismiss-keyguard')
launch()
capture('06-resumed','config_status',refusal)
assert pid == shell('pidof',package)
print('PASS HOME, sleep, wake and resume same process')
shell('am','force-stop',package)
launch()
capture('07-reopened','save_button')
assert node(last,'addr_input').get('text') in ('','https://crewbot.example.internal')
assert not node(last,'secret_input').get('text')
assert 'Success' in adb('uninstall',package)
print('PASS no connection after force-stop, uninstalled')
