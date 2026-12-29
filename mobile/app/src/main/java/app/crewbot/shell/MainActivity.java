package app.crewbot.shell;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.os.Environment;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.util.ArrayList;
import java.util.List;

/**
 * CrewBot Android 薄壳：一个 WebView 加载用户配置的 CrewBot 站点。
 * 应用本身不含业务逻辑——聊天、交办、审批、收文件全部是 CrewBot Web 端自己的行为。
 * 壳负责配对、设备鉴权、下载、麦克风权限、会话跳转、审批提醒和 WebView 恢复。
 */
public class MainActivity extends Activity {

    static final String PREFS = "crewbot-shell";
    static final String KEY_MODE = "mode";
    static final String KEY_URL = "url";
    static final String KEY_SECRET = "sealedCredential";

    // 壳与 Web 端的凭据契约：
    // 直连模式只注入可撤销的设备凭据，主机口令不传到手机。
    // 壳在文档脚本阶段写入，页面启动即登录，无需用户再敲一次。
    // 中继模式——配对信息整条（crewbot://pair?… URI 或裸码）写给 sessionStorage["crewbot-relay-offer"]，
    // 由中继侧页面读取；该键是壳侧提议的契约，见 mobile/BUILD.md。
    private static final String KEY_PAGE_TOKEN = "pangdun-token";
    private static final String KEY_RELAY_OFFER = "crewbot-relay-offer";

    private static final int REQ_WEB_PERMS = 41;
    private static final int REQ_NOTIFY = 42;
    private static final int MENU_SETTINGS = 1;
    private static final int MENU_RELOAD = 2;
    private static final int MENU_NOTIFY = 3;
    private static final int MENU_FORGET = 4;

    private SharedPreferences prefs;
    private ScrollView configPanel;
    private FrameLayout webContainer;
    private RadioGroup modeGroup;
    private CheckBox notifyApprovals;
    private EditText addrInput;
    private EditText secretInput;
    private TextView secretLabel;
    private TextView configStatus;

    private WebView webView;
    /** 当前生效配置；null 表示还没连接过，显示配置页。 */
    private ShellConfig config;
    /** 深链带来的待跳转会话 id（如 "dm:chief"），页面加载完成后注入跳转。 */
    private String pendingRoom;
    /** WebView 权限请求：等 Android 运行时授权结果回来再答复。 */
    private PermissionRequest pendingPermRequest;

    private static final class ShellConfig {
        final boolean relay;
        final String url;
        final String secret;

        ShellConfig(boolean relay, String url, String secret) {
            this.relay = relay;
            this.url = url;
            this.secret = secret;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        configPanel = findViewById(R.id.config_panel);
        webContainer = findViewById(R.id.web_container);
        modeGroup = findViewById(R.id.mode_group);
        notifyApprovals = findViewById(R.id.notify_approvals);
        addrInput = findViewById(R.id.addr_input);
        secretInput = findViewById(R.id.secret_input);
        secretLabel = findViewById(R.id.secret_label);
        configStatus = findViewById(R.id.config_status);
        Button save = findViewById(R.id.save_button);
        save.setOnClickListener(v -> saveAndConnect());

        modeGroup.setOnCheckedChangeListener((group, checkedId) -> paintModeHints());

        String savedUrl = prefs.getString(KEY_URL, "");
        prefs.edit().remove("secret").apply(); // discard the old plaintext credential
        secretInput.setSaveEnabled(false);
        try {
            if (!isHttpUrl(savedUrl)) throw new IllegalStateException();
            config = new ShellConfig("relay".equals(prefs.getString(KEY_MODE,"direct")),savedUrl,
                    DeviceKey.open(savedUrl,prefs.getString(KEY_SECRET,"")));
            openWeb();
            if (!config.relay && ApprovalService.enabled(prefs)) setAlerts(true);
        } catch (Exception ignored) {
            showConfig();
            if(isHttpUrl(savedUrl))addrInput.setText(savedUrl);
        }
        handleCrewbotIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleCrewbotIntent(intent);
    }

    // ---------- 配置页 ----------

    private void showConfig() {
        notifyApprovals.setChecked(ApprovalService.enabled(prefs));
        if (config != null) {
            modeGroup.check(config.relay ? R.id.mode_relay : R.id.mode_direct);
            addrInput.setText(config.url);
            secretInput.setText("");
        } else {
            modeGroup.check(R.id.mode_direct);
        }
        paintModeHints();
        configStatus.setText("");
        configPanel.setVisibility(View.VISIBLE);
        webContainer.setVisibility(View.GONE);
        if (webView != null) webView.onPause();
    }

