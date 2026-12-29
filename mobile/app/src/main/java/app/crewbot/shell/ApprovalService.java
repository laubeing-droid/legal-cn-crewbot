package app.crewbot.shell;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import java.util.Collections;
import java.util.Set;

import static app.crewbot.shell.MainActivity.*;

/**
 * CrewBot adaptation of Tobs ConnectionService / ApprovalAlerts (BotHarness, MIT).
 * A user-started remoteMessaging service. No cloud push, wake locks or boot receiver.
 */
public final class ApprovalService extends Service {
    static final String OPEN = "app.crewbot.shell.REVIEW";
    static final String ACTIVITY = "app.crewbot.shell.ACTIVITY";
    private static final String STATUS = "connection", ALERTS = "approvals", UPDATES = "updates";
    private static final String ENABLED = "backgroundApprovals", CURSOR = "lastCursor", SEEN = "pendingIds";
    private static final int STATUS_ID = 1, ALERT_ID = 2, UPDATE_ID = 3;
    private final Handler main = new Handler(Looper.getMainLooper());
    private SharedPreferences prefs;
    private NotificationManager manager;
    private Thread worker;
    private String session;

    static boolean enabled(SharedPreferences prefs) {
        return prefs.getBoolean(ENABLED, false) && "direct".equals(prefs.getString(KEY_MODE, ""));
    }

    static String task(SharedPreferences prefs, String key) {
        if (!enabled(prefs) || !ApprovalFeed.validKey(key) ||
                !prefs.getStringSet(SEEN, Collections.emptySet()).contains(key)) return null;
        return key.substring(0, 36);
    }

    static boolean enable(Context context, SharedPreferences prefs) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(ALERTS,
                context.getString(R.string.approval_channel), NotificationManager.IMPORTANCE_HIGH));
        manager.createNotificationChannel(new NotificationChannel(UPDATES,
                context.getString(R.string.updates_channel), NotificationManager.IMPORTANCE_DEFAULT));
        NotificationChannel status = new NotificationChannel(STATUS,
                context.getString(R.string.connection_channel), NotificationManager.IMPORTANCE_LOW);
        status.setShowBadge(false);
        manager.createNotificationChannel(status);
        if (!manager.areNotificationsEnabled() ||
                manager.getNotificationChannel(ALERTS).getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        try {
            prefs.edit().putBoolean(ENABLED, true).apply();
            context.startForegroundService(new Intent(context, ApprovalService.class));
            return true;
        } catch (RuntimeException denied) {
            return false;
        }
    }

    static void disable(Context context, SharedPreferences prefs) {
        prefs.edit().remove(ENABLED).remove(CURSOR).remove(SEEN).apply();
        context.stopService(new Intent(context, ApprovalService.class));
        context.getSystemService(NotificationManager.class).cancelAll();
    }

    private Notification status(int text) {
        return new Notification.Builder(this, STATUS)
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentTitle(getString(R.string.app_name))
                .setContentText(getString(text))
                .setOngoing(true).setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class),
                        PendingIntent.FLAG_IMMUTABLE))
                .build();
    }

    private void reconcile(Set<String> pending) {
        if (!manager.areNotificationsEnabled() ||
                manager.getNotificationChannel(ALERTS).getImportance() == NotificationManager.IMPORTANCE_NONE) {
            disable(this, prefs);
            return;
        }
        Set<String> previous = prefs.getStringSet(SEEN, Collections.emptySet());
        ApprovalFeed.reconcile(previous, pending, key -> manager.cancel(key, ALERT_ID), key -> {
            Intent open = new Intent(this, MainActivity.class).setAction(OPEN).setIdentifier(key);
            Notification notice = new Notification.Builder(this, ALERTS)
                    .setSmallIcon(R.drawable.ic_launcher_foreground)
                    .setContentTitle(getString(R.string.notification_title))
                    .setContentText(getString(R.string.notification_body))
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setAutoCancel(true).setOnlyAlertOnce(true)
                    .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
                    .build();
            manager.notify(key, ALERT_ID, notice);
        });
        prefs.edit().putStringSet(SEEN, pending).apply();
    }

    // At most one alert per conversation. Neither the message nor the sender is copied.
    private void showActivity(String destination) {
        if (manager.getNotificationChannel(UPDATES).getImportance() == NotificationManager.IMPORTANCE_NONE) return;
        Intent open = new Intent(this, MainActivity.class).setAction(ACTIVITY).setIdentifier(destination);
        manager.notify(destination, UPDATE_ID, new Notification.Builder(this, UPDATES)
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentTitle(getString("routines".equals(destination) ? R.string.routine_blocked : R.string.direct_reply))
                .setContentText(getString(R.string.open_update))
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setAutoCancel(true).setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .build());
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (!enabled(prefs)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String sealed = prefs.getString(KEY_SECRET, "");
        if (worker != null && worker.isAlive() && sealed.equals(session)) return START_STICKY;
        if (worker != null) worker.interrupt();
        session = sealed;
        manager = getSystemService(NotificationManager.class);
        try {
            startForeground(STATUS_ID, status(R.string.connection_start));
        } catch (RuntimeException denied) {
            disable(this, prefs);
            return START_NOT_STICKY;
        }
        String origin = prefs.getString(KEY_URL, "");
        worker = new Thread(() -> watch(origin, sealed), "CrewBot approvals");
        worker.start();
        return START_STICKY;
    }

    // Only the current worker can post or cancel. Pairing another host invalidates old callbacks.
    private void update(Thread source, String sealed, Runnable change) {
        main.post(() -> {
            if (source == worker && enabled(prefs) && sealed.equals(prefs.getString(KEY_SECRET, ""))) {
                try { change.run(); }
                catch (SecurityException denied) { disable(this, prefs); }
            }
        });
    }

    private void watch(String origin, String sealed) {
        Thread source = Thread.currentThread();
        ApprovalFeed feed;
        try {
            feed = new ApprovalFeed(origin, DeviceKey.open(origin, sealed));
        } catch (Exception invalid) {
            update(source, sealed, () -> disable(this, prefs));
            return;
        }
        class Listener implements ApprovalFeed.Listener {
            int delay = 1;
            long cursor = prefs.getLong(CURSOR, -1);
            @Override public void connected(Set<String> pending) {
                delay = 1;
                update(source, sealed, () -> {
                    manager.notify(STATUS_ID, status(R.string.connection_active));
                    reconcile(pending);
                });
            }
            @Override public void checkpoint(long seq) {
                if (seq != cursor) {
                    cursor = seq;
                    update(source, sealed, () -> prefs.edit().putLong(CURSOR, seq).apply());
                }
            }
            @Override public void activity(String destination) {
                update(source, sealed, () -> showActivity(destination));
            }
        }
        Listener listener = new Listener();
        while (!source.isInterrupted() && enabled(prefs) && sealed.equals(prefs.getString(KEY_SECRET, ""))) {
            try {
                feed.listen(listener.cursor, listener);
            } catch (ApprovalFeed.Revoked denied) {
                update(source, sealed, () -> disable(this, prefs));
                return;
            } catch (Exception transientFailure) {
                // No HTTP bodies, exception text or credentials in logcat.
            }
            update(source, sealed, () -> manager.notify(STATUS_ID, status(R.string.connection_down)));
            try { Thread.sleep(listener.delay * 1000L); }
            catch (InterruptedException stopped) { return; }
            listener.delay = Math.min(60, listener.delay * 2);
        }
    }

    @Override public void onDestroy() {
        if (worker != null) worker.interrupt();
        worker = null;
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
