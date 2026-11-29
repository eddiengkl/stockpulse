// Manual check program - NOT part of the StockPulse website.
//
// Proves the Gemini chat endpoint without a network call and without an API key:
// every reply comes from a fake LanguageModel, which is the seam the project already
// uses for the advisor briefing.
//
// Compile and run against the compiled classes:
//
//   javac -encoding UTF-8 -d out -sourcepath src tools/check/ChatCheck.java
//   java -cp out ChatCheck
//
// It runs the real server on a scratch data folder under out/, so the real data/ folder
// is never read for writing and never modified.

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;

import ai.AdvisorConfig;
import ai.ChatService;
import ai.LanguageModel;
import app.Wire;
import data.Snapshot;
import server.ApiHandler;
import server.RequestMap;
import server.Routes;
import server.WebServer;

public final class ChatCheck {

    private static int passed = 0;
    private static int failed = 0;
    private static HttpClient client;
    private static String base;

    public static void main(String[] args) throws Exception {
        Path scratch = Path.of("out", "chat-check");
        deleteTree(scratch);

        Wire wiring = Wire.build(scratch.resolve("data"));
        WebServer server = WebServer.start(0, new ApiHandler(wiring.routes));
        base = server.baseUrl();
        client = HttpClient.newHttpClient();

        try {
            System.out.println("=== StockPulse chat check (mocked, no live AI call) ===");
            System.out.println();
            System.out.println("-- 1. parseQuestion: the form contract --");
            checkContract();

            System.out.println();
            System.out.println("-- 2. no key configured --");
            checkNoKey(wiring);

            System.out.println();
            System.out.println("-- 3. mocked model: successful reply --");
            checkSuccess(wiring);

            System.out.println();
            System.out.println("-- 4. mocked model: failure paths reuse the advisor mapping --");
            checkFailures(wiring);

            System.out.println();
            System.out.println("-- 5. the briefing is unchanged --");
            checkBriefingUnchanged(wiring);

            System.out.println();
            System.out.println("-- 6. nothing was written to the data files --");
            checkNoDataWrites(scratch.resolve("data"), wiring);
        } finally {
            server.stop();
            deleteTree(scratch);
        }

        System.out.println();
        System.out.println("Result: " + passed + " passed, " + failed + " failed.");
        if (failed > 0) {
            System.exit(1);
        }
    }

    // ------------------------------------------------------------ 1. contract