    private void paintModeHints() {
        boolean relay = modeGroup.getCheckedRadioButtonId() == R.id.mode_relay;
        notifyApprovals.setVisibility(relay ? View.GONE : View.VISIBLE);
        addrInput.setHint(relay ? R.string.addr_hint_relay : R.string.addr_hint_direct);
        secretLabel.setText(relay ? R.string.secret_label_relay : R.string.secret_label_direct);
    }

    private void saveAndConnect() {
        boolean relay = modeGroup.getCheckedRadioButtonId() == R.id.mode_relay;
        String url = addrInput.getText().toString().trim();
        String secret = secretInput.getText().toString().trim();
        if (!isHttpUrl(url)) {
            configStatus.setText(R.string.bad_url);
            return;
        }
        if (secret.isEmpty()) {
            configStatus.setText(getString(R.string.bad_secret, getString(relay ? R.string.secret_label_relay : R.string.secret_label_direct)));
            return;
        }
        String origin=originRule(Uri.parse(url));
        if (origin==null || (!relay && !secret.matches("[a-zA-Z0-9_-]{32}"))) {
            configStatus.setText(R.string.pair_invalid);
            return;
        }
        Button save=findViewById(R.id.save_button);
        save.setEnabled(false);
        configStatus.setText(R.string.pair_check);
        new Thread(() -> {
            try {
                String value=relay?secret:Pairing.redeem(origin,secret);
                String target=relay?url:origin;
                String sealed=DeviceKey.seal(target,value);
                runOnUiThread(()->{
                    if(isDestroyed()||isFinishing())return;
                    save.setEnabled(true);
                    secretInput.setText("");
                    boolean alerts = !relay && notifyApprovals.isChecked();
                    ApprovalService.disable(this, prefs);
                    config=new ShellConfig(relay,target,value);
                    prefs.edit().putString(KEY_MODE,relay?"relay":"direct").putString(KEY_URL,target)
                        .putString(KEY_SECRET,sealed).apply();
                    openWeb();
                    if (alerts) requestAlerts();
                });
            } catch(Exception ignored) {
                runOnUiThread(()->{
                    save.setEnabled(true);
                    configStatus.setText(R.string.pair_failed);
                });
            }
        }).start();
    }

    private static boolean isHttpUrl(String url) {
        try {
            java.net.URI uri=new java.net.URI(url);
            return "https".equals(uri.getScheme()) && uri.getHost()!=null && uri.getUserInfo()==null
                && uri.getRawQuery()==null && uri.getFragment()==null;
        } catch(Exception ignored) { return false; }
    }

    // ---------- WebView ----------

    private void openWeb() {
        configPanel.setVisibility(View.GONE);
        webContainer.setVisibility(View.VISIBLE);
        if (webView != null) webView.onResume();
        rebuildWebView();
        invalidateOptionsMenu();
    }

    /** 释放旧 WebView 并建新的。首次连接、改配置、渲染进程崩溃都走这里。 */
    private void rebuildWebView() {
        if (webView != null) {
            webContainer.removeView(webView);
            webView.destroy();
            webView = null;
        }
        webView = createWebView();
        webContainer.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.loadUrl(config.url);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private WebView createWebView() {
        WebView view = new WebView(this);
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        // 加固：不开放文件域，跟 openclaw 壳同一套公开做法，代码自己写。
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            String origin = originRule(Uri.parse(config.url));
            if (origin != null) {
                String assignment = config.relay
                        ? "sessionStorage.setItem(\"" + KEY_RELAY_OFFER + "\", " + jsStr(config.secret) + ");"
                        : "window.crewbotDeviceToken=" + jsStr(config.secret) + ";";
                if (!config.relay && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                    WebViewCompat.addWebMessageListener(view, "CrewSession", java.util.Collections.singleton(origin),
                        (v, msg, source, main, reply) -> {
                            if (main && v == webView && sameOrigin(source, Uri.parse(config.url))
                                    && "forget".equals(msg.getData())) confirmForget();
                        });
                    // Sign out of the native session too, or reloading would silently sign back in.
                    assignment += "window.addEventListener('click', function(e) {"
                            + "if (e.isTrusted && e.target.id === 'sign-out') {"
                            + "e.preventDefault(); e.stopImmediatePropagation(); CrewSession.postMessage('forget');"
                            + "}}, true);";
                    WebViewCompat.addWebMessageListener(view,"CrewDownloads",java.util.Collections.singleton(origin),
                        (v,msg,source,main,reply)->{
                            if(!main||v!=webView||!sameOrigin(source,Uri.parse(config.url)))return;
                            String link=msg.getData();
                            if(link!=null)onDownloadStart(link,v.getSettings().getUserAgentString(),null,null,0);
                        });
                }
                WebViewCompat.addDocumentStartJavaScript(view,
                        "(function(){try{" + assignment + "}catch(e){}})();", java.util.Collections.singleton(origin));
            }
        } else if (!config.relay) {
            Toast.makeText(this, R.string.legacy_webview, Toast.LENGTH_LONG).show();
        }

        view.setWebViewClient(new ShellClient());
        view.setWebChromeClient(new ShellChrome());
        view.setDownloadListener(this::onDownloadStart);
        return view;
    }

