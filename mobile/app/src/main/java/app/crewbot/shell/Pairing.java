package app.crewbot.shell;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

final class Pairing {
    // One parser for the WebView allow list, redemption and authenticated transfers.
    static String origin(String value) {
        try {
            URI uri = new URI(value);
            String host = uri.getHost();
            int port = uri.getPort();
            if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || host.contains("%")
                    || uri.getRawUserInfo() != null || uri.getRawAuthority().endsWith(":")
                    || port == 0 || port > 65535) return null;
            return "https://" + host.toLowerCase(Locale.ROOT) + (port < 0 || port == 443 ? "" : ":" + port);
        } catch (Exception invalid) { return null; }
    }

    static boolean validAddress(String value, boolean relay) {
        if (origin(value) == null) return false;
        URI uri = URI.create(value);
        return uri.getRawQuery() == null && uri.getRawFragment() == null
                && (relay || uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath()));
    }

    static String redeem(String origin,String offer) throws Exception {
        if (!validAddress(origin, false) || !offer.matches("[a-zA-Z0-9_-]{32}"))
            throw new IllegalArgumentException();
        HttpsURLConnection conn = (HttpsURLConnection)new URL(origin+"/api/devices/redeem").openConnection();
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type","application/json");
            byte[] body = new JSONObject().put("offer",offer).put("name","CrewBot Android")
                .toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(body.length);
            try(OutputStream out=conn.getOutputStream()){out.write(body);}
            if(conn.getResponseCode()!=200)throw new IllegalStateException();
            String credential=readJson(conn,8192).getString("credential");
            if(!credential.matches("[a-zA-Z0-9_-]{22}[.][a-zA-Z0-9_-]{43}"))throw new IllegalStateException();
            return credential;
        } finally {conn.disconnect();}
    }

    static JSONObject readJson(HttpsURLConnection conn,int limit) throws Exception {
        ByteArrayOutputStream data=new ByteArrayOutputStream();
        try(InputStream in=conn.getInputStream()){
            byte[] buffer=new byte[8192];
            for(int n;(n=in.read(buffer))!=-1;){
                if(data.size()+n>limit)throw new IllegalStateException();
                data.write(buffer,0,n);
            }
        }
        return new JSONObject(data.toString("UTF-8"));
    }
}