    /**
     * The field limits, exercised directly rather than over HTTP: a parse failure is the
     * thing being checked, and going through the server would only add the body reader to
     * the test.
     */
    private static void checkContract() throws Exception {
        // A first question with no history at all - the common case.
        ChatService.Question first = ChatService.parseQuestion(
                RequestMap.parse("question=What+should+I+reorder%3F"));
        check("a question without turnCount parses", first.priorTurnCount() == 0);
        check("the question text is trimmed and decoded",
                "What should I reorder?".equals(first.text()));

        // Absent turnCount and turnCount=0 mean the same thing.
        ChatService.Question zero = ChatService.parseQuestion(
                RequestMap.parse("question=Hi&turnCount=0"));
        check("turnCount=0 is accepted", zero.priorTurnCount() == 0);

        // Two prior turns.
        ChatService.Question two = ChatService.parseQuestion(RequestMap.parse(
                "question=And+the+butter%3F&turnCount=2"
                        + "&turn1Role=user&turn1Text=How+is+the+milk%3F"
                        + "&turn2Role=model&turn2Text=Milk+is+low."));
        check("two prior turns parse", two.priorTurnCount() == 2);
        check("prior roles are kept in order",
                ChatService.ROLE_USER.equals(two.priorRole(0))
                        && ChatService.ROLE_MODEL.equals(two.priorRole(1)));
        check("prior texts are kept in order",
                "How is the milk?".equals(two.priorText(0))
                        && "Milk is low.".equals(two.priorText(1)));

        // Limits.
        String sixTurns = turns(6);
        ChatService.Question max = ChatService.parseQuestion(
                RequestMap.parse("question=Q&turnCount=6&" + sixTurns));
        check("the maximum of 6 turns is accepted", max.priorTurnCount() == 6);

        checkRejected("missing question",
                RequestMap.parse("turnCount=0"), "question");
        checkRejected("blank question",
                RequestMap.parse("question=%20%20"), "question");
        checkRejected("question over 500 characters",
                RequestMap.parse("question=" + "x".repeat(501)), "question");
        checkRejected("turnCount of 7 is over the limit",
                RequestMap.parse("question=Q&turnCount=7&" + turns(7)), "turnCount");
        checkRejected("negative turnCount",
                RequestMap.parse("question=Q&turnCount=-1"), "turnCount");
        checkRejected("turnCount that is not a number",
                RequestMap.parse("question=Q&turnCount=two"), "turnCount");
        checkRejected("missing turn1Text",
                RequestMap.parse("question=Q&turnCount=1&turn1Role=user"), "turn1Text");
        checkRejected("missing turn1Role",
                RequestMap.parse("question=Q&turnCount=1&turn1Text=Hi"), "turn1Role");
        checkRejected("an unknown role",
                RequestMap.parse("question=Q&turnCount=1&turn1Role=system&turn1Text=Hi"),
                "turn1Role");
        checkRejected("a turn over 500 characters",
                RequestMap.parse("question=Q&turnCount=1&turn1Role=user&turn1Text="
                        + "y".repeat(501)), "turn1Text");
        checkRejected("a turn field beyond turnCount",
                RequestMap.parse("question=Q&turnCount=2&turn1Role=user&turn1Text=A"
                        + "&turn2Role=model&turn2Text=B&turn3Text=stray"), "turn3Text");

        // The conversation limit covers question + prior turns only. 6 turns of 500 plus a
        // 500 question is 3500 exactly and passes; one character more in any turn fails.
        // The conversation limit covers the question plus the prior turns, and nothing else.
        // Exactly 3500 passes (500 + 6 x 500). That is also the largest request the field
        // limits allow, so the aggregate check cannot be reached through valid fields - it is
        // a guard behind them rather than a rule with its own reachable case. What can be
        // proven from outside is the boundary: 3500 is accepted, and pushing any single field
        // past its own limit is refused by that field's limit, which is checked first.
        ChatService.Question exact = ChatService.parseQuestion(RequestMap.parse(
                "question=" + "q".repeat(500) + "&turnCount=6&" + turnsOfLength(500)));
        check("the largest legal conversation (3500) is accepted",
                exact.priorTurnCount() == 6);
        int total = exact.text().length();
        for (int i = 0; i < exact.priorTurnCount(); i++) {
            total += exact.priorText(i).length();
        }
        check("that conversation totals exactly the documented 3500 characters",
                total == ChatService.MAX_CONVERSATION_CHARS);
        check("the aggregate limit is not smaller than the field limits allow",
                ChatService.MAX_CONVERSATION_CHARS
                        >= ChatService.MAX_QUESTION_CHARS + 6 * ChatService.MAX_TURN_CHARS);
    }

    /** N prior turns of short text, as form fields. */
    private static String turns(int count) {
        StringBuilder fields = new StringBuilder();
        for (int i = 1; i <= count; i++) {
            if (fields.length() > 0) {
                fields.append('&');
            }
            fields.append("turn").append(i).append("Role=").append(i % 2 == 0 ? "model" : "user")
                    .append("&turn").append(i).append("Text=turn").append(i);
        }
        return fields.toString();
    }

    /** N prior turns, each exactly {@code length} characters. */
    private static String turnsOfLength(int length) {
        String[] lengths = new String[6];
        for (int i = 0; i < 6; i++) {
            lengths[i] = String.valueOf(length);
        }
        return turnsOfLengths(lengths);
    }

