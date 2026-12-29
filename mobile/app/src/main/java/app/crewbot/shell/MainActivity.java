package app.crewbot.shell;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.provider.MediaStore;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebResourceError;
import android.webkit.WebResourceResponse;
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

import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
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
    private static final String KEY_RELAY_OFFER = "crewbot-relay-offer";

    private static final int REQ_WEB_PERMS = 41;
    private static final int REQ_NOTIFY = 42;
    private static final int REQ_FILES = 43;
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
    private int pairingAttempt;
    private ValueCallback<Uri[]> filePicker;
    private Thread transfer;
    private int reconnectSeconds = 2;
    private String retryUrl;
    private final Runnable retryPage = () -> {
        if (webView != null && retryUrl != null && webContainer.getVisibility() == View.VISIBLE) {
            webView.loadUrl(retryUrl);
        }
    };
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

        modeGroup.setOnCheckedChangeListener((group, checkedId) -> {
            secretInput.setText("");
            paintModeHints();
        });

        String savedUrl = prefs.getString(KEY_URL, "");
        prefs.edit().remove("secret").apply(); // discard the old plaintext credential
        secretInput.setSaveEnabled(false);
        boolean relay = "relay".equals(prefs.getString(KEY_MODE, "direct"));
        try {
            if (!Pairing.validAddress(savedUrl, relay)) throw new IllegalStateException();
            if (!relay && !supportedWebView()) {
                showConfig();
                configStatus.setText(R.string.legacy_webview);
                return;
            }
            config = new ShellConfig(relay, savedUrl, DeviceKey.open(savedUrl, prefs.getString(KEY_SECRET, "")));
            openWeb();
            if (!config.relay && ApprovalService.enabled(prefs)) setAlerts(true);
        } catch (Exception ignored) {
            config = null;
            showConfig();
            if (Pairing.validAddress(savedUrl, relay)) {
                addrInput.setText(savedUrl);
                configStatus.setText(R.string.pair_again);
            }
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
        cancelPairing();
        webContainer.removeCallbacks(retryPage);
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

    private static boolean supportedWebView() {
        return WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
                && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER);
    }

    private void pairingBusy(boolean busy) {
        for (int i = 0; i < modeGroup.getChildCount(); i++) modeGroup.getChildAt(i).setEnabled(!busy);
        addrInput.setEnabled(!busy);
        secretInput.setEnabled(!busy);
        notifyApprovals.setEnabled(!busy);
        findViewById(R.id.save_button).setEnabled(!busy);
    }

    private void cancelPairing() {
        pairingAttempt++;
        pairingBusy(false);
    }

    private void saveAndConnect() {
        boolean relay = modeGroup.getCheckedRadioButtonId() == R.id.mode_relay;
        String url = addrInput.getText().toString().trim();
        String secret = secretInput.getText().toString().trim();
        if (!relay && !supportedWebView()) {
            configStatus.setText(R.string.legacy_webview);
            return;
        }
        if (!Pairing.validAddress(url, relay)) {
            configStatus.setText(R.string.bad_url);
            return;
        }
        if (secret.isEmpty()) {
            configStatus.setText(getString(R.string.bad_secret, getString(relay ? R.string.secret_label_relay : R.string.secret_label_direct)));
            return;
        }
        String origin = Pairing.origin(url);
        if (origin == null || (!relay && !secret.matches("[a-zA-Z0-9_-]{32}"))) {
            configStatus.setText(R.string.pair_invalid);
            return;
        }
        int attempt = ++pairingAttempt;
        pairingBusy(true);
        configStatus.setText(R.string.pair_check);
        new Thread(() -> {
            try {
                String value = relay ? secret : Pairing.redeem(origin, secret);
                String target = relay ? url : origin;
                String sealed = DeviceKey.seal(target, value);
                runOnUiThread(() -> {
                    if (attempt != pairingAttempt || isDestroyed() || isFinishing()) return;
                    pairingBusy(false);
                    secretInput.setText("");
                    boolean alerts = !relay && notifyApprovals.isChecked();
                    ApprovalService.disable(this, prefs);
                    cancelTransfer();
                    config = new ShellConfig(relay, target, value);
                    prefs.edit().putString(KEY_MODE, relay ? "relay" : "direct").putString(KEY_URL, target)
                            .putString(KEY_SECRET, sealed).apply();
                    openWeb();
                    if (alerts) requestAlerts();
                });
            } catch (Exception ignored) {
                runOnUiThread(() -> {
                    if (attempt != pairingAttempt || isDestroyed() || isFinishing()) return;
                    pairingBusy(false);
                    configStatus.setText(R.string.pair_failed);
                });
            }
        }, "CrewBot pairing").start();
    }

    // ---------- WebView ----------

    private void openWeb() {
        cancelPairing();
        configPanel.setVisibility(View.GONE);
        webContainer.setVisibility(View.VISIBLE);
        if (webView != null) webView.onResume();
        rebuildWebView();
        invalidateOptionsMenu();
    }

    /** 释放旧 WebView 并建新的。首次连接、改配置、渲染进程崩溃都走这里。 */
    private void rebuildWebView() {
        cancelWebRequests();
        reconnectSeconds = 2;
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
            String origin = Pairing.origin(config.url);
            if (origin != null) {
                String assignment = config.relay
                        ? "sessionStorage.setItem(\"" + KEY_RELAY_OFFER + "\", " + JSONObject.quote(config.secret) + ");"
                        : "window.crewbotDeviceToken=" + JSONObject.quote(config.secret) + ";";
                if (!config.relay && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                    WebViewCompat.addWebMessageListener(view, "CrewSession", java.util.Collections.singleton(origin),
                        (v, msg, source, main, reply) -> {
                            if (!main || v != webView || config == null || config.relay
                                    || !sameOrigin(source, Uri.parse(config.url))
                                    || webContainer.getVisibility() != View.VISIBLE) return;
                            if ("forget".equals(msg.getData())) confirmForget();
                            else if ("reconnect".equals(msg.getData())) {
                                showConfig();
                                configStatus.setText(R.string.pair_again);
                            }
                        });
                    // Sign out of the native session too, or reloading would silently sign back in.
                    assignment += "window.addEventListener('click', function(e) {"
                            + "if (e.isTrusted && e.target.id === 'sign-out') {"
                            + "e.preventDefault(); e.stopImmediatePropagation(); CrewSession.postMessage('forget');"
                            + "}}, true);";
                    registerFileBridge(view, origin, "CrewDownloads", false);
                    registerFileBridge(view, origin, "CrewPreview", true);
                }
                WebViewCompat.addDocumentStartJavaScript(view,
                        "(function(){try{" + assignment + "}catch(e){}})();", java.util.Collections.singleton(origin));
            }
        } else if (!config.relay) {
            Toast.makeText(this, R.string.legacy_webview, Toast.LENGTH_LONG).show();
        }

        view.setWebViewClient(new ShellClient());
        view.setWebChromeClient(new ShellChrome());
        view.setDownloadListener((url, agent, disposition, mime, length) -> {
            if (view == webView) requestFile(url, false);
        });
        return view;
    }

    private static boolean sameOrigin(Uri a, Uri b) {
        String origin = Pairing.origin(a.toString());
        return origin != null && origin.equals(Pairing.origin(b.toString()));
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
        if (intent != null && ApprovalService.ACTIVITY.equals(intent.getAction())) {
            if (config == null || config.relay || !ApprovalService.enabled(prefs)) return;
            String destination = intent.getIdentifier();
            if ("routines".equals(destination)) {
                if (configPanel.getVisibility() == View.VISIBLE) openWeb();
                webView.loadUrl(config.url + "/routines");
            } else if (ApprovalFeed.directRoom(destination)) openRoom(destination);
            return;
        }
        if (intent == null || intent.getData() == null) return;
        Uri data = intent.getData();
        if (!"crewbot".equals(data.getScheme()) || !data.isHierarchical()) return;
        setIntent(new Intent(this, MainActivity.class));
        if ("room".equals(data.getHost())) {
            List<String> segments = data.getPathSegments();
            if (segments.isEmpty()) return;
            openRoom(segments.get(0));
        } else if ("pair".equals(data.getHost())) {
            // 主机侧 pairingUri（relay/src/pairing.mjs）整条带入中继配置。
            if (data.toString().length() <= 8192) prefillRelay(data);
        }
    }

    /**
     * 配对链接带入：配对信息整体存进口令字段原样透传；
     * 中继地址字段按 server 参数猜一个页面地址（ws→http、wss→https），用户可改。
     * 中继页面如何读取这条配对信息是中继侧页面的契约（见 BUILD.md），壳只透传不解析内容。
     */
    private void prefillRelay(Uri data) {
        showConfig(); // 先渲染配置页（有旧配置会先回填），再覆盖为配对信息
        addrInput.setText("");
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

    // CrewBot selects by immutable room ID. Display names can collide.
    private void openRoom(String room) {
        if (config == null || webView == null || room.isEmpty() || room.length() > 128) return;
        if (configPanel.getVisibility() == View.VISIBLE) openWeb();
        webView.loadUrl(config.url + (config.relay ? "#room=" : "/?room=") + Uri.encode(room));
    }

    // ---------- 上传附件 ----------

    private void cancelWebRequests() {
        webContainer.removeCallbacks(retryPage);
        retryUrl = null;
        if (filePicker != null) filePicker.onReceiveValue(null);
        filePicker = null;
        if (pendingPermRequest != null) pendingPermRequest.deny();
        pendingPermRequest = null;
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILES || filePicker == null) return;
        ValueCallback<Uri[]> callback = filePicker;
        filePicker = null;
        List<Uri> files = new ArrayList<>();
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() <= 8) {
                for (int i = 0; i < clip.getItemCount(); i++) files.add(clip.getItemAt(i).getUri());
            } else if (clip == null && data.getData() != null) files.add(data.getData());
            for (Uri uri : files) {
                if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())
                        || checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                                Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                != PackageManager.PERMISSION_GRANTED) {
                    files.clear();
                    break;
                }
            }
            if (files.isEmpty()) Toast.makeText(this, R.string.file_pick_failed, Toast.LENGTH_LONG).show();
        }
        callback.onReceiveValue(files.isEmpty() ? null : files.toArray(new Uri[0]));
    }

    // ---------- 同源预览与下载 ----------

    private void registerFileBridge(WebView view, String origin, String bridge, boolean preview) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        WebViewCompat.addWebMessageListener(view, bridge, java.util.Collections.singleton(origin),
                (v, msg, source, main, reply) -> {
                    if (!main || v != webView || config == null || config.relay
                            || !sameOrigin(source, Uri.parse(config.url))) return;
                    if (msg.getData() != null) requestFile(msg.getData(), preview);
                });
    }

    private void requestFile(String url, boolean preview) {
        if (config == null || webContainer.getVisibility() != View.VISIBLE) return;
        ShellConfig selected = config;
        try {
            CrewFile file = new CrewFile(Pairing.origin(selected.url), url);
            if (preview) transferFile(selected, file, true);
            else new AlertDialog.Builder(this).setTitle(R.string.save_file)
                    .setMessage(getString(R.string.save_file_warning, file.name))
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.save_file, (dialog, which) -> transferFile(selected, file, false))
                    .show();
        } catch (IllegalArgumentException invalid) {
            Toast.makeText(this, R.string.download_failed, Toast.LENGTH_LONG).show();
        }
    }

    private void cancelTransfer() {
        if (transfer != null) transfer.interrupt();
        transfer = null;
    }

    private void transferFile(ShellConfig selected, CrewFile file, boolean preview) {
        if (selected != config) return;
        if (transfer != null) {
            Toast.makeText(this, R.string.file_busy, Toast.LENGTH_SHORT).show();
            return;
        }
        Toast.makeText(this, R.string.file_reading, Toast.LENGTH_SHORT).show();
        transfer = new Thread(() -> {
            Thread worker = Thread.currentThread();
            try {
                String credential = selected.relay ? null : selected.secret;
                String text = preview ? file.preview(credential) : null;
                if (!preview) saveDownload(file, credential);
                runOnUiThread(() -> {
                    if (worker != transfer) return;
                    transfer = null;
                    if (text != null) {
                        new AlertDialog.Builder(this).setTitle(file.name).setMessage(text)
                                .setPositiveButton(android.R.string.ok, null).show();
                    } else Toast.makeText(this, R.string.download_saved, Toast.LENGTH_LONG).show();
                });
            } catch (Exception failed) {
                runOnUiThread(() -> {
                    if (worker != transfer) return;
                    transfer = null;
                    Toast.makeText(this, preview ? R.string.preview_failed : R.string.download_failed,
                            Toast.LENGTH_LONG).show();
                });
            }
        }, "CrewBot file");
        transfer.start();
    }

    private void saveDownload(CrewFile file, String credential) throws IOException {
        ContentResolver resolver = getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, file.name);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri destination = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (destination == null) throw new IOException();
        boolean published = false;
        try {
            try (OutputStream out = resolver.openOutputStream(destination)) {
                if (out == null) throw new IOException();
                file.save(credential, out);
            }
            if (Thread.currentThread().isInterrupted()) throw new IOException();
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            if (resolver.update(destination, values, null, null) != 1) throw new IOException();
            published = true;
        } finally {
            if (!published) resolver.delete(destination, null, null);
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
                    cancelPairing();
                    cancelWebRequests();
                    cancelTransfer();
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
        pairingAttempt++;
        cancelWebRequests();
        cancelTransfer();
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
            if ("https".equals(scheme)
                    && config != null && sameOrigin(url, Uri.parse(config.url))) {
                return false; // 源内页面，WebView 自己走
            }
            if (request.hasGesture() && "crewbot".equals(scheme))
                handleCrewbotIntent(new Intent(Intent.ACTION_VIEW, url));
            if (request.hasGesture() && "https".equals(scheme) && Pairing.origin(url.toString()) != null)
                openExternally(url);
            return true;
        }

        @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
            if (view != webView) return;
            webContainer.removeCallbacks(retryPage);
            retryUrl = null;
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (view == webView && retryUrl == null) reconnectSeconds = 2;
        }

        private void reconnect(WebView view, WebResourceRequest request) {
            if (view != webView || config == null || config.relay || retryUrl != null
                    || !request.isForMainFrame() || !"GET".equals(request.getMethod())
                    || !sameOrigin(request.getUrl(), Uri.parse(config.url))
                    || webContainer.getVisibility() != View.VISIBLE) return;
            // Only retry the top-level GET. Never re-submit form data or replay a write.
            retryUrl = request.getUrl().toString();
            if (reconnectSeconds == 2)
                Toast.makeText(MainActivity.this, R.string.connection_down, Toast.LENGTH_LONG).show();
            webContainer.postDelayed(retryPage, reconnectSeconds * 1000L);
            reconnectSeconds = Math.min(60, reconnectSeconds * 2);
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            int code = error.getErrorCode();
            if (code == ERROR_HOST_LOOKUP || code == ERROR_CONNECT || code == ERROR_TIMEOUT || code == ERROR_IO)
                reconnect(view, request);
        }

        @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) {
            int code = error.getStatusCode();
            if (code == 502 || code == 503 || code == 504) reconnect(view, request);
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
            startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (Exception e) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show();
        }
    }

    // ---------- WebChromeClient：权限弹窗转发 ----------

    private class ShellChrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            int mode = params.getMode();
            if (view != webView || config == null || config.relay || filePicker != null
                    || !Pairing.origin(config.url).equals(Pairing.origin(view.getUrl()))
                    || (mode != FileChooserParams.MODE_OPEN && mode != FileChooserParams.MODE_OPEN_MULTIPLE))
                return false;
            Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            filePicker = callback;
            try {
                startActivityForResult(picker, REQ_FILES);
            } catch (RuntimeException unavailable) {
                filePicker = null;
                callback.onReceiveValue(null);
                Toast.makeText(MainActivity.this, R.string.file_pick_failed, Toast.LENGTH_LONG).show();
            }
            return true;
        }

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
        if (config == null || config.relay || pendingPermRequest != null
                || !sameOrigin(request.getOrigin(), Uri.parse(config.url))) {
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
        if (config == null || config.relay || !sameOrigin(request.getOrigin(), Uri.parse(config.url))) {
            request.deny();
            return;
        }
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