    /** scheme://host[:port]，IPv6 补方括号；用于把文档脚本限制在用户配置的源里。 */
    private static String originRule(Uri uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (host == null) return null;
        if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
        String hostPart = host.contains(":") && !host.startsWith("[") ? "[" + host + "]" : host;
        String portPart = uri.getPort() != -1 ? ":" + uri.getPort() : "";
        return scheme + "://" + hostPart + portPart;
    }

    private static boolean sameOrigin(Uri a, Uri b) {
        String ra = originRule(a);
        return ra != null && ra.equals(originRule(b));
    }

    /** JS 字符串字面量转义（含引号、反斜杠与控制字符）。 */
    private static String jsStr(String value) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '\\' -> sb.append("\\\\");
                case '"' -> sb.append("\\\"");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.append('"').toString();
    }

    // ---------- 深链 crewbot://room/<id> 与 crewbot://pair?… ----------

    private void handleCrewbotIntent(Intent intent) {
        if (intent != null && ApprovalService.OPEN.equals(intent.getAction())) {
            if (config == null || config.relay || webView == null) return;
            String task = ApprovalService.task(prefs, intent.getIdentifier());
            if (task == null) {
                Toast.makeText(this, R.string.notification_changed, Toast.LENGTH_LONG).show();
                return;
            }
            if (configPanel.getVisibility() == View.VISIBLE) openWeb();
            webView.loadUrl(config.url + "/work?task=" + task);
            return;
        }
        if (intent == null || intent.getData() == null) return;
        Uri data = intent.getData();
        if (!"crewbot".equals(data.getScheme())) return;
        if ("room".equals(data.getHost())) {
            List<String> segments = data.getPathSegments();
            if (segments.isEmpty()) return;
            pendingRoom = segments.get(0);
            jumpToPendingRoom();
        } else if ("pair".equals(data.getHost())) {
            // 主机侧 pairingUri（relay/src/pairing.mjs）整条带入中继配置。
            prefillRelay(data);
        }
    }

    /**
     * 配对链接带入：配对信息整体存进口令字段原样透传；
     * 中继地址字段按 server 参数猜一个页面地址（ws→http、wss→https），用户可改。
     * 中继页面如何读取这条配对信息是中继侧页面的契约（见 BUILD.md），壳只透传不解析内容。
     */
    private void prefillRelay(Uri data) {
        showConfig(); // 先渲染配置页（有旧配置会先回填），再覆盖为配对信息
        String server = data.getQueryParameter("server");
        if (server != null && !server.isEmpty()) {
            String pageUrl = server.replaceFirst("^ws://", "http://").replaceFirst("^wss://", "https://");
            addrInput.setText(pageUrl);
        }
        modeGroup.check(R.id.mode_relay);
        secretInput.setText(data.toString());
        paintModeHints();
        configStatus.setText(R.string.pair_prefilled);
    }

    /** 页面已就绪就立刻注入跳转；否则等 onPageFinished 再试。 */
    private void jumpToPendingRoom() {
        if (pendingRoom == null || webView == null
                || webContainer.getVisibility() != View.VISIBLE) return;
        webView.evaluateJavascript(roomJumpJs(jsStr(pendingRoom)), null);
        pendingRoom = null;
    }