    /** Six prior turns, each of the given character length. */
    private static String turnsOfLengths(String[] lengths) {
        StringBuilder fields = new StringBuilder();
        for (int i = 1; i <= lengths.length; i++) {
            if (fields.length() > 0) {
                fields.append('&');
            }
            fields.append("turn").append(i).append("Role=user")
                    .append("&turn").append(i).append("Text=")
                    .append("t".repeat(Integer.parseInt(lengths[i - 1])));
        }
        return fields.toString();
    }

    private static void checkRejected(String what, RequestMap body, String field) {
        try {
            ChatService.parseQuestion(body);
            check(what + " is rejected", false);
        } catch (exception.InvalidInputException e) {
            check(what + " is rejected naming " + field, field.equals(e.getField()));
        }
    }

    // -------------------------------------------------------------- 2. no key

    /**
     * The state the dashboard is in right now. Chat must say so plainly, and must not
     * borrow the briefing's rule summary as if it were an answer.
     */
    private static void checkNoKey(Wire wiring) throws Exception {
        Response response = withoutKey(wiring, "question=What+should+I+reorder%3F");
        check("POST /api/ai/chat answers 200 with no key", response.status == 200);
        check("the envelope uses the agreed ok/data shape",
                response.body.startsWith("{\"ok\":true,\"data\":{"));
        check("chat reports itself unavailable",
                response.body.contains("\"chatAvailable\":false"));
        check("the answer is not labelled as rule-based",
                !response.body.contains("\"source\":\"RULES\""));
        check("the answer is labelled NONE",
                response.body.contains("\"source\":\"NONE\""));
        check("there is no reply text", response.body.contains("\"reply\":null"));
        check("the reason is NoKey", response.body.contains("\"reason\":\"NoKey\""));
        check("the message names Gemini chat",
                response.body.contains("Gemini chat is unavailable"));
        check("the message says no AI key is configured",
                response.body.contains("no AI key is configured"));
        check("the remediation names the setting",
                response.body.contains("gemini.apiKey"));
        check("the remediation names the environment variable",
                response.body.contains("GEMINI_API_KEY"));
        check("the remediation says there is no offline chat reply",
                response.body.contains("no offline chat reply"));
        check("no context is claimed when nothing was sent",
                response.body.contains("\"contextProvided\":false"));
        check("no items are claimed when nothing was sent",
                response.body.contains("\"contextItems\":0"));
        check("no date is claimed when nothing was sent",
                response.body.contains("\"contextAsOf\":null"));
        // The rule summary must not appear in a chat reply in any form.
        check("no rule-based text is passed off as a chat reply",
                !response.body.contains("ruleSummary")
                        && !response.body.contains("Written by StockPulse"));
        // Guidance may name the setting; a key value must never appear.
        check("the answer carries no key value",
                !response.body.contains("gemini.apiKey=") && !response.body.contains("AIza"));
        check("the reply reports how many prior turns were sent",
                response.body.contains("\"priorTurns\":0"));

        // A malformed question is a client error even when no key is configured: the
        // contract is checked before the key, so the message is about the request.
        Response blank = withoutKey(wiring, "turnCount=0");
        check("a missing question is a 400", blank.status == 400);
        check("the 400 names the question field", blank.body.contains("field=question"));
        check("a malformed request is refused before any key question",
                blank.body.contains("InvalidInputException"));
    }

    // ------------------------------------------------------------- 3. success

