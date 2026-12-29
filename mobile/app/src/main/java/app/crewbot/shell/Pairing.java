package app.crewbot.shell;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

final class Pairing {
    static String redeem(String origin,String offer) throws Exception {
        HttpsURLConnection conn = (HttpsURLConnection)new URL(origin+"/api/devices/redeem").openConnection();
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type","application/json");
            byte[] body = new JSONObject().put("offer",offer).put("name","CrewBot Android")
                .toString().getBytes(StandardCharsets.UTF_8);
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
