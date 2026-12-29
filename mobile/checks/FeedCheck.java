package app.crewbot.shell;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.Set;

public class FeedCheck implements ApprovalFeed.Listener {
    private Set<String> current = Set.of();
    private boolean first = true;
    private long cursor;
    public void connected(Set<String> pending) {
        ApprovalFeed.reconcile(current, pending,
                key -> System.out.println("REMOVE " + key.substring(0, 36)),
                key -> System.out.println("SHOW " + key.substring(0, 36)));
        current = pending;
        if (first) {
            first = false;
            System.out.println("CONNECTED");
        }
    }
    public void checkpoint(long seq) { cursor = seq; }

    public static void main(String[] args) throws Exception {
        FeedCheck listener = new FeedCheck();
        BufferedReader input = new BufferedReader(new InputStreamReader(System.in));
        String credential = Pairing.redeem(args[0], input.readLine());
        ApprovalFeed feed = new ApprovalFeed(args[0], credential);
        if (ApprovalFeed.validKey("../not-a-task")) throw new AssertionError();
        for (int attempt = 0; attempt < 8; attempt++) {
            try {
                listener.first = true;
                feed.listen(listener.cursor, listener);
            } catch (ApprovalFeed.Revoked revoked) {
                System.out.println("REVOKED");
                return;
            } catch (java.io.IOException dropped) {
                Thread.sleep(100);
            }
        }
        throw new AssertionError("No revocation received");
    }
}