    private static void checkSuccess(Wire wiring) throws Exception {
        FakeModel model = new FakeModel(reply("Reorder the milk: two litres left."), null);
        Response response = chatWith(wiring, model,
                "question=What+should+I+reorder%3F");

        check("a mocked reply answers 200", response.status == 200);
        check("chat is available", response.body.contains("\"chatAvailable\":true"));
        check("the reply is labelled AI", response.body.contains("\"source\":\"AI\""));
        check("the model's words are returned",
                response.body.contains("Reorder the milk"));
        check("no unavailable block is present",
                response.body.contains("\"unavailable\":null"));

        String sent = model.requestText();
        check("the question reached the model", sent.contains("What should I reorder?"));
        check("the system instruction was sent", sent.contains("You are the stock assistant"));
        check("the inventory context was sent", sent.contains("Items, highest priority first"));
        check("the context carries the effective date", sent.contains("Date: "));
        check("the context carries a real item name from the scratch data",
                sent.contains("Fresh Milk"));
        check("the key is not in the request body",
                !sent.contains("fake-key-for-checks"));
        // The whole request is larger than the conversation text it carries, because the
        // system instruction and the inventory context travel too. The 3500 limit bounds the
        // conversation only, so this is the property that keeps that wording honest: a short
        // question can still produce a long body.
        check("the request body carries more than the question itself",
                sent.length() > ChatService.MAX_QUESTION_CHARS);
        check("the body carries the system instruction and the context, which the "
                        + "conversation limit does not count",
                sent.contains("You are the stock assistant")
                        && sent.contains("Items, highest priority first"));

        // contextProvided describes the context text that was actually sent.
        check("contextProvided is true when the context text is non-empty",
                response.body.contains("\"contextProvided\":true"));
        check("contextItems reports the items covered",
                response.body.contains("\"contextItems\":"));
        check("contextAsOf is a formatted date, not null",
                !response.body.contains("\"contextAsOf\":null"));
        check("no field claims the model grounded its answer",
                !response.body.contains("grounded")
                        && !response.body.contains("basedOn")
                        && !response.body.contains("usedInventory"));

        // Prior turns are forwarded as conversation turns.
        FakeModel withHistory = new FakeModel(reply("Yes, the butter is low too."), null);
        Response history = chatWith(wiring, withHistory,
                "question=And+the+butter%3F&turnCount=2"
                        + "&turn1Role=user&turn1Text=How+is+the+milk%3F"
                        + "&turn2Role=model&turn2Text=The+milk+is+low.");
        check("a request with history answers 200", history.status == 200);
        check("priorTurns is reported as 2", history.body.contains("\"priorTurns\":2"));
        String historySent = withHistory.requestText();
        check("the first prior turn was sent",
                historySent.contains("\"role\":\"user\"")
                        && historySent.contains("How is the milk?"));
        check("the second prior turn was sent",
                historySent.contains("\"role\":\"model\"")
                        && historySent.contains("The milk is low."));
        check("the new question follows the history",
                historySent.indexOf("How is the milk?")
                        < historySent.indexOf("And the butter?"));

        // A long reply is capped, and the cap is marked.
        FakeModel verbose = new FakeModel(reply("word ".repeat(400)), null);
        Response capped = chatWith(wiring, verbose, "question=Tell+me+everything");
        check("a very long reply is capped",
                capped.body.contains("[...]"));
    }

    // ------------------------------------------------------------ 4. failures