    /**
     * Web 端的会话按钮没有暴露 id（见 repo public/app.js 的 directory()），
     * 所以走 /api/state 拿会话名，再按名字点对应按钮。找不到就放弃，停在当前页面。
     * 轮询是为了等 Web 端自己的 refresh() 先把列表画出来。
     */
    private static String roomJumpJs(String roomIdJson) {
        return "(function(){var rid=" + roomIdJson + ",tries=0,timer=setInterval(function(){"
                + "tries++;"
                + "fetch('/api/state',{headers:{'Authorization':'Bearer '+(window.crewbotDeviceToken||sessionStorage.getItem('" + KEY_PAGE_TOKEN + "')||'')},cache:'no-store'})"
                + ".then(function(r){return r.ok?r.json():null})"
                + ".then(function(st){"
                + "if(!st||!st.rooms){if(tries>=12)clearInterval(timer);return;}"
                + "var room=null;for(var i=0;i<st.rooms.length;i++)if(st.rooms[i].id===rid)room=st.rooms[i];"
                + "if(!room){clearInterval(timer);return;}"
                + "var btns=document.querySelectorAll('.room-link');"
                + "for(var j=0;j<btns.length;j++){"
                + "var strong=btns[j].querySelector('strong');"
                + "if(strong&&strong.textContent===room.name){clearInterval(timer);btns[j].click();return;}"
                + "}"
                + "if(tries>=12)clearInterval(timer);"
                + "}).catch(function(){if(tries>=12)clearInterval(timer);});"
                + "},400);})();";
    }

    // ---------- 下载转发 ----------

