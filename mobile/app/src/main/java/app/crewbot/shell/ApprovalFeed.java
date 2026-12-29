package app.crewbot.shell;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.IOException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.function.Consumer;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/** Only task and approval identifiers leave this client. SSE hints never authorize an action. */
final class ApprovalFeed {
    interface Listener {
        void connected(Set<String> pending);
        void checkpoint(long cursor);
        void activity(String destination);
    }

    static final class Revoked extends IOException {}
    private final String origin;
    private final String credential;

    ApprovalFeed(String origin, String credential) {
        this.origin = origin;
        this.credential = credential;
    }

    private HttpsURLConnection get(String path, int timeout) throws IOException {
        HttpsURLConnection conn = (HttpsURLConnection) new URL(origin + path).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        conn.setConnectTimeout(10000);
        conn.setReadTimeout(timeout);
        conn.setRequestProperty("Authorization", "Bearer " + credential);
        try {
            int code = conn.getResponseCode();
            if (code == 401 || code == 403) throw new Revoked();
            if (code != 200) throw new IOException("Host unavailable");
            return conn;
        } catch (IOException failure) {
            conn.disconnect();
            throw failure;
        }
    }

    private Set<String> pending() throws Exception {
        HttpsURLConnection conn = get("/api/work?pending=1", 15000);
        try {
            JSONArray tasks = Pairing.readJson(conn, 16 * 1024 * 1024).getJSONArray("tasks");
            Set<String> result = new HashSet<>();
            for (int i = 0; i < tasks.length(); ++i) {
                JSONObject task = tasks.getJSONObject(i);
                if (!"awaiting_approval".equals(task.getString("state"))) continue;
                String key = task.getString("id") + "/" + task.getJSONObject("approval").getString("approvalId");
                if (!validKey(key)) throw new IOException("Bad approval identifier");
                result.add(key);
            }
            return result;
        } finally {
            conn.disconnect();
        }
    }

    static boolean validKey(String key) {
        String uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
        return key != null && key.matches(uuid + "/" + uuid);
    }

    static boolean directRoom(String id) {
        return id != null && id.matches("dm:[a-z][a-z0-9_-]{0,39}");
    }

    static void reconcile(Set<String> previous, Set<String> pending,
                          Consumer<String> cancel, Consumer<String> show) {
        for (String key : previous) if (!pending.contains(key)) cancel.accept(key);
        for (String key : pending) if (!previous.contains(key)) show.accept(key);
    }

    void listen(long since, Listener listener) throws Exception {
        // -1 means the user just turned reminders on. Skip historical chats on first sync.
        HttpsURLConnection stream = get("/api/events?since=" + Math.max(0, since), 45000);
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                stream.getInputStream(), StandardCharsets.UTF_8))) {
            String line, topic = "";
            Set<String> current = null;
            long cursor = since;
            while (!Thread.currentThread().isInterrupted() && (line = reader.readLine()) != null) {
                if (Thread.currentThread().isInterrupted()) break;
                // The host sends ": seq" after replay. Reconcile once from the live ledger
                // instead of ringing for old approval.required events in the replay.
                if (line.startsWith(": seq ")) {
                    cursor = Long.parseLong(line.substring(6).trim());
                    listener.checkpoint(cursor);
                    if (cursor < since) return; // backup restored, reconnect with its lower cursor
                    current = pending();
                    listener.connected(current);
                } else if (line.equals(": ping")) {
                    listener.checkpoint(cursor);
                } else if (line.startsWith("id:")) {
                    cursor = Long.parseLong(line.substring(3).trim());
                } else if (line.startsWith("event:")) {
                    topic = line.substring(6).trim();
                } else if (topic.equals("notify.available") && line.startsWith("data:")
                        && (current != null || since >= 0) && cursor > since) {
                    JSONObject note = new JSONObject(line.substring(5));
                    String room = note.optString("roomId");
                    if ("message".equals(note.optString("kind")) && directRoom(room)) listener.activity(room);
                    if ("question".equals(note.optString("kind"))) listener.activity("routines");
                    listener.checkpoint(cursor);
                } else if (current != null && line.startsWith("data:")) {
                    boolean refresh = topic.equals("approval.required") || topic.equals("approval.decided");
                    if (topic.equals("task.state") && !current.isEmpty()) {
                        JSONObject state = new JSONObject(line.substring(5));
                        String id = state.optString("taskId") + "/";
                        refresh = !"awaiting_approval".equals(state.optString("state"))
                            && current.stream().anyMatch(k -> k.startsWith(id));
                    }
                    if (refresh) {
                        current = pending();
                        listener.connected(current);
                    }
                }
            }
        } finally {
            stream.disconnect();
        }
    }
}