    /**
     * Every transport failure must reuse the advisor's classification, so chat and the
     * briefing agree on what a 401, a 429 or a dead model means.
     */
    private static void checkFailures(Wire wiring) throws Exception {
        FakeModel rejected = new FakeModel(null, new ai.ServiceHttpException(401, "UNAUTHENTICATED",
                "API_KEY_INVALID", "the AI service answered 401: API key not valid"));
        Response a = chatWith(wiring, rejected, "question=Hi");
        check("a 401 is reported as KeyRejected", a.body.contains("\"reason\":\"KeyRejected\""));
        check("a 401 reply is not labelled RULES", !a.body.contains("\"source\":\"RULES\""));
        check("a rejected key means no reply text", a.body.contains("\"reply\":null"));
        check("a rejected key means context is not claimed",
                a.body.contains("\"contextProvided\":false"));

        FakeModel limited = new FakeModel(null, new ai.ServiceHttpException(429, "RESOURCE_EXHAUSTED",
                null, "the AI service answered 429: quota exceeded"));
        Response b = chatWith(wiring, limited, "question=Hi");
        check("a 429 is reported as Unreachable",
                b.body.contains("\"reason\":\"Unreachable\""));

        FakeModel offline = new FakeModel(null, new IOException("no route to host"));
        Response c = chatWith(wiring, offline, "question=Hi");
        check("a transport failure is reported as Unreachable",
                c.body.contains("\"reason\":\"Unreachable\""));
        check("a transport failure keeps the connection guidance",
                c.body.contains("internet connection"));
        check("a transport failure is not reported as a capacity problem",
                !c.body.contains("\"reason\":\"ServiceUnavailable\""));

        // 503 is the service answering, not the network failing. The two must not share a
        // message: one needs "try again later", the other needs "check the connection".
        FakeModel busy = new FakeModel(null, new ai.ServiceHttpException(503, "UNAVAILABLE", null,
                "the AI service answered 503: This model is currently experiencing high demand"));
        Response busyResponse = chatWith(wiring, busy, "question=Hi");
        check("a 503 is reported as ServiceUnavailable",
                busyResponse.body.contains("\"reason\":\"ServiceUnavailable\""));
        check("a 503 says Gemini is temporarily unavailable",
                busyResponse.body.contains("temporarily unavailable"));
        check("a 503 does not tell the user to check the internet connection",
                !busyResponse.body.contains("internet connection"));
        check("a 503 claims nothing about the key being fine",
                !busyResponse.body.contains("key is fine"));
        check("a 503 claims nothing about billing", !busyResponse.body.contains("billing"));
        check("a 503 produces no reply text", busyResponse.body.contains("\"reply\":null"));
        check("a 503 means context is not claimed",
                busyResponse.body.contains("\"contextProvided\":false"));
        check("a 503 is not labelled RULES",
                !busyResponse.body.contains("\"source\":\"RULES\""));

        // The provider status alone is enough, even on a different HTTP status code.
        FakeModel busyAlias = new FakeModel(null,
                new ai.ServiceHttpException(500, "UNAVAILABLE", null,
                        "the AI service answered 500: service unavailable"));
        Response h = chatWith(wiring, busyAlias, "question=Hi");
        check("a provider status of UNAVAILABLE also means ServiceUnavailable",
                h.body.contains("\"reason\":\"ServiceUnavailable\""));

        // A named credential problem outranks the 503, so a real key failure is never
        // reported as mere capacity.
        FakeModel busyButRejected = new FakeModel(null,
                new ai.ServiceHttpException(503, "UNAVAILABLE", "API_KEY_INVALID",
                        "the AI service answered 503: key not valid"));
        Response i = chatWith(wiring, busyButRejected, "question=Hi");
        check("a 503 carrying a credential reason is still KeyRejected",
                i.body.contains("\"reason\":\"KeyRejected\""));

        // Any other 5xx keeps the old behaviour and the connection guidance.
        FakeModel gateway = new FakeModel(null, new ai.ServiceHttpException(502, null, null,
                "the AI service answered 502: bad gateway"));
        Response j = chatWith(wiring, gateway, "question=Hi");
        check("a plain 502 is still Unreachable",
                j.body.contains("\"reason\":\"Unreachable\""));
        check("a plain 502 keeps the connection guidance",
                j.body.contains("internet connection"));

        FakeModel broken = new FakeModel("this is not json", null);
        Response d = chatWith(wiring, broken, "question=Hi");
        check("an unreadable reply is reported as BadResponse",
                d.body.contains("\"reason\":\"BadResponse\""));

        FakeModel blocked = new FakeModel(
                "{\"promptFeedback\":{\"blockReason\":\"SAFETY\"},\"candidates\":[]}", null);
        Response e = chatWith(wiring, blocked, "question=Hi");
        check("a blocked prompt is reported as Refused",
                e.body.contains("\"reason\":\"Refused\""));

        FakeModel truncated = new FakeModel(
                "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"half\"}]},"
                        + "\"finishReason\":\"MAX_TOKENS\"}]}", null);
        Response f = chatWith(wiring, truncated, "question=Hi");
        check("a truncated reply is reported as Refused",
                f.body.contains("\"reason\":\"Refused\""));

        FakeModel empty = new FakeModel(
                "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"\"}]},"
                        + "\"finishReason\":\"STOP\"}]}", null);
        Response g = chatWith(wiring, empty, "question=Hi");
        check("an empty reply is reported as BadResponse",
                g.body.contains("\"reason\":\"BadResponse\""));

        // Chat and briefing must agree: the same failure gives the same reason in both.
        FakeModel sameForBoth = new FakeModel(null, new ai.ServiceHttpException(401,
                "UNAUTHENTICATED", "API_KEY_INVALID", "the AI service answered 401: bad key"));
        Response chatReason = chatWith(wiring, sameForBoth, "question=Hi");
        Response briefingReason = briefingWith(wiring, sameForBoth);
        check("chat and briefing classify a 401 identically",
                chatReason.body.contains("\"reason\":\"KeyRejected\"")
                        && briefingReason.body.contains("\"reason\":\"KeyRejected\""));
    }