    private void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
        try {
            Uri target=Uri.parse(url);
            if(config==null||!sameOrigin(target,Uri.parse(config.url))||target.getUserInfo()!=null||
               target.getPath()==null||!target.getPath().matches("/api/(attachments/[^/]+/[^/]+|work/[^/]+/artifacts/.+)"))return;
            String fileName = URLUtil.guessFileName(url, contentDisposition, mimetype);
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setTitle(fileName);
            request.setDescription(getString(R.string.app_name));
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            request.addRequestHeader("User-Agent", userAgent);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) request.addRequestHeader("cookie", cookie);
            // /api/work/<id>/artifacts/<path> 需要口令（src/server.mjs 的 /api/ 统一门）；
            // 直连模式壳持有口令，同源下载补上，其余来源不带凭据。
            if (config != null && !config.relay && !config.secret.isEmpty()
                    && sameOrigin(Uri.parse(url), Uri.parse(config.url))) {
                request.addRequestHeader("Authorization", "Bearer " + config.secret);
            }
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            dm.enqueue(request);
            Toast.makeText(this, getString(R.string.download_started, fileName), Toast.LENGTH_SHORT).show();
        } catch (RuntimeException e) {
            Toast.makeText(this, getString(R.string.download_failed, e.getMessage()), Toast.LENGTH_LONG).show();
        }
    }

    // ---------- 导航 ----------

    @Override
    public boolean onCreateOptionsMenu(Menu menu) {
        menu.add(0, MENU_SETTINGS, 0, R.string.menu_settings);
        menu.add(0, MENU_RELOAD, 0, R.string.menu_reload);
        menu.add(0, MENU_NOTIFY, 0, R.string.notify_on);
        menu.add(0, MENU_FORGET, 0, R.string.forget);
        return true;
    }

    @Override
    public boolean onPrepareOptionsMenu(Menu menu) {
        menu.findItem(MENU_NOTIFY).setVisible(config != null && !config.relay)
                .setTitle(ApprovalService.enabled(prefs) ? R.string.notify_off : R.string.notify_on);
        menu.findItem(MENU_FORGET).setVisible(config != null);
        return super.onPrepareOptionsMenu(menu);
    }

    private void requestAlerts() {
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
        } else setAlerts(true);
    }

    private void confirmForget() {
        new AlertDialog.Builder(this).setTitle(R.string.forget).setMessage(R.string.forget_warning)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.forget, (dialog, which) -> {
                    ApprovalService.disable(this, prefs);
                    prefs.edit().clear().apply();
                    if (webView != null) {
                        webView.clearCache(true);
                        webContainer.removeView(webView);
                        webView.destroy();
                        webView = null;
                    }
                    WebStorage.getInstance().deleteAllData();
                    CookieManager.getInstance().removeAllCookies(null);
                    config = null;
                    pendingRoom = null;
                    pendingPermRequest = null;
                    secretInput.setText("");
                    addrInput.setText("");
                    showConfig();
                    invalidateOptionsMenu();
                    configStatus.setText(R.string.forgot);
                }).show();
    }

    private void setAlerts(boolean enable) {
        if (config == null || config.relay) return;
        if (!enable || !ApprovalService.enable(this, prefs)) {
            ApprovalService.disable(this, prefs);
            Toast.makeText(this, enable ? R.string.notify_denied : R.string.notify_stopped, Toast.LENGTH_LONG).show();
        }
        notifyApprovals.setChecked(ApprovalService.enabled(prefs));
        invalidateOptionsMenu();
    }

    @Override
    public boolean onOptionsItemSelected(MenuItem item) {
        if (item.getItemId() == MENU_FORGET) {
            confirmForget();
            return true;
        }
        if (item.getItemId() == MENU_SETTINGS) {
            showConfig();
            return true;
        }
        if (item.getItemId() == MENU_NOTIFY) {
            if (ApprovalService.enabled(prefs)) setAlerts(false);
            else requestAlerts();
            return true;
        }
        if (item.getItemId() == MENU_RELOAD) {
            if (webView != null && webContainer.getVisibility() == View.VISIBLE) webView.reload();
            return true;
        }
        return super.onOptionsItemSelected(item);
    }

    @Override
    public void onBackPressed() {
        if (configPanel.getVisibility() == View.VISIBLE) {
            // 配置页：已连接过就回到页面，否则退出。
            if (config != null) openWeb();
            else super.onBackPressed();
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webContainer.removeView(webView);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    // ---------- WebViewClient：源内导航、外链外发、深链、渲染崩溃 ----------

    private class ShellClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) return false;
            Uri url = request.getUrl();
            String scheme = url.getScheme();
            if (("http".equals(scheme) || "https".equals(scheme))
                    && config != null && sameOrigin(url, Uri.parse(config.url))) {
                return false; // 源内页面，WebView 自己走
            }
            openExternally(url);
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            jumpToPendingRoom();
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // 渲染进程崩了就不能复用：拆掉并销毁实例，换全新进程重建（openclaw 同款公开做法）。
            // 返回 true 告诉系统本应用已处理，不连坐杀整个应用。
            if (view != webView) return true;
            webContainer.removeView(webView);
            webView.destroy();
            webView = null;
            Toast.makeText(MainActivity.this, R.string.renderer_rebuilt, Toast.LENGTH_SHORT).show();
            rebuildWebView();
            return true;
        }
    }

    private void openExternally(Uri url) {
        try {
            Intent intent;
            if ("intent".equals(url.getScheme())) {
                intent = Intent.parseUri(url.toString(), Intent.URI_INTENT_SCHEME);
            } else {
                intent = new Intent(Intent.ACTION_VIEW, url);
            }
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show();
        }
    }

    // ---------- WebChromeClient：权限弹窗转发 ----------

    private class ShellChrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            runOnUiThread(() -> answerPermissionRequest(request));
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            if (pendingPermRequest == request) pendingPermRequest = null;
        }

        @Override
        public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
            // 产品没有定位功能，明确拒绝。
            callback.invoke(origin, false, false);
        }
    }

    /** 把页面的采集权限请求翻译成 Android 运行时权限弹窗；已授权的直接放行。 */
    private void answerPermissionRequest(PermissionRequest request) {
        if(config==null||config.relay||!sameOrigin(request.getOrigin(),Uri.parse(config.url))){
            request.deny();
            return;
        }
        List<String> missing = new ArrayList<>();
        List<String> grantable = new ArrayList<>();
        for (String res : request.getResources()) {
            String androidPerm = androidPermFor(res);
            if (androidPerm == null) continue;
            if (checkSelfPermission(androidPerm) == PackageManager.PERMISSION_GRANTED) grantable.add(res);
            else missing.add(androidPerm);
        }
        if (missing.isEmpty()) {
            if (grantable.isEmpty()) request.deny();
            else request.grant(grantable.toArray(new String[0]));
            return;
        }
        pendingPermRequest = request;
        requestPermissions(missing.toArray(new String[0]), REQ_WEB_PERMS);
    }

    private static String androidPermFor(String res) {
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) return "android.permission.RECORD_AUDIO";

        return null;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIFY) {
            setAlerts(true);
            return;
        }
        if (requestCode != REQ_WEB_PERMS || pendingPermRequest == null) return;
        PermissionRequest request = pendingPermRequest;
        pendingPermRequest = null;
        List<String> granted = new ArrayList<>();
        for (String res : request.getResources()) {
            String androidPerm = androidPermFor(res);
            if (androidPerm == null) continue;
            if (checkSelfPermission(androidPerm) == PackageManager.PERMISSION_GRANTED) granted.add(res);
        }
        if (granted.isEmpty()) request.deny();
        else request.grant(granted.toArray(new String[0]));
    }
}
