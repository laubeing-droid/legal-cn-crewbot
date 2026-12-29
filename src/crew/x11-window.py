"""Explicitly opted-in X11 fallback for one owner-selected window on a dedicated display."""
import json
import os
import subprocess
import sys
import time
from Xlib import X, XK, display
from Xlib.ext import xtest

def act(request):
    d = display.Display()
    window = d.create_resource_object('window', int(os.environ['CREWBOT_X11_WINDOW'], 0))
    if window.get_attributes().map_state != X.IsViewable:
        return {'error':'指定窗口不可见，请检查窗口后重试'}
    window.set_input_focus(X.RevertToParent, X.CurrentTime)
    d.sync()
    def verify():
        if d.get_input_focus().focus != window:
            raise RuntimeError('focus changed')
    def key(name,down):
        code = d.keysym_to_keycode(XK.string_to_keysym(name))
        if not code:
            raise ValueError('unsupported key')
        xtest.fake_input(d, X.KeyPress if down else X.KeyRelease, code)
    verify()
    if request['action']=='type':
        text=request['value']
        if not text or len(text)>500 or not all(c.isascii() and (c.isalnum() or c==' ') for c in text):
            return {'error':'隔离桌面仅支持英文、数字和空格，请调整输入'}
        for ch in text:
            verify()
            if ch.isupper(): key('Shift_L',True)
            name='space' if ch==' ' else ch.lower()
            key(name,True)
            key(name,False)
            if ch.isupper(): key('Shift_L',False)
            d.sync()
    elif request['action']=='save':
        key('Control_L', True)
        key('s', True)
        key('s', False)
        key('Control_L', False)
    elif request['action']!='read':
        return {'error':'不支持此操作'}
    d.sync()
    time.sleep(0.35)
    verify()
    image=subprocess.check_output(['import','-window',str(window.id),'png:-'],timeout=3)
    text=subprocess.check_output(['tesseract','stdin','stdout','--psm','11'],input=image,timeout=5)
    return {'action':request['action'],'window':window.get_wm_class()[-1],
            'text':text.decode().strip()[:4000]}

try:
    result=act(json.load(sys.stdin))
except Exception:
    # Don't claim a failed write didn't happen.
    sys.exit(1)
print(json.dumps(result))