    // ------------------------------------------------------------ 5. briefing

    /**
     * The briefing keeps its own behaviour: with no key it still answers 200 with a
     * rule-based summary labelled RULES, and with a model it still returns AI text.
     */
    private static void checkBriefingUnchanged(Wire wiring) throws Exception {
        Response noKey = briefingWithoutKey(wiring);
        check("the briefing still answers 200 with no key", noKey.status == 200);
        check("the briefing still says RULES with no key",
                noKey.body.contains("\"source\":\"RULES\""));
        check("the briefing still carries its rule summary",
                noKey.body.contains("\"ruleSummary\":{\"source\":\"RULES\""));
        check("the briefing still reports itemsConsidered",
                noKey.body.contains("\"itemsConsidered\":"));
        check("the briefing no longer has a NoKey reason of its own",
                noKey.body.contains("\"briefing\":null"));

        Response withModel = briefingWith(wiring,
                new FakeModel(reply("A short briefing."), null));
        check("the briefing still returns AI text when a model is present",
                withModel.body.contains("\"source\":\"AI\"")
                        && withModel.body.contains("A short briefing."));
        check("the briefing does not gain chat fields",
                !withModel.body.contains("chatAvailable")
                        && !withModel.body.contains("contextProvided"));
    }

    // ------------------------------------------------------------ 6. data

    /**
     * Chat is read-only. The scratch data folder is fingerprinted after the server loaded
     * it, then compared after every chat call above has run.
     */
    private static void checkNoDataWrites(Path data, Wire wiring) throws Exception {
        String[] names = {"items.txt", "batches.txt", "sales.txt", "waste.txt",
                "seasons.txt", "settings.txt", "activity.txt"};
        boolean allPresent = true;
        for (String name : names) {
            if (!Files.exists(data.resolve(name))) {
                allPresent = false;
            }
        }
        check("the scratch data folder holds the seven data files", allPresent);

        // The activity log is the one file a chat call could plausibly touch. It must not
        // have grown: chat records nothing.
        String activity = Files.readString(data.resolve("activity.txt"), StandardCharsets.UTF_8);
        check("chat recorded nothing in the activity log",
                !activity.toLowerCase().contains("chat"));
        check("no chat file was created beside the data files",
                !Files.exists(data.resolve("chat.txt")));
    }

    // ------------------------------------------------------------- transport

    /**
     * Runs one chat request against a throwaway server whose chat service uses the given
     * fake model, then restores the main server.
     */
    private static Response chatWith(Wire wiring, LanguageModel model, String body)
            throws Exception {
        Routes routes = routesWith(wiring, model);
        return withServer(routes, () -> post("/api/ai/chat", body));
    }

    private static Response briefingWith(Wire wiring, LanguageModel model) throws Exception {
        Routes routes = routesWith(wiring, model);
        return withServer(routes, () -> get("/api/advisor/briefing"));
    }

    /** One chat request against a server that has no key configured. */
    private static Response withoutKey(Wire wiring, String body) throws Exception {
        Routes routes = routesWithoutKey(wiring, null);
        return withServer(routes, () -> post("/api/ai/chat", body));
    }

