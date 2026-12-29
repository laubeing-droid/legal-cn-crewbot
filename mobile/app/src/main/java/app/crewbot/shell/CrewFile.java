package app.crewbot.shell;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import javax.net.ssl.HttpsURLConnection;

/** No system download queue, cookies, redirects or credential in a URL. */
final class CrewFile {
    private final URI uri;
    private final int limit;
    final String name;

    CrewFile(String origin, String link) {
        if (!Pairing.validAddress(origin, false) || !Pairing.origin(origin).equals(Pairing.origin(link)))
            throw new IllegalArgumentException();
        uri = URI.create(link);
        String path = uri.getPath();
        if (uri.getRawFragment() != null || uri.getRawQuery() != null || path.length() > 512
                || uri.getRawPath().toLowerCase(Locale.ROOT).contains("%2f")
                || path.indexOf('\\') != -1 || path.matches("(?s).*[\\p{Cc}\\p{Cf}].*"))
            throw new IllegalArgumentException();
        for (String segment : path.substring(1).split("/", -1))
            if (segment.isEmpty() || segment.equals(".") || segment.equals(".."))
                throw new IllegalArgumentException();
        String last = path.substring(path.lastIndexOf('/') + 1);
        if (path.matches("/api/attachments/[A-Za-z0-9_-]{1,64}/[^/]+")) {
            name = last.replaceFirst("^[a-f0-9-]{36}-(?=.+)", "");
            limit = 20 * 1024 * 1024;
        } else if (path.matches("/api/work/[A-Za-z0-9_-]{1,64}/artifacts/.+")) {
            name = last;
            limit = 64 * 1024 * 1024;
        } else if (path.matches("/api/network/files/[a-f0-9]{64}/[^/]+")) {
            name = last;
            limit = 20 * 1024 * 1024;
        } else if (path.matches("/api/network/receipts/[a-f0-9]{64}")) {
            name = "CrewBot-result.txt";
            limit = 1024 * 1024;
        } else throw new IllegalArgumentException();
        if (name.startsWith(".") || name.trim().isEmpty()) throw new IllegalArgumentException();
    }

    String preview(String credential) throws IOException {
        ByteArrayOutputStream data = new ByteArrayOutputStream();
        copy(credential, data, 64 * 1024);
        String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(data.toByteArray())).toString();
        if (text.indexOf('\0') != -1) throw new IOException();
        return text;
    }

    void save(String credential, OutputStream target) throws IOException {
        copy(credential, target, limit);
    }

    private void copy(String credential, OutputStream target, int max) throws IOException {
        HttpsURLConnection connection = (HttpsURLConnection) uri.toURL().openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(30000);
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (credential != null) connection.setRequestProperty("Authorization", "Bearer " + credential);
            if (connection.getResponseCode() != 200) throw new IOException();
            String disposition = connection.getHeaderField("Content-Disposition");
            if (disposition == null || !disposition.toLowerCase(Locale.ROOT).startsWith("attachment;"))
                throw new IOException();
            long length = connection.getContentLengthLong();
            if (length > max) throw new IOException();
            try (InputStream in = connection.getInputStream()) {
                byte[] buffer = new byte[16384];
                int size = 0;
                for (int n; (n = in.read(buffer)) != -1;) {
                    size += n;
                    if (Thread.currentThread().isInterrupted() || size > max) throw new IOException();
                    target.write(buffer, 0, n);
                }
                if (length >= 0 && length != size) throw new IOException();
            }
        } finally {
            connection.disconnect();
        }
    }
}
