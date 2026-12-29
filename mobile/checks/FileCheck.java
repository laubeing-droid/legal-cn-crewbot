package app.crewbot.shell;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

final class FileCheck {
    static void run(String origin, String credential, String attachment, String artifact) throws Exception {
        String work = "/api/work/a/artifacts/";
        if (Pairing.validAddress("http://localhost", false) || Pairing.validAddress(origin + "/extra", false)
                || Pairing.validAddress(origin + "?secret", true) || Pairing.validAddress("https://a:65536", false)
                || !"https://example.org".equals(Pairing.origin("https://ExAmPle.org:443/index")))
            throw new AssertionError("Invalid host check");
        for (String url : new String[]{
                "https://example.org" + work + "files", origin.replace("https://", "https://user@") + work + "x",
                origin + work + "%2e./x", origin + work + "x%2Fy", origin + work + "x%5cy", origin + work + "x?token",
                origin + work + "x#y", origin + "/api/devices", origin + "/api/network/receipts/x/y",
                origin + "/api/network/files/" + "f".repeat(64) + "/x%2Fy",
                origin + "/api/network/receipts/not-a-receipt"}) {
            try {
                new CrewFile(origin, url);
                throw new AssertionError("Accepted invalid URL");
            } catch (IllegalArgumentException expected) {}
        }
        for (String path : new String[]{"redirect", "oversized", "not-file", "truncated"}) {
            try {
                new CrewFile(origin, origin + work + path).save(credential, new ByteArrayOutputStream());
                throw new AssertionError("Accepted invalid response: " + path);
            } catch (IOException expected) {}
        }
        for (String path : new String[]{"binary", "long-preview"}) {
            try {
                new CrewFile(origin, origin + work + path).preview(credential);
                throw new AssertionError("Accepted invalid preview: " + path);
            } catch (IOException expected) {}
        }
        if (!new CrewFile(origin, origin + "/api/network/receipts/" + "f".repeat(64)).name.endsWith(".txt"))
            throw new AssertionError("Receipt name");
        if (!new CrewFile(origin, origin + "/api/network/files/" + "e".repeat(64) + "/会议（终）.docx").name.equals("会议（终）.docx"))
            throw new AssertionError("Network filename");
        CrewFile incoming = new CrewFile(origin, origin + attachment);
        ByteArrayOutputStream content = new ByteArrayOutputStream();
        incoming.save(credential, content);
        if (!incoming.name.equals("附件（手机）.txt") || !content.toString(StandardCharsets.UTF_8).equals("设备文件"))
            throw new AssertionError("Attachment mismatch");
        CrewFile delivery = new CrewFile(origin, origin + artifact);
        String preview = delivery.preview(credential);
        content.reset();
        delivery.save(credential, content);
        if (!preview.contains("合成验收交付") || !preview.equals(content.toString(StandardCharsets.UTF_8)))
            throw new AssertionError("Artifact mismatch");
        System.out.println("FILES");
    }
}