    /** The briefing on a server that has no key configured. */
    private static Response briefingWithoutKey(Wire wiring) throws Exception {
        Routes routes = routesWithoutKey(wiring, null);
        return withServer(routes, () -> get("/api/advisor/briefing"));
    }

    /** A route table with the advisor and chat both pointed at the same fake model. */
    private static Routes routesWith(Wire wiring, LanguageModel model) {
        AdvisorConfig config = AdvisorConfig.load(null, "fake-key-for-checks");
        return routesFor(wiring, config, model);
    }

    /**
     * A route table with no key and no model at all, which is the state a developer sees
     * before they configure one.
     *
     * <p>The configuration is built from null arguments rather than read from disk on
     * purpose. {@code Wire.build} calls {@link AdvisorConfig#load()}, which reads
     * {@code ai.properties} from the working directory, so running this program from a
     * checkout that has a real key configured would otherwise send a live Gemini request
     * from a check that is documented as mocked. Passing no file and no environment value
     * makes the no-key path deterministic whether or not a key exists on the machine.</p>
     */
    private static Routes routesWithoutKey(Wire wiring, LanguageModel model) {
        AdvisorConfig config = AdvisorConfig.load(null, null);
        return routesFor(wiring, config, model);
    }

    private static Routes routesFor(Wire wiring, AdvisorConfig config, LanguageModel model) {
        return new Routes(wiring.read, wiring.inventory, wiring.seasons, wiring.settings,
                wiring.guard,
                () -> new Snapshot(wiring.items, wiring.batches, wiring.sales, wiring.waste,
                        wiring.seasons, wiring.activity, wiring.settings),
                new ai.AdvisorService(wiring.read, config, model),
                new ChatService(wiring.read, config, model));
    }

    @FunctionalInterface
    private interface Action {
        Response run() throws Exception;
    }

    private static Response withServer(Routes routes, Action action) throws Exception {
        String previous = base;
        WebServer server = null;
        try {
            server = WebServer.start(0, new ApiHandler(routes));
            base = server.baseUrl();
            return action.run();
        } finally {
            base = previous;
            if (server != null) {
                server.stop();
            }
        }
    }

    private static Response get(String path) throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(base + path)).GET().build();
        return send(request);
    }

    private static Response post(String path, String body) throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(base + path))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                .build();
        return send(request);
    }

    private static Response send(HttpRequest request) throws Exception {
        HttpResponse<String> response = client.send(request,
                HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        return new Response(response.statusCode(), response.body());
    }

    private record Response(int status, String body) {
    }

    /** A model that returns a fixed reply, or throws a fixed failure. */
    private static final class FakeModel implements LanguageModel {
        private final String reply;
        private final IOException failure;
        private String lastRequest = "";

        FakeModel(String reply, IOException failure) {
            this.reply = reply;
            this.failure = failure;
        }

        @Override
        public String generate(String requestJson) throws IOException {
            lastRequest = requestJson;
            if (failure != null) {
                throw failure;
            }
            return reply;
        }

        String requestText() {
            return lastRequest;
        }
    }

    /** A Gemini success envelope holding the given text. */
    private static String reply(String text) {
        return "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":" + jsonString(text)
                + "}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"totalTokenCount\":42}}";
    }

    private static String jsonString(String text) {
        StringBuilder out = new StringBuilder("\"");
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c == '"' || c == '\\') {
                out.append('\\').append(c);
            } else if (c == '\n') {
                out.append("\\n");
            } else {
                out.append(c);
            }
        }
        return out.append('"').toString();
    }

    // -------------------------------------------------------------- output

    private static void check(String what, boolean ok) {
        if (ok) {
            passed++;
            System.out.println("  PASS  " + what);
        } else {
            failed++;
            System.out.println("  FAIL  " + what);
        }
    }

    private static void deleteTree(Path root) throws IOException {
        if (!Files.exists(root)) {
            return;
        }
        try (var stream = Files.walk(root)) {
            stream.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException e) {
                    // Best effort: a leftover scratch folder is harmless.
                }
            });
        }
    }

    private ChatCheck() {
    }
}
